import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import archiver from 'archiver'
import Settings from '@overleaf/settings'
import ProjectUploadManager from '../../../../app/src/Features/Uploads/ProjectUploadManager.mjs'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import { NextcloudImportClient } from './NextcloudImportClient.mjs'
import { isAllowedAccount, SyncError } from '@overleaf/nextcloud-sync/protocol'
import { remainingImportTime } from '@overleaf/nextcloud-sync/http'
import { store } from './NextcloudStore.mjs'

const maxBytes = () => Settings.maxUploadSize
const importTimeout = () => Settings.projectUploadTimeout ?? 120_000

export async function importAccount(userId, server, uid, deadline = Date.now() + importTimeout()) {
  const account = await store.account(userId)
  remainingImportTime(deadline)
  if (!account || account.suspended || account.authError ||
      !isAllowedAccount(Settings.nextcloudSync, account))
    throw new SyncError('auth')
  if (account.server !== server || account.uid !== uid)
    throw new SyncError('changed')
  return { account, dav: new NextcloudImportClient(account, deadline) }
}

export async function browse(userId, { server, uid, folder }) {
  const { dav } = await importAccount(userId, server, uid)
  const listing = await dav.listing(folder)
  const self = listing?.get('')
  if (!self?.directory) throw new SyncError('folder-missing')
  return {
    id: self.id,
    entries: [...listing].flatMap(([name, entry]) =>
      name && (entry.directory || /\.zip$/i.test(name))
        ? [{ name, id: entry.id, etag: entry.etag, directory: entry.directory }]
        : []
    ),
  }
}

async function packFolder(dav, root, directory, archivePath, guard) {
  const { files } = await dav.tree(root)
  const included = new Map()
  const dirs = new Set()
  for (const [name, entry] of files) {
    if (FileTypeManager.shouldIgnore('/' + name)) continue
    const parents = []
    for (let index = name.lastIndexOf('/'); index !== -1; index = name.lastIndexOf('/', index - 1)) {
      // The DAV parser guarantees nonempty, safe path segments.
      if (index === 0) throw new SyncError('invalid-path', name)
      parents.push(name.slice(0, index))
    }
    if (parents.some(parent => FileTypeManager.shouldIgnore('/' + parent))) continue
    included.set(name, entry)
    for (const parent of parents) dirs.add(parent)
  }
  if (!included.size) throw new SyncError('empty-folder')
  if (included.size + dirs.size > Settings.maxEntitiesPerProject)
    throw new SyncError('too-many')

  // Validate only the entities that will actually be written to the project.
  const names = new Set()
  for (const name of [...dirs, ...included.keys()]) {
    const folded = name.normalize('NFC').toLowerCase()
    const absolute = '/' + name
    if (names.has(folded) || !SafePath.isAllowedLength(absolute) || !SafePath.isCleanPath(absolute))
      throw new SyncError('invalid-path', name)
    names.add(folded)
  }
  // Validate the complete retained size before downloading any file. The
  // DAV client separately enforces each download's size and revision.
  let total = 0
  for (const [name, entry] of included) {
    total += entry.size
    if (total > maxBytes()) throw new SyncError('too-large', name)
  }
  const staging = path.join(directory, 'contents')
  await fs.promises.mkdir(staging)
  for (const [name, entry] of included) {
    await guard()
    const bytes = await dav.download(root.path + '/' + name, entry)
    const target = path.join(staging, name)
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    await fs.promises.writeFile(target, bytes, { flag: 'wx' })
  }
  const end = await dav.stat(root.path)
  if (!end?.directory || end.id !== root.id || end.etag !== root.etag)
    throw new SyncError('changed')
  await guard()
  // Wrap the contents once, as Overleaf's ZIP importer strips a single top-level directory.
  const archive = archiver('zip')
  const output = pipeline(archive, fs.createWriteStream(archivePath, { flags: 'wx' }))
  try {
    archive.directory(staging, 'project')
    await Promise.all([archive.finalize(), output])
  } catch (err) {
    archive.destroy()
    await output.catch(() => {})
    throw err
  }
}

const importLock = LockManager.withTimeout(300)

export function importProject(userId, selection) {
  return importLock.promises.runWithLock('nextcloudImport', String(userId), () =>
    importSelection(userId, selection)
  )
}

async function importSelection(userId, { server, uid, source, id, kind, etag }) {
  if (!source || (kind === 'zip' && !/\.zip$/i.test(source)))
    throw new SyncError('invalid-path')
  const deadline = Date.now() + importTimeout()
  const { account, dav } = await importAccount(userId, server, uid, deadline)
  const guard = async () => {
    remainingImportTime(deadline)
    const current = await store.account(userId)
    remainingImportTime(deadline)
    if (!current || current.suspended ||
        current.linkId !== account.linkId || current.credentialId !== account.credentialId)
      throw new SyncError('changed')
    if (current.authError) throw new SyncError('auth')
  }
  const root = await dav.stat(source)
  if (!root || root.id !== id || root.directory !== (kind === 'folder') ||
      (kind === 'zip' && root.etag !== etag))
    throw new SyncError('changed')
  const directory = await fs.promises.mkdtemp(path.join(Settings.path.dumpFolder, 'nextcloud-import-'))
  const archivePath = path.join(directory, 'project.zip')
  try {
    if (kind === 'folder') {
      await packFolder(dav, { path: source, ...root }, directory, archivePath, guard)
    } else {
      const bytes = await dav.download(source, root)
      await fs.promises.writeFile(archivePath, bytes, { flag: 'wx' })
    }
    await guard()
    const basename = path.posix.basename(source)
    const name = kind === 'zip' ? basename.replace(/\.zip$/i, '') : basename
    // The retrieval deadline ends here. Await project creation to completion:
    // timing out this promise would not cancel the standard uploader.
    // The standard uploader fixes invalid project names and adds a numeric
    // suffix if the proposed name is already used. Import never creates a sync mapping.
    const { project } = await ProjectUploadManager.promises.createProjectFromZipArchiveWithName(userId, name, archivePath)
    return { projectId: String(project._id) }
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
