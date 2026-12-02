import { ObjectId } from 'mongodb'
import { SyncError } from './Protocol.mjs'

const missing = (field) => ({ $eq: [{ $type: field }, 'missing'] })

const publicAccountFields = {
  suspended: 1,
  'nextcloud.server': 1,
  'nextcloud.loginServer': 1,
  'nextcloud.uid': 1,
  'nextcloud.linkId': 1,
  'nextcloud.credentialId': 1,
  'nextcloud.authError': 1,
}

// Old records kept conflict paths in paths. Recover them only when that field
// is known to describe conflicts; otherwise only the saved details are reliable.
export const previousConflictPaths = {
  $ifNull: [
    '$conflictPaths',
    {
      $cond: [
        { $eq: ['$state', 'conflict'] },
        { $ifNull: ['$paths', []] },
        {
          $cond: [
            { $isArray: '$conflicts' },
            { $map: { input: '$conflicts', as: 'file', in: '$$file.path' } },
            '$$REMOVE',
          ],
        },
      ],
    },
  ],
}

export class ProjectStore {
  constructor(users, projects, config) {
    this.users = users
    this.projects = projects
    this.config = config
    this.interval = config.interval
  }

  async account(userId, withSecret = false) {
    const projection = withSecret
      ? { nextcloud: 1, suspended: 1 }
      : publicAccountFields
    const user = await this.users.findOne(
      { _id: new ObjectId(userId) },
      { projection, readPreference: 'primary' }
    )
    return user?.nextcloud?.linkId
      ? {
          ...user.nextcloud,
          userId: String(user._id),
          suspended: Boolean(user.suspended),
        }
      : null
  }

  // Keep a reservation only while a worker may still be completing a transfer.
  // The TTL is a fallback for a worker that dies before releasing its reservation.
  // The extra time allows an outstanding five-minute web import request to finish.
  async forgetMappings(filter, session) {
    const now = new Date()
    const options = session ? { session } : {}
    await this.projects.updateMany(
      filter,
      [
        {
          $set: {
            enabled: false,
            stopRequested: true,
            unlinkAfter: {
              $cond: [
                { $not: [missing('$lease')] },
                {
                  $ifNull: [
                    '$unlinkAfter',
                    { $max: [now, { $add: ['$due', 300_000] }] },
                  ],
                },
                { $ifNull: ['$unlinkAfter', now] },
              ],
            },
          },
        },
      ],
      options
    )
    // Keep a previously stopped worker's reservation until it acknowledges
    // the stop, even if its original lease has expired.
    await this.projects.deleteMany(
      {
        ...filter,
        unlinkAfter: { $exists: true },
        $or: [
          { lease: { $exists: false } },
          { unlinkAfter: { $lte: now } },
        ],
      },
      options
    )
  }

  async beginTransfer(job, path) {
    const result = await this.projects.updateOne(
      {
        _id: job._id,
        lease: job.lease,
        due: { $gt: new Date() },
        enabled: true,
        stopRequested: { $ne: true },
        pending: { $exists: false },
      },
      {
        $set: { pending: path },
        $addToSet: { uncertainExports: path },
        $unset: { cleanVersion: '', cleanEtag: '', cleanMode: '' },
      }
    )
    if (!result.matchedCount) throw new SyncError('stopped')
  }
}
