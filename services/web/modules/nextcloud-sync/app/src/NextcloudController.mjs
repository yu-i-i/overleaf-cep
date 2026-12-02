import { randomUUID } from 'node:crypto'
import Settings from '@overleaf/settings'
import { fetchNothing, RequestFailedError } from '@overleaf/fetch-utils'
import { expressify } from '@overleaf/promise-utils'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import UserAuditLogHandler from '../../../../app/src/Features/User/UserAuditLogHandler.mjs'
import {
  parseReq,
  z,
  zz,
} from '../../../../app/src/infrastructure/Validation.mjs'
import { beginLogin, finishLogin } from './NextcloudAuth.mjs'
import { access } from './ProjectAccess.mjs'
import { store } from './NextcloudStore.mjs'
import { link, unlink } from './NextcloudAccount.mjs'
import EditorRealTimeController from '../../../../app/src/Features/Editor/EditorRealTimeController.mjs'
import { isAllowedAccount, warningStates } from '@overleaf/nextcloud-sync/protocol'

const { servers, serverNames } = Settings.nextcloudSync
const allowedAccount = account => isAllowedAccount(Settings.nextcloudSync, account)
const projectParams = z.object({ project_id: zz.objectId() })
const projectSchema = z.object({ params: projectParams })
const statusChangedSchema = z.object({
  params: projectParams,
  body: z.object({ userId: zz.objectId() }),
})
const lastEditorSchema = z.object({
  params: projectParams,
  body: z.object({ clientId: z.string().min(1).max(128) }),
})
const syncSchema = z.object({
  params: projectParams,
  body: z.object({
    action: z.enum(['sync', 'resume', 'new-folder', 'overwrite-folder', 'rename-folder']),
    folderConflictId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
})
const activitySchema = z.object({
  params: projectParams,
  body: z.object({ joined: z.boolean().optional() }).optional(),
})
const settingSchema = z.object({
  params: projectParams,
  body: z.object({ enabled: z.boolean() }),
})
const resolutionSchema = z.object({
  params: projectParams,
  body: z.object({
    choices: z
      .array(
        z.object({
          id: z.string().regex(/^[a-f0-9]{64}$/),
          source: z.enum(['nextcloud', 'overleaf']),
        })
      )
      .min(1)
      .max(Settings.maxEntitiesPerProject * 2),
  }),
})
const pollSchema = z.object({ body: z.object({ id: z.string().uuid() }) })
const user = (req) => String(SessionManager.getLoggedInUserId(req.session))

function audit(req, operation) {
  const id = user(req)
  UserAuditLogHandler.addEntryInBackground(id, operation, id, req.ip, {
    provider: 'nextcloud',
  })
}

async function status(req, res) {
  const account = await store.account(user(req))
  res.set('Cache-Control', 'no-store').json({
    servers,
    serverNames,
    server: account?.server,
    linked: Boolean(account),
    needsAuth: Boolean(account?.authError),
    serverUnavailable: Boolean(account && !allowedAccount(account)),
    uid: account?.uid,
  })
}

async function login(req, res) {
  const userId = user(req)
  const account = await store.account(userId)
  let server = req.body?.server ?? account?.server ?? servers[0]
  if (account) {
    // The frontend continues to identify the linked instance by its actual URL.
    if (!account.authError || account.server !== server)
      return res.sendStatus(409)
    if (!allowedAccount(account)) return res.sendStatus(400)
    server = account.loginServer ?? account.server
  }
  if (!servers.includes(server)) return res.sendStatus(400)
  try {
    const { login, endpoint, token } = await beginLogin(server)
    const id = randomUUID()
    req.session.nextcloudFlow = {
      id,
      endpoint,
      token,
      server,
      userId,
      previousLinkId: account?.linkId,
      expectedServer: account?.server,
      expires: Date.now() + 20 * 60_000,
    }
    res.set('Cache-Control', 'no-store').json({ id, url: login })
  } catch {
    res.sendStatus(502)
  }
}

async function poll(req, res) {
  const { body } = parseReq(req, pollSchema)
  const userId = user(req)
  const flow = req.session.nextcloudFlow
  if (
    !flow ||
    flow.id !== body.id ||
    !servers.includes(flow.server) ||
    flow.userId !== userId ||
    Date.now() >= flow.expires
  ) {
    return res.sendStatus(410)
  }
  const { server } = flow
  try {
    const result = await finishLogin(server, flow, Settings.nextcloudSync)
    if (!result) return res.json({ linked: false })
    delete req.session.nextcloudFlow
    const { server: actualServer, loginName, appPassword } = result
    if (flow.previousLinkId && actualServer !== (flow.expectedServer ?? server))
      return res.status(409).json({ reason: 'different-account' })
    await link(
      userId, actualServer, { loginName, appPassword }, flow.previousLinkId, server
    )
  } catch (err) {
    if (err.code === 'already-linked' || err.code === 'different-account') {
      return res.status(409).json({ reason: err.code })
    }
    return res.sendStatus(502)
  }
  audit(req, 'integration-account-linked')
  res.json({ linked: true })
}

async function disconnect(req, res) {
  delete req.session.nextcloudFlow
  await unlink(user(req))
  audit(req, 'integration-account-unlinked')
  res.sendStatus(204)
}

async function projectContext(userId, projectId) {
  const account = await store.account(userId)
  if (!account) return { state: 'account' }
  const member = await access(userId, projectId)
  if (account.suspended || !member) return { state: 'inactive', account }
  return {
    account,
    mode: member.mode,
    state: !allowedAccount(account)
      ? 'server-unavailable'
      : account.authError
        ? 'auth'
        : undefined,
  }
}

async function projectStatus(req, res) {
  const projectId = parseReq(req, projectSchema).params.project_id
  const userId = user(req)
  const context = await projectContext(userId, projectId)
  res.set('Cache-Control', 'no-store')
  if (!context.account)
    return res.json({
      state: context.state,
      servers,
      serverNames,
      enabled: false,
      disconnectedEnabled: await store.hasDetachedEnabledProject(
        userId,
        projectId
      ),
    })
  const job = await store.status(context.account, projectId)
  if (job?.unlinkAfter) {
    return res.json({
      state: context.state || 'disabled',
      enabled: false,
      unlinking: true,
      server: context.account.server,
      serverNames,
      mode: context.mode,
    })
  }
  const enabled = job?.enabled === true
  const state =
    context.state ||
    (!enabled
      ? job?.state === 'folder-exists'
        ? 'folder-exists'
        : 'disabled'
      : job.lease && job.due > new Date()
        ? 'running'
        : job.retryAt > new Date() && job.due && !job.lease
          ? 'rate-limited'
          : job.due && job.due <= new Date() && !job.lease
          ? 'queued'
          : job.state)
  // Keep the last conflict snapshot available while another pass is pending.
  const hasConflicts =
    enabled && (job.state === 'conflict' || Array.isArray(job.conflicts))
  const showConflicts =
    state === 'conflict' ||
    (hasConflicts && ['queued', 'running', 'rate-limited'].includes(state))
  const conflictPaths = showConflicts
    ? job.conflictPaths ??
      (job.state === 'conflict'
        ? job.paths
        : job.conflicts?.map((file) => file.path))
    : undefined
  const serverAvailable = allowedAccount(context.account)
  const folderUrl =
    job?.folderId && serverAvailable
      ? context.account.server + '/index.php/f/' + encodeURIComponent(job.folderId)
      : undefined
  res.json({
    state,
    enabled,
    hasConflicts,
    folderReview: state === 'review' && job?.folderOperation?.kind === 'move-target' && !job.pending,
    warningState:
      enabled && !context.state && job.state !== 'ok'
        ? warningStates.includes(job.state)
          ? job.state
          : job.warningState
        : undefined,
    server: context.account.server,
    serverNames,
    mode: context.mode,
    folderConflictId:
      ['folder-exists', 'folder-rename-conflict'].includes(state) ? job.folderConflictId : undefined,
    folderConflictReason:
      ['folder-exists', 'folder-rename-conflict'].includes(state) ? job.folderConflictReason : undefined,
    folder: serverAvailable ? job?.folder : undefined,
    folderUrl,
    paths: enabled || state === 'folder-exists'
      ? showConflicts
        ? conflictPaths?.filter((path) =>
            !job.oversizedPaths?.includes(path) && !job.lockedPaths?.includes(path)
          )
        : job?.paths
      : [],
    oversizedPaths: showConflicts ? job.oversizedPaths : undefined,
    lockedPaths: enabled && !context.state ? job?.lockedPaths : undefined,
    conflicts:
      showConflicts
        ? job.conflicts
            ?.filter((file) =>
              !job.oversizedPaths?.includes(file.path) && !job.lockedPaths?.includes(file.path)
            )
            .map((file) => ({
              ...file,
              canImport: file.canImport && context.mode === 'edit',
            }))
        : undefined,
    lastSynced: job?.lastSynced,
    lastResultState: job?.lastResultState,
  })
}

async function setProjectEnabled(req, res) {
  const {
    params: { project_id: projectId },
    body: { enabled },
  } = parseReq(req, settingSchema)
  const context = await projectContext(user(req), projectId)
  if (!context.account || (enabled && context.state)) return res.sendStatus(403)
  try {
    await store.setEnabled(context.account, projectId, enabled)
  } catch (err) {
    if (err.code === 'server-unavailable') return res.sendStatus(403)
    if (err.code === 'changed') return res.sendStatus(409)
    throw err
  }
  res.sendStatus(204)
}

// This route is private-API authenticated, not callable by editor clients.
// A completed job has already released its lease; the event carries no data.
async function statusChanged(req, res) {
  const { params, body } = parseReq(req, statusChangedSchema)
  await EditorRealTimeController.emitToRoom(
    String(params.project_id),
    'nextcloudSyncStatusChangedForUser',
    String(body.userId)
  )
  res.sendStatus(204)
}

async function opened(req, res) {
  const { params, body } = parseReq(req, activitySchema)
  await store.opened(params.project_id, body?.joined === true)
  res.json({ interval: Settings.nextcloudSync.interval })
}

async function editorJoined(req, res) {
  const { params } = parseReq(req, projectSchema)
  await store.opened(params.project_id, true)
  res.sendStatus(204)
}

async function lastEditorLeft(req, res) {
  const { params, body } = parseReq(req, lastEditorSchema)
  await store.closed(params.project_id, body.clientId)
  res.sendStatus(204)
}

async function resolveConflicts(req, res) {
  const { params, body } = parseReq(req, resolutionSchema)
  const projectId = params.project_id
  const context = await projectContext(user(req), projectId)
  if (
    context.state ||
    (context.mode !== 'edit' &&
      body.choices.some((choice) => choice.source === 'nextcloud'))
  )
    return res.sendStatus(403)
  try {
    await store.resolve(context.account, projectId, body.choices)
  } catch (err) {
    if (err.code === 'server-unavailable') return res.sendStatus(403)
    if (err.code === 'changed') return res.sendStatus(409)
    throw err
  }
  res.sendStatus(202)
}

async function syncNow(req, res) {
  const {
    body,
    params: { project_id: projectId },
  } = parseReq(req, syncSchema)
  const context = await projectContext(user(req), projectId)
  if (context.state) return res.sendStatus(403)
  if (['overwrite-folder', 'rename-folder'].includes(body.action) && !body.folderConflictId)
    return res.sendStatus(400)
  try {
    const url = new URL(
      `project/${projectId}/sync`,
      Settings.apis.nextcloudSync.url.replace(/\/?$/, '/')
    )
    const { user, pass } = Settings.apis.web
    await fetchNothing(url, {
      method: 'POST',
      basicAuth: { user, password: pass },
      json: {
        linkId: context.account.linkId,
        action: body.action,
        ...(['overwrite-folder', 'rename-folder'].includes(body.action) && {
          folderConflictId: body.folderConflictId,
        }),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    if (err instanceof RequestFailedError && err.response.status === 409)
      return res.sendStatus(409)
    return res.sendStatus(503)
  }
  res.sendStatus(202)
}

export default {
  status: expressify(status),
  login: expressify(login),
  poll: expressify(poll),
  disconnect: expressify(disconnect),
  editorJoined: expressify(editorJoined),
  lastEditorLeft: expressify(lastEditorLeft),
  resolveConflicts: expressify(resolveConflicts),
  opened: expressify(opened),
  setProjectEnabled: expressify(setProjectEnabled),
  projectStatus: expressify(projectStatus),
  statusChanged: expressify(statusChanged),
  syncNow: expressify(syncNow),
}
