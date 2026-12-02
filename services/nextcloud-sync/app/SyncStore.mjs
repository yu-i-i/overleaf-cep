import { createHash, randomUUID } from 'node:crypto'
import { ObjectId } from 'mongodb'
import {
  ProjectStore,
  previousConflictPaths,
} from '@overleaf/nextcloud-sync/store'
import { FolderReservations } from './FolderReservations.mjs'
import { SyncError, warningStates } from '@overleaf/nextcloud-sync/protocol'

const LEASE_MS = 180_000
const fromNow = (ms) => new Date(Date.now() + ms)
const previousWarning = {
  $cond: [{ $in: ['$state', warningStates] }, '$state', '$warningState'],
}

export class SyncStore extends ProjectStore {
  constructor(users, projects, config, liveProjects, folderLocker) {
    super(users, projects, config)
    this.liveProjects = liveProjects
    this.folderLocker = folderLocker
  }

  async linkedFolderIds(job, folderIds) {
    const filter = {
      server: job.server,
      // Include the partial index predicate so MongoDB can use (server, folderId).
      folderId: { $type: 'string', $in: folderIds },
      _id: { $ne: job._id },
    }
    const primary = { readPreference: 'primary' }
    const mappings = await this.projects.find(filter, {
      ...primary, projection: { folderId: 1, projectId: 1, unlinkAfter: 1 },
    }).toArray()
    const candidates = mappings.filter(mapping =>
      !mapping.unlinkAfter && typeof mapping.projectId === 'string' &&
      /^[a-f0-9]{24}$/.test(mapping.projectId)
    )
    if (this.liveProjects && candidates.length) {
      // Archived and trashed projects still own their folders. Only clean up
      // mappings whose project no longer exists, retaining in-flight leases.
      const owners = await this.liveProjects.distinct('_id', {
        _id: { $in: candidates.map(mapping => new ObjectId(mapping.projectId)) },
      }, primary)
      const live = new Set(owners.map(String))
      const stale = candidates.filter(mapping => !live.has(mapping.projectId))
      if (stale.length) {
        await this.forgetMappings({ _id: { $in: stale.map(mapping => mapping._id) } })
        return new Set(await this.projects.distinct('folderId', filter, primary))
      }
    }
    return new Set(mappings.map(mapping => mapping.folderId))
  }

  async isLinkedFolder(job, folderId) {
    return (await this.linkedFolderIds(job, [folderId])).has(folderId)
  }

  async queue(account, projectId, action, folderConflictId) {
    const query = {
      linkId: account.linkId,
      server: { $in: this.config.connectionServers },
      projectId,
      enabled: true,
      unlinkAfter: { $exists: false },
      lease: { $exists: false },
    }
    let update = {
      $set: {
        due: new Date(),
        state: 'queued',
      },
    }
    if (action === 'resume') {
      query.state = 'review'
      // Earlier web versions only recorded pending before an import. Promote it
      // atomically so that a worker claiming the resumed job sees the evidence.
      update = [
        {
          $set: {
            ...update.$set,
            warningState: 'review',
            // An explicit resume acknowledges an ambiguous directory MOVE.
            // Ordinary file review must not discard other operation markers.
            folderOperation: {
              $cond: [
                { $and: [
                  { $eq: ['$folderOperation.kind', 'move-target'] },
                  { $eq: [{ $type: '$pending' }, 'missing'] },
                ] },
                '$$REMOVE',
                '$folderOperation',
              ],
            },
            folderResolution: '$$REMOVE',
            uncertainExports: {
              $setUnion: [
                { $ifNull: ['$uncertainExports', []] },
                { $ifNull: ['$uncertainImports', []] },
                {
                  $cond: [
                    { $eq: [{ $type: '$pending' }, 'string'] },
                    ['$pending'],
                    [],
                  ],
                },
              ],
            },
          },
        },
        {
          $unset: [
            'pending',
            'uncertainImports',
            'cleanVersion',
            'cleanEtag',
            'cleanMode',
          ],
        },
      ]
    } else if (action === 'new-folder') {
      query.state = 'folder-missing'
      update.$set.warningState = 'folder-missing'
      update.$unset = {
        folder: '',
        folderId: '',
        folderConflictId: '',
        folderConflictReason: '',
        folderResolution: '',
        folderOperation: '',
        entries: '',
        uncertainExports: '',
        uncertainImports: '',
        conflicts: '',
        conflictPaths: '',
        oversizedPaths: '',
        lockedPaths: '',
        resolutions: '',
        cleanEtag: '',
        cleanVersion: '',
        cleanMode: '',
      }
    } else if (['overwrite-folder', 'rename-folder'].includes(action)) {
      if (!/^[a-f0-9]{64}$/.test(folderConflictId || ''))
        throw new SyncError('changed')
      // Initial collisions are disabled; only explicit confirmation can start them.
      delete query.enabled
      query.$or = [
        { state: 'folder-exists', enabled: false, folder: { $exists: false } },
        { state: 'folder-rename-conflict', enabled: true },
      ]
      query.folderConflictId = folderConflictId
      update.$set.enabled = true
      update.$set.folderResolution = { action, id: folderConflictId }
    } else {
      query.state = { $nin: ['review', 'folder-missing'] }
      update = [
        {
          $set: {
            ...update.$set,
            warningState: previousWarning,
            folderResolution: '$$REMOVE',
            conflictPaths: previousConflictPaths,
          },
        },
      ]
    }
    const result = await this.projects.updateOne(query, update)
    if (result.matchedCount) return
    if (
      action === 'sync' &&
      (await this.projects.findOne(
        {
          linkId: account.linkId,
          server: { $in: this.config.connectionServers },
          projectId,
          enabled: true,
          lease: { $exists: true },
        },
        { projection: { _id: 1 } }
      ))
    )
      return
    throw new SyncError('changed')
  }

