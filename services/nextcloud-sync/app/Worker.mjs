import { setTimeout as delay } from 'node:timers/promises'
import { countConnectedClients } from './overleaf/Presence.mjs'
import { OverleafProject } from './overleaf/OverleafProject.mjs'
import { DavError, rateLimitDelay } from '@overleaf/nextcloud-sync/http'
import { NextcloudClient } from './providers/nextcloud/NextcloudClient.mjs'
import { decryptCredentials } from './providers/nextcloud/Credentials.mjs'
import { store } from './Store.mjs'
import { synchronize } from './Synchronize.mjs'
import { createWorkerGuard } from './WorkerGuard.mjs'
import { notifyStatusChanged } from './StatusEvents.mjs'
import { assertWorkerAccount, isAllowedAccount, SyncError } from '@overleaf/nextcloud-sync/protocol'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import Metrics from '@overleaf/metrics'

const config = Settings.nextcloudSync
const latencyBuckets = [
  25, 100, 500, 1000, 5000, 15_000, 60_000, 300_000, 900_000,
]
const jobStates = new Set([
  'ok',
  'conflict',
  'review',
  'folder-missing',
  'folder-exists',
  'folder-rename-conflict',
  'folder-name',
  'changed',
  'too-large',
  'too-many',
  'quota',
  'locked',
  'rate-limited',
  'listing',
  'listing-too-large',
  'folder',
  'invalid-path',
  'inactive',
  'auth',
  'closed',
  'stopped',
  'lease-lost',
  'stale-account',
  'error',
  'worker-error',
])

async function processJob(job, shutdown) {
  const lease = store.leaseFor(job)
  const cancel = new AbortController()
  const signal = AbortSignal.any([shutdown, cancel.signal])
  let credentialId
  let finished = false
  let parkAfterSync = Boolean(job.finalSync)
  // Both the heartbeat and foreground checks stop this job on renewal failure.
  const renew = () => lease.renew().catch(() => cancel.abort())
  const heartbeat = setInterval(renew, 45_000)
  heartbeat.unref()
  try {
    async function checkSession() {
      signal.throwIfAborted()
      await renew()
      signal.throwIfAborted()
      const count = await countConnectedClients(job.projectId, signal)
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error('Invalid project presence')
      if (job.finalSync) parkAfterSync = count === 0
      else if (!count) throw new SyncError('closed')
    }
    await checkSession()
    const account = await store.account(job.userId, true)
    if (
      !account ||
      account.linkId !== job.linkId ||
      account.server !== job.server
    ) {
      await store.projects.deleteOne({ _id: job._id, lease: job.lease })
      return 'stale-account'
    }
    if (!isAllowedAccount(config, account)) throw new SyncError('stopped')
    credentialId = account.credentialId
    if (job.pending) throw new SyncError('review', job.pending)
    assertWorkerAccount(account, job, credentialId)
    const project = new OverleafProject(job, credentialId, signal)
    const member = await project.member()
    project.name = member.name
    project.maxBytes = member.maxBytes
    project.maxTextBytes = member.maxTextBytes
    const guard = createWorkerGuard(async () => {
      const [current] = await Promise.all([project.member(), checkSession()])
      if (current.mode !== member.mode) throw new SyncError('inactive')
      if (current.name !== member.name) throw new SyncError('changed')
      // Check the current credential after the other guard operations have finished.
      const currentAccount = await store.account(job.userId)
      assertWorkerAccount(currentAccount, job, credentialId)
      if (!isAllowedAccount(config, currentAccount)) throw new SyncError('stopped')
    }, () => signal.throwIfAborted())
    const credentials = await decryptCredentials(account.encrypted)
    const result = await synchronize({
      dav: new NextcloudClient(
        account.server,
        account.uid,
        credentials,
        member.maxBytes,
        signal
      ),
      job,
      mode: member.mode,
      project,
      store: lease,
      guard,
      maxEntries: member.maxEntries,
    })
    await lease.finish(result, parkAfterSync)
    finished = true
    return result.state
  } catch (err) {
    if (err.code === 'lease') return 'lease-lost'
    if (signal.aborted || err.code === 'closed' || err.code === 'stopped') {
      const closed = !signal.aborted && err.code === 'closed'
      // Parking keeps pending transfers and folder operations for the next owner.
      try {
        await lease.park(closed)
      } catch (error) {
        if (error.code === 'lease') return 'lease-lost'
        throw error
      }
      return closed ? 'closed' : 'stopped'
    }
    const current = await store.projects.findOne(
      { _id: job._id, lease: job.lease },
      { projection: { pending: 1 } }
    )
    if (!current) return 'lease-lost'
    let state = err instanceof SyncError ? err.code : 'error'
    let retryAt
    if (err instanceof DavError) {
      if (err.status === 401) {
        // A previously started job must not mark freshly reconnected credentials invalid.
        const invalidated = await store.markAuthError(
          job.userId,
          job.linkId,
          credentialId
        )
        state = invalidated ? 'auth' : 'changed'
      } else if ([404, 409, 412].includes(err.status)) state = 'changed'
      else if (err.status === 423) state = 'locked'
      else if (err.status === 507) state = 'quota'
      else if (err.status === 429) {
        state = 'rate-limited'
        retryAt = new Date(Date.now() + Math.max(store.interval, rateLimitDelay(err.retryAfter)))
      }
    }
    if (current.pending) state = 'review'
    const path = current.pending || err.path
    if (state === 'error' || state === 'listing') {
      // HTTP and fetch exceptions can contain credentials, headers or request bodies.
      logger.warn(
        { projectId: job.projectId, type: err.name, httpStatus: err.status },
        'Nextcloud synchronization failed'
      )
    }
    await lease.finish(
      {
        state,
        paths: path ? [path] : [],
        folderConflictId: err.folderConflictId,
        folderConflictReason: err.folderConflictReason,
        retryAt,
      },
      parkAfterSync
    )
    finished = true
    return state
  } finally {
    clearInterval(heartbeat)
    const interrupted = signal.aborted
    cancel.abort()
    // An explicit project unlink may have arrived during the last transfer.
    // Never remove a reservation owned by a different worker.
    try {
      await store.releaseUnlinked(job, interrupted)
    } finally {
      if (finished) await notifyStatusChanged(job)
    }
  }
}

