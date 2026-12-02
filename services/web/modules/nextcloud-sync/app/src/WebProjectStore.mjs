import { createHash, randomUUID } from 'node:crypto'
import { ObjectId } from 'mongodb'
import {
  ProjectStore,
  previousConflictPaths,
} from '@overleaf/nextcloud-sync/store'
import { isAllowedAccount, isAllowedServer, SyncError } from '@overleaf/nextcloud-sync/protocol'

const fromNow = (ms) => new Date(Date.now() + ms)
const missing = (field) => ({ $eq: [{ $type: field }, 'missing'] })

// Active links are random UUIDs. This separate key is used only after unlink,
// and is derived again only after Nextcloud authenticates the same identity.
function detachedLinkId(userId, server, uid) {
  return createHash('sha256')
    .update(JSON.stringify([String(userId), server, uid]))
    .digest('hex')
}

export class WebProjectStore extends ProjectStore {
  constructor(users, projects, config, client) {
    super(users, projects, config)
    this.client = client
  }

  transaction(operation) {
    return this.client.withSession((session) =>
      session.withTransaction(operation)
    )
  }

  async link(
    userId, server, uid, encrypted, previousLinkId, loginServer = server
  ) {
    if (!isAllowedServer(this.config, server, loginServer))
      throw new SyncError('server-unavailable')
    const owner = new ObjectId(userId)
    const filter = { _id: owner, suspended: { $ne: true } }
    const account = {
      server,
      ...(loginServer !== server && { loginServer }),
      uid,
      encrypted,
      linkId: previousLinkId || randomUUID(),
      credentialId: randomUUID(),
    }
    if (previousLinkId) {
      Object.assign(filter, {
        'nextcloud.linkId': previousLinkId,
        'nextcloud.server': server,
        'nextcloud.uid': uid,
        'nextcloud.authError': true,
      })
    } else {
      filter['nextcloud.linkId'] = { $exists: false }
    }
    try {
      return await this.transaction(async (session) => {
        const previous = await this.users.findOneAndUpdate(
          filter,
          { $set: { nextcloud: account } },
          {
            projection: { nextcloud: 1 },
            returnDocument: 'before',
            includeResultMetadata: false,
            session,
          }
        )
        if (!previous)
          throw new SyncError(
            previousLinkId ? 'different-account' : 'already-linked'
          )
        if (previousLinkId) {
          await this.projects.updateMany(
            { linkId: previousLinkId, state: 'auth' },
            { $set: { state: 'queued' } },
            { session }
          )
        } else {
          await this.projects.updateMany(
            {
              userId: owner.toHexString(),
              server,
              linkId: detachedLinkId(owner, server, uid),
              unlinkAfter: { $exists: false },
            },
            [
              {
                $set: {
                  linkId: account.linkId,
                  enabled: { $eq: ['$resumeEnabled', true] },
                  // The detached record no longer has a valid confirmation.
                  // Reassess it on the next pass, including projects already open.
                  state: {
                    $cond: [
                      { $eq: ['$state', 'folder-rename-conflict'] },
                      'queued',
                      '$state',
                    ],
                  },
                  due: {
                    $cond: [
                      { $and: [
                        { $eq: ['$state', 'folder-rename-conflict'] },
                        { $eq: ['$resumeEnabled', true] },
                      ] },
                      '$$NOW',
                      '$due',
                    ],
                  },
                },
              },
              { $unset: 'resumeEnabled' },
            ],
            { session }
          )
        }
        // Return only the credentials actually replaced in this transaction.
        // The caller must not revoke them until the transaction has committed.
        return previousLinkId ? previous.nextcloud.encrypted : undefined
      })
    } catch (err) {
      if (err.code === 11000) throw new SyncError('already-linked')
      throw err
    }
  }

  unlink(userId, { forgetProjects = false } = {}) {
    const owner = new ObjectId(userId)
    return this.transaction(async (session) => {
      const user = await this.users.findOneAndUpdate(
        { _id: owner, 'nextcloud.linkId': { $exists: true } },
        { $unset: { nextcloud: '' } },
        {
          projection: { nextcloud: 1 },
          returnDocument: 'before',
          includeResultMetadata: false,
          session,
        }
      )
      const account = user?.nextcloud
      if (forgetProjects) {
        await this.forgetMappings({ userId: owner.toHexString() }, session)
      } else if (account) {
        const { linkId, server, uid } = account
        await this.projects.updateMany(
          {
            linkId,
            server,
            userId: owner.toHexString(),
            unlinkAfter: { $exists: false },
          },
          [
            {
              $set: {
                linkId: detachedLinkId(owner, server, uid),
                resumeEnabled: { $eq: ['$enabled', true] },
                enabled: false,
                state: {
                  $switch: {
                    branches: [
                      { case: { $not: [missing('$pending')] }, then: 'review' },
                      { case: { $eq: ['$state', 'auth'] }, then: 'queued' },
                    ],
                    default: '$state',
                  },
                },
                conflictPaths: previousConflictPaths,
                paths: { $cond: [missing('$pending'), '$paths', ['$pending']] },
              },
            },
            // Invalidate the lease and any choices made before disconnect. Keep
            // pending operations, revisions, conflicts and the original folder ID.
            {
              $unset: [
                'due',
                'lease',
                'stopRequested',
                'resolutions',
                'folderResolution',
                'folderConflictId',
                'folderConflictReason',
                'openEvent',
                'closeEvent',
                'finalSync',
                'cleanEtag',
                'cleanVersion',
                'cleanMode',
              ],
            },
          ],
          { session }
        )
      }
      return account
    })
  }