  async markAuthError(userId, linkId, credentialId) {
    const result = await this.users.updateOne(
      {
        _id: new ObjectId(userId),
        'nextcloud.linkId': linkId,
        'nextcloud.credentialId': credentialId,
      },
      { $set: { 'nextcloud.authError': true } }
    )
    return result.matchedCount === 1
  }

  async claim() {
    const claim = { lease: randomUUID(), due: fromNow(LEASE_MS) }
    // Read the original due time atomically for the queue-delay metric.
    const job = await this.projects.findOneAndUpdate(
      {
        server: { $in: this.config.connectionServers },
        enabled: true,
        due: { $lte: new Date() },
        $or: [{ retryAt: { $exists: false } }, { retryAt: { $lte: new Date() } }],
      },
      // An expired claim can be recovered even if its owner died during a toggle.
      {
        $set: claim,
        $unset: { stopRequested: '', folderResolution: '' },
      },
      {
        sort: { due: 1 },
        projection: { entries: 0 },
        returnDocument: 'before',
        includeResultMetadata: false,
      }
    )
    if (!job) return job
    const scheduledAt = job.due
    delete job.stopRequested
    return { ...job, ...claim, scheduledAt }
  }

  releaseUnlinked(job, interrupted = false) {
    return this.projects.deleteOne({
      _id: job._id,
      unlinkAfter: { $exists: true },
      // An aborted HTTP request may still commit on its server. Leave the
      // existing folder reservation to expire if the outcome is unknown.
      ...(interrupted && { pending: { $exists: false }, folderOperation: { $exists: false } }),
      $or: [{ lease: job.lease }, { lease: { $exists: false } }],
    })
  }