async function runWorker(signal) {
  while (!signal.aborted) {
    let job
    try {
      job = await store.claim()
      if (job) {
        const started = performance.now()
        const queueDelay = Math.max(0, Date.now() - job.scheduledAt)
        let state = 'worker-error'
        try {
          state = await processJob(job, signal)
        } finally {
          // Only fixed outcome labels; never include server URLs or project/user IDs.
          const labels = { state: jobStates.has(state) ? state : 'error' }
          Metrics.inc('nextcloud_sync_jobs', labels)
          Metrics.histogram(
            'nextcloud_sync_duration_ms',
            performance.now() - started,
            latencyBuckets,
            labels
          )
          Metrics.histogram(
            'nextcloud_sync_queue_delay_ms',
            queueDelay,
            latencyBuckets
          )
        }
      }
    } catch (err) {
      if (!job) Metrics.inc('nextcloud_sync_claim_errors')
      logger.warn(
        { type: err.name, code: err.code },
        'Nextcloud sync worker could not complete its pass'
      )
    }

    try {
      await delay(job ? 25 : 2000, undefined, { signal })
    } catch (err) {
      if (!signal.aborted) throw err
    }
  }
}

// Each loop independently claims a mapping from MongoDB. Leases prevent
// duplicate processing of the same mapping; jobs for separate projects may
// run in parallel, including projects belonging to the same user.
export async function run(signal) {
  const { workerConcurrency } = Settings.internal.nextcloudSync
  await Promise.all(
    Array.from({ length: workerConcurrency }, () => runWorker(signal))
  )
}
