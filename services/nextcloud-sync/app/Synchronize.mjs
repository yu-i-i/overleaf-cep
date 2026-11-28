import { createHash } from 'node:crypto'
import { DavError } from '@overleaf/nextcloud-sync/http'
import { blobHash } from './BlobHash.mjs'
import { readTree } from './Tree.mjs'
import {
  SyncError,
  safeSegment,
  uncertainTransferPaths,
} from '@overleaf/nextcloud-sync/protocol'

const OVERWRITE_INSPECTION_TIMEOUT_MS = 60_000

function parentOf(path) {
  const end = path.lastIndexOf('/')
  return end < 0 ? '' : path.slice(0, end)
}

export function chooseAction(
  base,
  local,
  remote,
  writable,
  equivalent = false
) {
  if (local === remote || equivalent) return 'record'
  if (base && local === base.local && remote === base.remote) return 'record'
  const oursChanged = local !== (base?.local ?? null)
  const theirsChanged = remote !== (base?.remote ?? null)
  if (oursChanged && !theirsChanged)
    return local === null ? 'delete-remote' : 'upload'
  if (!writable) return !base && local === null ? 'ignore' : 'conflict'
  if (!oursChanged && theirsChanged)
    return remote === null ? 'delete-local' : 'download'
  return 'conflict'
}

