import Settings from '@overleaf/settings'
import { expressify } from '@overleaf/promise-utils'
import {
  assertWorkerAccount,
  isAllowedAccount,
  safeSegment,
  SyncError,
  uncertainTransferPaths,
} from '@overleaf/nextcloud-sync/protocol'
import { countConnectedClients } from '../../../../app/src/Features/References/RealTime/RealTimeHandler.mjs'
import {
  parseReq,
  z,
  zz,
} from '../../../../app/src/infrastructure/Validation.mjs'
import { access } from './ProjectAccess.mjs'
import { store } from './NextcloudStore.mjs'

const hash = z.string().regex(/^[a-f0-9]{40}$/)
const pathName = z
  .string()
  .min(1)
  .max(1024)
  .refine((path) => path.split('/').every(safeSegment))
const changeSchema = z.object({
  path: pathName,
  expected: hash.nullable(),
  expectedId: zz.objectId().optional(),
  hashes: z.object({ binary: hash, doc: hash }).nullable(),
})
const bodies = {
  member: z.object({}),
  version: z.object({}),
  snapshot: z.object({ version: z.number().int().nonnegative() }),
  paths: z.object({ paths: z.array(z.string()).max(32) }),
  confirm: z.object({
    path: pathName,
    file: z.object({ hash, id: zz.objectId() }).optional(),
  }),
}

const projectParams = z.object({ project_id: zz.objectId() })
const inspectSchema = z.object({
  params: projectParams.extend({ operation: z.enum(Object.keys(bodies)) }),
})
const applySchema = z.object({ params: projectParams })

async function projectFor(job) {
  const { OverleafProject } = await import('./OverleafProject.mjs')
  return new OverleafProject(job.userId, job.projectId)
}

async function getJob(req, projectId) {
  const lease = req.get('X-Nextcloud-Lease')
  const linkId = req.get('X-Nextcloud-Link')
  const credentialId = req.get('X-Nextcloud-Credential')
  if (!lease || !linkId || !credentialId) throw new SyncError('lease')
  const job = await store.projects.findOne(
    {
      projectId,
      linkId,
      lease,
      server: { $in: Settings.nextcloudSync.connectionServers },
      enabled: true,
      stopRequested: { $ne: true },
      due: { $gt: new Date() },
    },
    { projection: { entries: 0, resolutions: 0, conflicts: 0 } }
  )
  if (!job) throw new SyncError('stopped')
  return { ...job, credentialId }
}

async function authorize(job) {
  const [account, member] = await Promise.all([
    store.account(job.userId),
    access(job.userId, job.projectId),
  ])
  if (!member) throw new SyncError('inactive')
  assertWorkerAccount(account, job, job.credentialId)
  if (!isAllowedAccount(Settings.nextcloudSync, account))
    throw new SyncError('stopped')
  return member
}

async function inspect(req, res) {
  const { params } = parseReq(req, inspectSchema)
  const op = params.operation
  const { body } = parseReq(req, z.object({ body: bodies[op] }))
  const job = await getJob(req, params.project_id)
  const member = await authorize(job)
  if (op === 'member')
    return res.json({
      ...member,
      maxBytes: Settings.maxUploadSize,
      maxTextBytes: 3 * Settings.max_doc_length,
      maxEntries: Settings.maxEntitiesPerProject,
    })
  const project = await projectFor(job)
  switch (op) {
    case 'version':
      // A worker may have lost the HTTP reply while web was still applying the
      // import. Read the recovery version after that writer releases its lock.
      if (uncertainTransferPaths(job).size) {
        return res.json(await project.withImportLock(() => project.version()))
      }
      return res.json(await project.version())
    case 'snapshot': {
      const { files, dirs } = await project.snapshot(body.version)
      return res.json({ files: [...files], dirs: [...dirs] })
    }
    case 'paths':
      return res.json(
        body.paths.map((path) => ({
          valid: project.validPath(path),
          ignored: project.ignore(path),
        }))
      )
    case 'confirm':
      await project.confirmFile(body.path, body.file)
      return res.json(null)
  }
}

async function apply(req, res) {
  const { params } = parseReq(req, applySchema)
  const job = await getJob(req, params.project_id)
  const member = await authorize(job)
  if (member.mode !== 'edit') throw new SyncError('inactive')
  const project = await projectFor(job)
  const length = Number(req.get('Content-Length') ?? NaN)
  if (req.get('Content-Type') !== 'application/octet-stream')
    return res.sendStatus(415)
  if (!Number.isSafeInteger(length) || length < 0) return res.sendStatus(411)
  // This rejection occurs before apply() and before recording any write intent.
  if (length > Settings.maxUploadSize)
    return res.set('X-Nextcloud-Import-Rejected', 'too-large').sendStatus(413)
  let change
  try {
    change = changeSchema.parse(
      JSON.parse(Buffer.from(req.get('X-Nextcloud-Change'), 'base64url'))
    )
  } catch {
    return res.sendStatus(400)
  }
  const { path, expected, expectedId, hashes } = change
  if (
    !project.validPath(path) ||
    (!hashes && (length || !expected || !expectedId))
  )
    return res.sendStatus(400)
  const result = await project.apply(
    path,
    expected,
    hashes ? req : null,
    async () => {
      if (!job.finalSync && !(await countConnectedClients(job.projectId)))
        throw new SyncError('closed')
      const member = await authorize(job)
      if (member.mode !== 'edit') throw new SyncError('inactive')
      await store.beginImport(job, path)
    },
    expectedId,
    hashes
  )
  res.json(result)
}

function handle(action) {
  return expressify(async (req, res) => {
    try {
      await action(req, res)
    } catch (err) {
      if (!(err instanceof SyncError)) throw err
      res.status(409).json({ code: err.code, path: err.path })
    }
  })
}

export default { inspect: handle(inspect), apply: handle(apply) }
