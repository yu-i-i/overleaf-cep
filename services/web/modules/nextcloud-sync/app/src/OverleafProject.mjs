import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import DocumentUpdater from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import EditorController from '../../../../app/src/Features/Editor/EditorController.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import { runWithGitSyncLock } from '../../../git-sync/common/app/src/SyncLock.mjs'
import History from '../../../git-sync/common/app/src/HistoryManager.mjs'
import {
  getEntryHash,
  inspectPullHistory,
} from '../../../git-sync/common/app/src/GitMergeHelpers.mjs'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'

function collision(path, tree) {
  const fold = (name) => name.normalize('NFC').toLowerCase()
  const parts = path.split('/')
  const parents = new Map(
    parts.map((_, i) => {
      const name = parts.slice(0, i + 1).join('/')
      return [fold(name), name]
    })
  )
  return (
    tree.dirs.has(path) ||
    [...tree.files.keys(), ...tree.dirs].some((existing) => {
      const intended = parents.get(fold(existing))
      return (
        intended !== undefined &&
        (intended !== existing ||
          (existing !== path && tree.files.has(existing)))
      )
    })
  )
}

export class OverleafProject {
  constructor(userId, projectId) {
    this.userId = userId
    this.id = projectId
  }

  validPath(path) {
    const absolute = '/' + path
    return SafePath.isAllowedLength(absolute) && SafePath.isCleanPath(absolute)
  }

  ignore(path) {
    return FileTypeManager.shouldIgnore('/' + path)
  }

  withImportLock(action) {
    return runWithGitSyncLock(this.id, action)
  }

  async version() {
    await DocumentUpdater.promises.flushProjectToMongo(this.id)
    const version = await History.latestVersion(this.id)
    if (!Number.isSafeInteger(version) || version < 0)
      throw new SyncError('changed')
    return version
  }

  async snapshot(version) {
    const [snapshot, entities] = await Promise.all([
      History.getProjectSnapshot(this.id, version),
      ProjectEntityHandler.promises.getAllEntities(this.id),
    ])
    const files = new Map()
    function add({ path, doc, file }) {
      const relative = path.slice(1)
      const hash = getEntryHash(
        Object.hasOwn(snapshot, relative) ? snapshot[relative] : null
      )
      if (!hash || !/^[0-9a-f]{40}$/.test(hash) || files.has(relative))
        throw new SyncError('changed', relative)
      files.set(relative, {
        id: (doc || file)._id,
        hash,
        doc: Boolean(doc),
        linked: Boolean(file?.linkedFileData?.provider),
      })
    }
    entities.docs.forEach(add)
    entities.files.forEach(add)
    if (
      Object.entries(snapshot).some(
        ([path, entry]) => entry && !files.has(path)
      )
    )
      throw new SyncError('changed')
    return {
      files,
      dirs: new Set(
        entities.folders.map((folder) => folder.path.slice(1)).filter(Boolean)
      ),
    }
  }

  async confirmFile(path, expected) {
    const tree = await this.snapshot(await this.version())
    const current = tree.files.get(path)
    if (
      current?.hash !== expected?.hash ||
      String(current?.id) !== String(expected?.id) ||
      collision(path, tree)
    )
      throw new SyncError('changed', path)
  }

  async apply(path, expected, stream, beforeWrite, expectedId, hashes) {
    return this.withImportLock(async () => {
      const before = await this.version()
      const tree = await this.snapshot(before)
      const file = tree.files.get(path)
      if (
        (file?.hash ?? null) !== expected ||
        (expectedId !== undefined && String(file?.id) !== String(expectedId)) ||
        file?.linked ||
        collision(path, tree)
      )
        throw new SyncError('changed', path)
      await beforeWrite()
      let hash = null
      if (stream === null) {
        // Delete the observed document or file by ID. A folder must never be removed recursively.
        await EditorController.promises.deleteEntity(
          this.id,
          file.id,
          file.doc ? 'doc' : 'file',
          'nextcloud',
          this.userId
        )
      } else {
        const result = await UpdateMerger.promises.mergeUpdate(
          this.userId,
          this.id,
          '/' + path,
          stream,
          'nextcloud'
        )
        hash = result.entityType === 'doc' ? hashes.doc : hashes.binary
      }
      const after = await this.version()
      const snapshot = await History.getProjectSnapshot(this.id, after)
      const actual = getEntryHash(
        Object.hasOwn(snapshot, path) ? snapshot[path] : null
      )
      const { interleaved } = await inspectPullHistory(
        this.id,
        before,
        after,
        'nextcloud'
      )
      if (actual !== hash || interleaved) throw new SyncError('review', path)
      return hash
    })
  }
}