export function projectFolderName(title) {
  if (
    !safeSegment(title) ||
    /[<>:"|?*]/.test(title) ||
    /^[.\s]|[.\s]$/.test(title) ||
    Buffer.byteLength(title) > 255
  ) {
    throw new SyncError('folder-name')
  }
  return title
}

function folderConflict(path, root, target, reason) {
  const error = new SyncError(root ? 'folder-rename-conflict' : 'folder-exists', path)
  if (reason) {
    error.folderConflictReason = reason
  } else {
    error.folderConflictId = createHash('sha256')
      .update(JSON.stringify([root?.id ?? null, path, target.id, target.etag]))
      .digest('hex')
  }
  return error
}

function timestampedPath(path) {
  const time = new Date().toISOString().replace(/:/g, '-').replace('T', '_')
  const suffix = ' (' + time + ')'
  const name = Array.from(path.slice('Overleaf/'.length))
  while (Buffer.byteLength(name.join('') + suffix) > 255) name.pop()
  return 'Overleaf/' + name.join('') + suffix
}

export async function projectFolder(
  dav, job, title, guard, saveFolder, isLinkedFolder, adoptMatchingFolder,
  reservations, folderOperations, preferListing = false
) {
  const path = 'Overleaf/' + projectFolderName(title)
  let oldPath = job.folder
  let root
  const interrupted = job.folderOperation
  if (interrupted) {
    await guard()
    // Do not replay a destructive confirmation after an interrupted request.
    // Recover a moved linked folder by its original identity, not by its name.
    const destination = interrupted.to && await dav.stat(interrupted.to)
    if (interrupted.kind === 'move-source' &&
        interrupted.id === job.folderId &&
        destination?.directory && destination.id === interrupted.id) {
      await reservations?.reserve('id', destination.id)
      await guard()
      await saveFolder(interrupted.to, destination.id, interrupted.title)
      oldPath = interrupted.to
      job = { ...job, folder: oldPath, projectTitle: interrupted.title }
    } else {
      const source = await dav.stat(interrupted.from)
      await guard()
      // A replacement at the original path is not evidence of a failed MOVE.
      // Preserve the checkpoint and park the job until the user reviews it.
      if (interrupted.kind === 'move-target' &&
          (!source?.directory || source.id !== interrupted.id) &&
          (!destination?.directory || destination.id !== interrupted.id))
        throw new SyncError('review', interrupted.from)
      await folderOperations.clear()
    }
  }
  if (oldPath) {
    // A normal full pass can identify the mapped root and read its children
    // in the same request. Keep the existing identity checks for recovery.
    let initialListing
    if (preferListing && !interrupted && oldPath === path) {
      initialListing = await dav.listing(oldPath, 1)
      root = initialListing?.get('')
    } else {
      root = await dav.stat(oldPath)
    }
    if (!root?.directory || root.id !== job.folderId) {
      // Find the original directory by ID, never adopt a replacement.
      const siblings = await dav.listing('Overleaf', 1)
      const found = siblings && [...siblings].find(
        ([name, item]) => name && item.directory && item.id === job.folderId
      )
      if (!found) throw new SyncError('folder-missing', oldPath)
      oldPath = 'Overleaf/' + found[0]
      root = found[1]
      initialListing = undefined
    }
    if (oldPath === path) {
      if (oldPath !== job.folder || job.projectTitle !== title)
        await saveFolder(path, root.id, title)
      return { path, ...root, initialListing }
    }
  } else {
    await guard()
    await dav.ensureFolder('Overleaf')
  }

  async function blockedReason(target) {
    if (!target || target.id === root?.id) return 'changed'
    if (!target.directory) return 'file'
    if (await isLinkedFolder(target.id)) return 'linked'
  }

  async function occupied(target, allowResolution) {
    if (target.directory) await reservations?.reserve('id', target.id)
    await guard()
    const reason = await blockedReason(target)
    const canReplace = !reason
    const conflict = folderConflict(path, root, target, reason)
    const resolution = job.folderResolution
    const overwrite = resolution?.action === 'overwrite-folder'
    const confirmed = !interrupted && allowResolution && canReplace &&
      resolution?.id === conflict.folderConflictId &&
      (overwrite || resolution?.action === 'rename-folder')
    if (!confirmed) {
      // Only compare contents when no valid explicit operation was confirmed.
      const source = root && { path: oldPath, ...root }
      if (canReplace && await adoptMatchingFolder?.({ path, ...target }, source))
        return { path, ...target, adopted: true }
      throw conflict
    }

    await guard()
    const current = await dav.stat(path)
    const currentReason = await blockedReason(current)
    if (currentReason || current.id !== target.id || current.etag !== target.etag) {
      throw folderConflict(path, root, current, currentReason)
    }
    // Avoid inspecting an occupied destination if the original source is
    // already unavailable. Repeat the check immediately before mutation.
    const verifySource = async () => {
      if (!oldPath) return
      const source = await dav.stat(oldPath)
      if (!source?.directory || source.id !== root.id)
        throw new SyncError('folder-missing', oldPath)
      if (source.etag !== root.etag) throw new SyncError('changed', oldPath)
    }
    await guard()
    await verifySource()
    if (await isLinkedFolder(current.id))
      throw folderConflict(path, root, current, 'linked')
    if (overwrite) {
      // A separately shared descendant can have its own project mapping under
      // a different path/account. Reserve its identity before checking ownership.
      // Fail closed if the bounded traversal cannot establish the whole tree.
      const deadline = performance.now() + OVERWRITE_INSPECTION_TIMEOUT_MS
      const signal = AbortSignal.timeout(OVERWRITE_INSPECTION_TIMEOUT_MS)
      const checkTime = () => {
        if (signal.aborted || performance.now() >= deadline)
          throw folderConflict(path, root, current, 'inspection-timeout')
      }
      const inspectionGuard = async () => {
        checkTime()
        await guard(false)
        checkTime()
      }
      try {
        await readTree(
          dav,
          { path, ...current },
          20_000,
          inspectionGuard,
          async (entry) => {
            await inspectionGuard()
            // The mapping lookup excludes this job. A shared descendant can
            // nevertheless be the very folder we intend to move afterwards.
            if (entry.id === root?.id)
              throw folderConflict(path, root, current, 'source-contained')
            await reservations?.reserve('id', entry.id)
            checkTime()
            if (await isLinkedFolder(entry.id))
              throw folderConflict(path, root, current, 'linked')
            checkTime()
          },
          signal
        )
        checkTime()
      } catch (err) {
        if (err instanceof SyncError && ['too-many', 'listing-too-large'].includes(err.code))
          throw folderConflict(path, root, current, 'inspection-limit')
        if (signal.aborted && (err.name === 'TimeoutError' || err.name === 'AbortError'))
          throw folderConflict(path, root, current, 'inspection-timeout')
        if (err instanceof SyncError && err.code === 'changed') {
          checkTime()
          const latest = await dav.stat(path, signal).catch(error => {
            checkTime()
            throw error
          })
          checkTime()
          if (!latest?.directory || latest.id !== current.id || latest.etag !== current.etag)
            throw folderConflict(path, root, latest, await blockedReason(latest))
        }
        throw err
      }
    }
    const renamed = overwrite ? undefined : timestampedPath(path)
    await folderOperations?.begin({
      kind: overwrite ? 'delete-target' : 'move-target',
      from: path, ...(renamed && { to: renamed }),
      id: current.id, etag: current.etag,
    })
    await guard()
    // The inspection, checkpoint write and lock renewal may have taken time.
    // No remote mutation has been attempted, so a failed preflight can clear
    // the operation marker without introducing an uncertain outcome.
    try {
      await verifySource()
    } catch (err) {
      await folderOperations?.clear()
      throw err
    }
    // Do not perform another database or source-folder request between this
    // final identity check and DELETE. SabreDAV does not reliably enforce
    // specific collection ETags, so an external-client race remains possible.
    const latest = await dav.stat(path)
    if (!latest?.directory || latest.id !== current.id || latest.etag !== current.etag) {
      await folderOperations?.clear()
      throw folderConflict(path, root, latest, await blockedReason(latest))
    }
    if (overwrite) {
      await dav.remove(path, '*')
    } else {
      if (!(await dav.moveFolder(path, renamed, latest))) {
        await folderOperations?.clear()
        throw conflict
      }
      const saved = await dav.stat(renamed)
      if (!saved?.directory || saved.id !== target.id)
        throw new SyncError('changed', path)
    }
    await folderOperations?.clear()
  }

  await guard()
  if (reservations) {
    const parent = await dav.stat('Overleaf')
    if (!parent?.directory) throw new SyncError('folder', 'Overleaf')
    // Shared mounts can expose the same parent ID to different accounts.
    // Normalize the name so case/Unicode aliases cannot bypass the reservation.
    await reservations.reserve(
      'path', parent.id, title.normalize('NFC').toLowerCase()
    )
    await guard()
  }
  const target = await dav.stat(path)
  // On a case-insensitive filesystem the destination may refer to the
  // source itself. Never move it aside as a conflicting folder.
  if (target && target.id !== root?.id) {
    const adopted = await occupied(target, true)
    if (adopted) return adopted
  }
  await guard()
  if (oldPath) {
    await folderOperations?.begin({
      kind: 'move-source', from: oldPath, to: path,
      id: root.id, etag: root.etag, title,
    })
  }
  const created = oldPath
    ? await dav.moveFolder(oldPath, path, root)
    : await dav.mkdir(path)
  if (!created) {
    // A negative result is an explicit refusal, not an ambiguous response.
    if (oldPath) await folderOperations?.clear()
    const current = await dav.stat(path)
    if (current) {
      const adopted = await occupied(current, false)
      if (adopted) return adopted
    }
    throw new SyncError('changed', path)
  }
  const next = await dav.stat(path)
  if (!next?.directory || (oldPath && next.id !== root.id))
    throw new SyncError('changed', path)
  await reservations?.reserve('id', next.id)
  await guard()
  if (!oldPath) {
    // MKCOL does not return the new folder ID. Never register a directory
    // containing unexpected files or subdirectories as a fresh export.
    const listing = await dav.listing(path, 1)
    const current = listing?.get('')
    if (!current) throw new SyncError('changed', path)
    const reason = await blockedReason(current)
    if (reason || listing.size !== 1)
      throw folderConflict(path, root, current, reason)
    if (current.id !== next.id || current.etag !== next.etag)
      throw new SyncError('changed', path)
    await guard()
  }
  await saveFolder(path, next.id, title)
  return { path, ...next }
}

// Overleaf's mkdirp and entity lookups can match names case-insensitively.
function ambiguousPaths(local, remote) {
  const names = new Map()
  const blocked = new Set()
  for (const path of [
    ...local.dirs,
    ...remote.dirs,
    ...local.files.keys(),
    ...remote.files.keys(),
  ]) {
    const folded = path.normalize('NFC').toLowerCase()
    const other = names.get(folded)
    if (other && path !== other) {
      blocked.add(path)
      blocked.add(other)
    }
    names.set(folded, path)
    if (
      (local.files.has(path) && remote.dirs.has(path)) ||
      (remote.files.has(path) && local.dirs.has(path))
    ) {
      blocked.add(path)
    }
  }
  return blocked
}

function underBlockedPath(path, blocked) {
  for (let current = path; current; current = parentOf(current)) {
    if (blocked.has(current)) return true
  }
  return false
}

function describeConflict(folderId, path, file, entry, canImport) {
  // A choice remains valid across polls and unrelated edits, but only for these two revisions.
  const versions = [
    folderId,
    path,
    file?.id,
    file?.hash,
    entry?.id,
    entry?.etag,
    canImport,
  ]
  const id = createHash('sha256').update(JSON.stringify(versions)).digest('hex')
  return {
    path,
    id,
    hasOverleaf: Boolean(file),
    hasNextcloud: Boolean(entry),
    canImport,
  }
}

// A shared subfolder can be another project's root under a different path.
async function readProjectTree(dav, root, maxEntries, guard, store, options) {
  const directories = new Map()
  const tree = await readTree(
    dav, root, maxEntries, guard, (entry, path) => directories.set(path, entry.id),
    undefined, options
  )
  const linkedPaths = []
  if (directories.size) {
    const linkedIds = await store.linkedFolderIds([...directories.values()])
    for (const [path, id] of directories) {
      if (linkedIds.has(id)) linkedPaths.push(path)
    }
  }
  return { ...tree, linkedPaths }
}

async function matchingEntries(dav, root, project, maxEntries, guard, store, source) {
  const version = await project.version()
  const local = await project.snapshot(version)
  let remote
  try {
    remote = await readProjectTree(dav, root, maxEntries, guard, store)
    if (remote.linkedPaths.length)
      throw folderConflict(root.path, source, root, 'linked')
  } catch (err) {
    if (err instanceof SyncError && ['too-many', 'listing-too-large'].includes(err.code)) return null
    throw err
  }
  // Synchronization tracks files, not empty directories. File paths already
  // account for all directories containing files.
  if (
    local.files.size !== remote.files.size ||
    [...local.files.keys()].some((path) => !remote.files.has(path))
  ) return null
  const entries = {}
  for (const [path, file] of local.files) {
    await guard()
    const entry = remote.files.get(path)
    let bytes
    try {
      bytes = await dav.download(root.path + '/' + path, entry)
    } catch (err) {
      // A file we cannot read is not evidence of equal contents.
      if (
        (err instanceof SyncError && err.code === 'too-large') ||
        (err instanceof DavError && err.method === 'GET' && [403, 413, 423].includes(err.status))
      ) return null
      throw err
    }
    const remoteHash = blobHash(bytes)
    if (
      remoteHash !== file.hash &&
      !(file.doc &&
        Buffer.from(bytes.toString('utf8')).equals(bytes) &&
        blobHash(bytes.toString('utf8').replace(/\r\n|\r/g, '\n')) === file.hash)
    ) return null
    entries[createHash('sha256').update(path).digest('hex')] = {
      path, local: file.hash, remote: remoteHash, etag: entry.etag, remoteId: entry.id,
    }
  }
  await guard()
  const current = await dav.stat(root.path)
  if (!current?.directory || current.id !== root.id || current.etag !== root.etag ||
      await project.version() !== version)
    throw new SyncError('changed', root.path)
  return entries
}

export async function synchronize({
  dav,
  job,
  project,
  mode,
  store,
  guard,
  maxEntries,
}) {
  const uncertainPaths = uncertainTransferPaths(job)
  // Only a potentially clean pass benefits from a Depth 0 lookup. When a
  // full pass is already required, start with the directory listing instead.
  const canBeClean =
    !uncertainPaths.size &&
    !job.folderOperation &&
    job.folder === 'Overleaf/' + project.name &&
    job.cleanVersion !== undefined &&
    job.cleanMode === mode &&
    Boolean(job.cleanEtag)
  let version = canBeClean ? await project.version() : undefined
  const preferListing = !canBeClean || version !== job.cleanVersion
  const findRoot = (reservations) => {
    const folderGuard = async (force = true) => {
      await guard(force)
      await reservations?.renew(force)
    }
    return projectFolder(
      dav, job, project.name, folderGuard, store.folder, store.isLinkedFolder,
      async (target, source) => {
        // Changing folder IDs abandons the source baseline. Only switch a
        // linked project automatically when its previous folder is proven clean.
        if (source && (
          job.cleanEtag !== source.etag || uncertainPaths.size ||
          job.pending || job.conflicts?.length || job.conflictPaths?.length ||
          job.state === 'conflict'
        )) return false
        const entries = await matchingEntries(
          dav, target, project, maxEntries, () => folderGuard(false), store, source
        )
        if (!entries) return false
        if (source) {
          const current = await dav.stat(source.path)
          if (current?.id !== source.id || current.etag !== source.etag) return false
        }
        await folderGuard()
        if (await store.isLinkedFolder(target.id))
          throw new SyncError('changed', target.path)
        await store.adoptFolder(target.path, target.id, project.name, entries)
        return true
      },
      reservations, store.folderOperations, preferListing
    )
  }
  const root = store.withFolderReservations
    ? await store.withFolderReservations(findRoot)
    : await findRoot()
  // The complete baseline was committed with the new folder ID. Start a fresh
  // pass next time; do not use checkpoints or conflict choices from the old folder.
  if (root.adopted) return { state: 'ok' }
  version ??= await project.version()
  if (
    canBeClean &&
    job.cleanVersion === version &&
    job.cleanEtag === root.etag &&
    job.cleanMode === mode
  ) {
    return {
      state: 'ok',
      cleanVersion: version,
      cleanEtag: root.etag,
      cleanMode: mode,
    }
  }

  const local = await project.snapshot(version)
  const remote = await readProjectTree(
    dav, root, maxEntries, () => guard(false), store,
    { initialListing: root.initialListing, verifyFlatRoot: false }
  )
  const base = new Map(
    Object.values(await store.entries()).map((entry) => [entry.path, entry])
  )
  const paths = new Set([
    ...local.files.keys(),
    ...remote.files.keys(),
    ...base.keys(),
    ...uncertainPaths,
  ])
  await project.preparePaths?.(paths)
  const blocked = ambiguousPaths(local, remote)
  for (const path of remote.linkedPaths) blocked.add(path)
  const conflicts = new Set(blocked)
  const details = []
  const previousConflicts = new Map(
    (job.conflicts || []).map((conflict) => [conflict.path, conflict])
  )
  const oversizedPaths = new Set()
  const lockedPaths = new Set()
  const choices = new Map(
    (job.resolutions || []).map(({ id, source }) => [id, source])
  )
  const deletions = []
  let mutated = false

  function markSkipped(path, skippedPaths) {
    skippedPaths.add(path)
    // A skipped transfer is not a resolved conflict. Require a fresh choice
    // once the file can be synchronized again.
    const previous = previousConflicts.get(path)
    if (previous) {
      conflicts.add(path)
      details.push(previous)
    }
  }

  const markOversized = (path) => markSkipped(path, oversizedPaths)
  const markLocked = (path) => markSkipped(path, lockedPaths)

  function isLocked(err, method) {
    return err instanceof DavError && err.method === method && err.status === 423
  }

  async function readContent(path, read) {
    try {
      return await read()
    } catch (err) {
      if (
        (err instanceof SyncError && err.code === 'too-large') ||
        (err instanceof DavError && err.method === 'GET' && err.status === 413)
      ) {
        markOversized(path)
        return
      }
      if (isLocked(err, 'GET')) {
        markLocked(path)
        return
      }
      throw err
    }
  }

  async function verifyRoot() {
    await guard()
    const currentRoot = await dav.stat(root.path)
    if (!currentRoot?.directory || currentRoot.id !== root.id)
      throw new SyncError('folder-missing', root.path)
  }

  async function beforeChange(path, entry) {
    await verifyRoot()
    const current = await dav.stat(root.path + '/' + path)
    if (
      current?.directory ||
      (current?.etag ?? null) !== (entry?.etag ?? null) ||
      (current?.id ?? null) !== (entry?.id ?? null)
    )
      throw new SyncError('changed', path)
  }

  async function parents(path) {
    const missing = []
    for (
      let dir = parentOf(path);
      dir && !remote.dirs.has(dir);
      dir = parentOf(dir)
    )
      missing.unshift(dir)
    for (const dir of missing) {
      await verifyRoot()
      await dav.ensureFolder(root.path + '/' + dir)
      remote.dirs.add(dir)
    }
  }

  async function record(path, hash, remoteHash, entry, clearPending = false) {
    const old = base.get(path)
    const etag = entry?.etag
    const remoteId = entry?.id
    if (
      !clearPending &&
      !uncertainPaths.has(path) &&
      (hash === null
        ? !old
        : old?.local === hash && old.remote === remoteHash &&
          old.etag === etag && old.remoteId === remoteId)
    )
      return
    await store.checkpoint(
      path,
      hash === null ? null : {
        path, local: hash, remote: remoteHash, etag,
        ...(remoteId !== undefined && { remoteId }),
      },
      clearPending
    )
  }

  async function exportFile(path, method, write) {
    // Revalidate permissions and the worker account before recording intent.
    // Ordinary PUT relies on its conditional request, not another DAV stat.
    await guard()
    await store.beginExport(path)
    try {
      return await write()
    } catch (err) {
      // Only an explicit refusal of the mutation itself proves it did not take
      // effect. A failed ETag readback after a successful PUT is still uncertain.
      if (
        err instanceof DavError &&
        err.method === method &&
        [401, 403, 404, 405, 409, 412, 413, 423, 429, 507].includes(err.status)
      ) {
        await store.rejectExport(path, uncertainPaths.has(path))
      }
      throw err
    }
  }

  async function applyLocal(path, entry, hash, bytes, remoteHash) {
    let result
    try {
      result = await project.apply(
        path,
        hash,
        bytes,
        bytes === null ? () => beforeChange(path, entry) : guard,
        local.files.get(path)?.id
      )
    } catch (err) {
      // Only the web endpoint's explicit pre-write refusal is safe to skip.
      // It has not created a pending marker; existing uncertainty stays intact.
      if (
        bytes === null ||
        !(err instanceof SyncError) ||
        err.code !== 'import-too-large'
      )
        throw err
      markOversized(path)
      return
    }
    await record(path, result, remoteHash, entry, true)
    mutated = true
  }

  for (const path of paths) {
    if (underBlockedPath(path, blocked)) continue
    const file = local.files.get(path)
    const entry = remote.files.get(path)
    const old = base.get(path)
    const uncertain = uncertainPaths.has(path)
    if (uncertain && !file && !entry) {
      await record(path, null, null, null)
      continue
    }
    if (
      !uncertain &&
      !file &&
      !old &&
      (mode === 'export' || project.ignore(path))
    )
      continue
    if (!project.validPath(path)) {
      conflicts.add(path)
      continue
    }
    const hash = file?.hash ?? null
    let bytes
    let remoteHash = null
    const canImport =
      mode === 'edit' &&
      !file?.linked &&
      !(uncertain && !file && !old && project.ignore(path))
    const previous = previousConflicts.get(path)
    const currentConflict = previous &&
      describeConflict(root.id, path, file, entry, canImport)
    // A successful PUT establishes the hash and ETag, even without a file
    // ID. Learn that ID from the listing; compare known IDs as before.
    const cachedRemote =
      !uncertain && entry?.id && entry.etag && old &&
      entry.etag === old.etag && typeof old.remote === 'string' &&
      (old.remoteId === undefined || entry.id === old.remoteId)
    const needsRemoteRead = entry && (!uncertain || file) && !cachedRemote
    let action
    if (needsRemoteRead && previous && previous.id === currentConflict.id) {
      // Neither observed revision has changed. Reuse the conflict without
      // downloading its body; an explicit Nextcloud choice reads it below.
      action = 'conflict'
    } else {
      // If only Nextcloud has an uncertain file, its presence already proves
      // a conflict. Read its body only for an explicit import.
      if (cachedRemote) {
        remoteHash = old.remote
      } else if (needsRemoteRead) {
        await guard(false)
        bytes = await readContent(path, () =>
          dav.download(root.path + '/' + path, entry)
        )
        if (bytes === undefined) continue
        remoteHash = blobHash(bytes)
      }
      const equivalent =
        file?.doc &&
        bytes &&
        blobHash(bytes.toString('utf8').replace(/\r\n|\r/g, '\n')) === hash &&
        Buffer.from(bytes.toString('utf8')).equals(bytes)
      // Never infer a transfer direction from an interrupted checkpoint.
      action =
        uncertain &&
        (Boolean(file) !== Boolean(entry) || (hash !== remoteHash && !equivalent))
          ? 'conflict'
          : chooseAction(old, hash, remoteHash, canImport, equivalent)
    }
    let explicit = false
    if (
      action === 'conflict' ||
      (previousConflicts.has(path) &&
        action !== 'record' &&
        action !== 'ignore')
    ) {
      const conflict = currentConflict ||
        describeConflict(root.id, path, file, entry, canImport)
      const source = choices.get(conflict.id)
      if (source === 'overleaf') {
        action = file ? 'upload' : 'delete-remote'
      } else if (source === 'nextcloud' && canImport) {
        action = entry ? 'download' : 'delete-local'
      } else {
        conflicts.add(path)
        details.push(conflict)
        continue
      }
      explicit = true
    }
    switch (action) {
      case 'record':
        await record(path, hash, remoteHash, entry)
        break
      case 'upload': {
        await guard(false)
        const content = await readContent(path, () =>
          project.read(path, version, hash)
        )
        if (content === undefined) continue
        if (explicit) await project.confirmFile(path, file)
        await parents(path)
        let etag
        try {
          etag = await exportFile(path, 'PUT', () =>
            dav.upload(root.path + '/' + path, entry?.etag, content)
          )
        } catch (err) {
          // exportFile has cleared the pending marker for an explicit refusal.
          // A failed GET during PUT readback is NOT proof of a rejected write.
          if (isLocked(err, 'PUT')) {
            markLocked(path)
            continue
          }
          if (
            !(
              err instanceof DavError &&
              err.method === 'PUT' &&
              err.status === 413
            )
          )
            throw err
          markOversized(path)
          continue
        }
        // PUT establishes the ETag and hash. Learn the file ID from the next
        // listing without an extra GET if the ETag still matches.
        await record(path, hash, hash, { etag }, true)
        mutated = true
        break
      }
      case 'download':
        // A changed ETag was read above. A known ETag can also occur after restoring a checkpoint.
        if (!bytes) {
          await guard(false)
          bytes = await readContent(path, () =>
            dav.download(root.path + '/' + path, entry)
          )
          if (bytes === undefined) continue
          remoteHash ??= blobHash(bytes)
        }
        await applyLocal(path, entry, hash, bytes, remoteHash)
        break
      case 'delete-local':
      case 'delete-remote':
        deletions.push({ action, path, entry, hash, explicit })
        break
    }
  }

  // Complete additions first, including the destination of any move.
  for (const { action, path, entry, hash, explicit } of deletions) {
    if ((conflicts.size || oversizedPaths.size || lockedPaths.size) && !explicit)
      continue
    if (action === 'delete-local') {
      await applyLocal(path, entry, hash, null, null)
    } else {
      // Confirm that a file omitted from the original Overleaf snapshot is still gone.
      await project.confirmFile(path, undefined)
      await beforeChange(path, entry)
      try {
        await exportFile(path, 'DELETE', () =>
          dav.remove(root.path + '/' + path, entry.etag)
        )
      } catch (err) {
        if (!isLocked(err, 'DELETE')) throw err
        markLocked(path)
        continue
      }
      await record(path, null, null, null, true)
      mutated = true
    }
  }
  if (conflicts.size)
    return {
      state: 'conflict',
      paths: [...conflicts].sort(),
      conflicts: details,
      ...(oversizedPaths.size && { oversizedPaths: [...oversizedPaths].sort() }),
      ...(lockedPaths.size && { lockedPaths: [...lockedPaths].sort() }),
    }
  if (oversizedPaths.size)
    return {
      state: 'too-large',
      paths: [...oversizedPaths].sort(),
      ...(lockedPaths.size && { lockedPaths: [...lockedPaths].sort() }),
      // An explicit empty list clears conflicts from the completed pass.
      conflicts: [],
    }
  if (lockedPaths.size)
    return {
      state: 'locked',
      lockedPaths: [...lockedPaths].sort(),
      conflicts: [],
    }
  // Cache only a pair of observations that needed no writes. A reread after an
  // upload could include another client's edits that this pass never examined.
  return mutated
    ? { state: 'ok' }
    : {
        state: 'ok',
        cleanVersion: version,
        cleanEtag: root.etag,
        cleanMode: mode,
      }
}