  status(account, projectId) {
    return this.projects.findOne(
      { linkId: account.linkId, projectId },
      { projection: { entries: 0 } }
    )
  }

  async hasDetachedEnabledProject(userId, projectId) {
    return Boolean(
      await this.projects.findOne(
        {
          userId: String(userId),
          projectId,
          enabled: false,
          resumeEnabled: true,
        },
        { projection: { _id: 1 } }
      )
    )
  }

  async setEnabled(account, projectId, enabled) {
    if (enabled && !isAllowedAccount(this.config, account))
      throw new SyncError('server-unavailable')
    return this.transaction(async (session) => {
      // Serialize even a first-time opt-in (which inserts a new project row)
      // with unlink. A stale editor request cannot recreate an expired link.
      const current = await this.users.updateOne(
        {
          _id: new ObjectId(account.userId),
          'nextcloud.linkId': account.linkId,
          'nextcloud.server': account.server,
          ...(enabled && {
            suspended: { $ne: true },
            'nextcloud.authError': { $ne: true },
          }),
        },
        { $inc: { 'nextcloud.projectSettingsVersion': 1 } },
        { session }
      )
      if (!current.matchedCount) throw new SyncError('changed')
      const key = { linkId: account.linkId, projectId }
      if (!enabled) {
        await this.forgetMappings(key, session)
        return
      }
      // A worker which was stopped by an explicit unlink must not be resumed.
      // Its finalizer (or TTL fallback) will remove the old mapping.
      const stopping = await this.projects.findOne(
        { ...key, unlinkAfter: { $exists: true } },
        { projection: { _id: 1 }, session }
      )
      if (stopping) throw new SyncError('changed')
      const preserveDue = {
        $or: [
          { $eq: ['$enabled', true] },
          { $not: [missing('$lease')] },
          { $eq: ['$state', 'review'] },
        ],
      }
      const changes = [
        {
          $set: {
            enabled: true,
            userId: { $literal: account.userId },
            server: { $literal: account.server },
            state: {
              $cond: [
                { $in: ['$state', ['disabled', 'folder-exists']] },
                'queued',
                { $ifNull: ['$state', 'queued'] },
              ],
            },
            folderConflictId: {
              $cond: [{ $eq: ['$state', 'folder-exists'] }, '$$REMOVE', '$folderConflictId'],
            },
            folderConflictReason: {
              $cond: [{ $eq: ['$state', 'folder-exists'] }, '$$REMOVE', '$folderConflictReason'],
            },
            due: { $cond: [preserveDue, '$due', '$$NOW'] },
          },
        },
      ]
      await this.projects.updateOne(key, changes, { upsert: true, session })
    })
  }

  opened(projectId, joined = false) {
    // A join can bring forward a scheduled check, but must never replace a live lease.
    return this.projects.updateMany(
      {
        projectId,
        server: { $in: this.config.connectionServers },
        enabled: true,
        state: { $nin: ['review', 'folder-rename-conflict'] },
        ...(!joined && { due: { $exists: false } }),
      },
      [
        {
          $set: {
            openEvent: randomUUID(),
            due: { $cond: [missing('$lease'), '$$NOW', '$due'] },
          },
        },
      ]
    )
  }

  closed(projectId, clientId) {
    return this.projects.updateMany(
      {
        projectId,
        server: { $in: this.config.connectionServers },
        enabled: true,
        state: { $nin: ['review', 'folder-rename-conflict'] },
        closeEvent: { $ne: clientId },
      },
      [
        {
          $set: {
            closeEvent: { $literal: clientId },
            finalSync: true,
            due: { $cond: [missing('$lease'), '$$NOW', '$due'] },
          },
        },
      ]
    )
  }

  changed(projectId) {
    return this.projects.updateMany(
      {
        projectId,
        server: { $in: this.config.connectionServers },
        enabled: true,
        due: { $exists: true },
        state: { $in: ['ok', 'queued', 'conflict', 'too-large'] },
        lease: { $exists: false },
      },
      { $min: { due: fromNow(2000) } }
    )
  }

  async resolve(account, projectId, choices) {
    if (!isAllowedAccount(this.config, account))
      throw new SyncError('server-unavailable')
    const ids = choices.map(({ id }) => id)
    if (!ids.length || new Set(ids).size !== ids.length)
      throw new SyncError('changed')
    const imports = choices
      .filter(({ source }) => source === 'nextcloud')
      .map(({ id }) => id)
    const result = await this.projects.updateOne(
      {
        linkId: account.linkId,
        projectId,
        enabled: true,
        state: 'conflict',
        lease: { $exists: false },
        'conflicts.id': { $all: ids },
        conflicts: {
          $not: { $elemMatch: { id: { $in: imports }, canImport: false } },
        },
      },
      [
        {
          $set: {
            resolutions: { $literal: choices },
            due: '$$NOW',
            state: 'queued',
            conflictPaths: previousConflictPaths,
          },
        },
      ]
    )
    if (!result.matchedCount) throw new SyncError('changed')
  }

  beginImport(job, path) {
    return this.beginTransfer(job, path)
  }
}