  leaseFor(job) {
    const filter = () => ({
      _id: job._id,
      lease: job.lease,
      due: { $gt: new Date() },
    })
    const update = async (
      changes,
      requiresEnabled = false,
      conditions = {},
      options
    ) => {
      const query = { ...filter(), ...conditions }
      if (requiresEnabled)
        Object.assign(query, { enabled: true, stopRequested: { $ne: true } })
      const result = await this.projects.updateOne(query, changes, options)
      if (!result.matchedCount)
        throw new SyncError(requiresEnabled ? 'stopped' : 'lease')
    }
    const newClose = {
      $ne: [
        { $ifNull: ['$closeEvent', null] },
        { $literal: job.closeEvent ?? null },
      ],
    }
    const newOpen = {
      $ne: [{ $ifNull: ['$openEvent', null] }, job.openEvent ?? null],
    }
    // Preserve session events received while this worker held the lease.
    const nextDue = (otherwise) => ({
      $cond: [
        '$enabled',
        {
          $cond: [
            { $or: ['$stopRequested', newClose, newOpen] },
            '$$NOW',
            otherwise,
          ],
        },
        '$$REMOVE',
      ],
    })
    return {
      // Detect an unresponsive MongoDB before the next 45-second heartbeat.
      renew: () => update(
        { $set: { due: fromNow(LEASE_MS) } }, true, {}, { timeoutMS: 15_000 }
      ),
      entries: async () => {
        const data = await this.projects.findOne(filter(), {
          projection: { entries: 1 },
        })
        if (!data) throw new SyncError('lease')
        return data.entries || {}
      },
      park: (closed) => {
        return update([
          {
            $set: {
              // A forgotten mapping is retired by releaseUnlinked or its TTL.
              lease: { $cond: [{ $eq: [{ $type: '$unlinkAfter' }, 'date'] }, '$lease', '$$REMOVE'] },
              stopRequested: '$$REMOVE',
              due: nextDue(closed ? '$$REMOVE' : '$$NOW'),
            },
          },
        ])
      },
      withFolderReservations: async (operation) => {
        const reservations = new FolderReservations(this.folderLocker, job)
        try {
          return await operation(reservations)
        } finally {
          await reservations.release()
        }
      },
      // Check all mappings on this server, including disabled or detached ones.
      isLinkedFolder: (folderId) => this.isLinkedFolder(job, folderId),
      linkedFolderIds: (folderIds) => this.linkedFolderIds(job, folderIds),
      folderOperations: {
        begin: (operation) => update(
          { $set: { folderOperation: operation },
            $unset: { cleanVersion: '', cleanEtag: '', cleanMode: '' } },
          true,
          { folderOperation: { $exists: false }, pending: { $exists: false } }
        ),
        clear: () => update({ $unset: { folderOperation: '' } }),
      },
      folder: (folder, folderId, projectTitle) =>
        update({
          $set: { folder, folderId, projectTitle },
          $unset: { folderOperation: '' },
        }),
      adoptFolder: async (folder, folderId, projectTitle, entries) => {
        try {
          await update(
            {
              $set: { folder, folderId, projectTitle, entries },
              $unset: {
                uncertainExports: '', uncertainImports: '',
                cleanVersion: '', cleanEtag: '', cleanMode: '',
                conflicts: '', conflictPaths: '', oversizedPaths: '', lockedPaths: '',
                resolutions: '', folderResolution: '', folderOperation: '', folderConflictId: '',
                folderConflictReason: '',
              },
            },
            true,
            { pending: { $exists: false } }
          )
        } catch (err) {
          if (err.code === 11000) throw new SyncError('changed', folder)
          throw err
        }
      },
      beginExport: (path) => this.beginTransfer(job, path),
      rejectExport: (path, previouslyUncertain) =>
        update(
          {
            $unset: { pending: '' },
            ...(!previouslyUncertain && { $pull: { uncertainExports: path } }),
          },
          false,
          { pending: path }
        ),
      checkpoint: (path, entry, clearPending) => {
        const field =
          'entries.' + createHash('sha256').update(path).digest('hex')
        const changes = entry
          ? { $set: { [field]: entry } }
          : { $unset: { [field]: '' } }
        // Resolve uncertainty in the same write as the file checkpoint.
        changes.$pull = { uncertainExports: path, uncertainImports: path }
        if (clearPending) changes.$unset = { ...changes.$unset, pending: '' }
        return update(changes, false, {
          pending: clearPending ? path : { $exists: false },
        })
      },
      finish: async (
        {
          state,
          paths = [],
          conflicts,
          oversizedPaths,
          lockedPaths,
          folderConflictId,
          folderConflictReason,
          cleanVersion,
          cleanEtag,
          cleanMode,
          retryAt,
        },
        parkAfterSync = false
      ) => {
        await update([
          {
            $set: {
              state: state === 'folder-exists'
                ? { $cond: ['$enabled', state, 'disabled'] }
                : state,
              ...(state === 'folder-exists' && { enabled: false }),
              lastResultState: { $literal: state },
              warningState:
                state === 'ok' || state === 'conflict' || state === 'folder-exists'
                  ? '$$REMOVE'
                  : warningStates.includes(state)
                    ? state
                    : previousWarning,
              paths: { $literal: paths },
              folderConflictId:
                ['folder-exists', 'folder-rename-conflict'].includes(state) && folderConflictId
                  ? { $cond: ['$enabled', { $literal: folderConflictId }, '$$REMOVE'] }
                  : '$$REMOVE',
              folderConflictReason:
                ['folder-exists', 'folder-rename-conflict'].includes(state) && folderConflictReason
                  ? { $cond: ['$enabled', { $literal: folderConflictReason }, '$$REMOVE'] }
                  : '$$REMOVE',
              conflicts:
                state === 'conflict'
                  ? { $literal: conflicts || [] }
                  : state === 'ok' || conflicts !== undefined
                    ? '$$REMOVE'
                    : '$conflicts',
              conflictPaths:
                state === 'conflict'
                  ? { $literal: paths }
                  : state === 'ok' || conflicts !== undefined
                    ? '$$REMOVE'
                    : previousConflictPaths,
              oversizedPaths:
                state === 'conflict'
                  ? oversizedPaths
                    ? { $literal: oversizedPaths }
                    : '$$REMOVE'
                  : state === 'ok' || conflicts !== undefined
                    ? '$$REMOVE'
                    : '$oversizedPaths',
              lockedPaths: lockedPaths
                ? { $literal: lockedPaths }
                : state === 'ok' || state === 'conflict' || conflicts !== undefined
                  ? '$$REMOVE'
                  : '$lockedPaths',
              resolutions: '$$REMOVE',
              retryAt: retryAt ?? '$$REMOVE',
              finalSync:
                state === 'review'
                  ? '$$REMOVE'
                  : retryAt
                    ? '$finalSync'
                    : { $cond: [newClose, '$finalSync', '$$REMOVE'] },
              lease: '$$REMOVE',
              stopRequested: '$$REMOVE',
              due:
                ['review', 'folder-exists', 'folder-rename-conflict'].includes(state)
                  ? '$$REMOVE'
                  : retryAt
                    ? { $cond: ['$enabled', retryAt, '$$REMOVE'] }
                    : nextDue(
                        parkAfterSync ? '$$REMOVE' : fromNow(this.interval)
                      ),
              cleanVersion: cleanVersion ?? '$$REMOVE',
              cleanEtag: cleanEtag ?? '$$REMOVE',
              cleanMode: cleanMode ?? '$$REMOVE',
              ...(state === 'ok' && { lastSynced: '$$NOW' }),
            },
          },
        ])
      },
    }
  }
}
