import { createHash } from 'node:crypto'
import logger from '@overleaf/logger'
import RedisLocker from '@overleaf/redis-wrapper/RedisLocker.js'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'

// Longer than the project lease and the bounded DAV requests between guards.
const LOCK_TTL_SECONDS = 300
const RENEW_INTERVAL_MS = 30_000
const BATCH_SIZE = 32
const RELEASE_TIMEOUT_MS = 5_000

export function createFolderLocker(rclient) {
  return new RedisLocker({
    rclient,
    getKey: id => `lock:nextcloud-sync:folder:${id}`,
    wrapTimeoutError: err => err,
    metricsPrefix: 'nextcloud-folder-lock',
    lockTTLSeconds: LOCK_TTL_SECONDS,
  })
}

export class FolderReservations {
  constructor(locker, job) {
    this.locker = locker?.promises
    this.server = job.server
    this.locks = new Map()
    this.lastRenewal = performance.now()
  }

  async reserve(...parts) {
    if (!this.locker) throw new Error('Nextcloud folder locker is not configured')
    const key = createHash('sha256')
      .update(JSON.stringify([this.server, ...parts]))
      .digest('hex')
    if (this.locks.has(key)) return this.renew()
    const token = await this.locker.tryLock(key)
    if (!token) throw new SyncError('changed')
    this.locks.set(key, token)
  }

  async renew(force = true) {
    if (!this.locks.size) return
    const started = performance.now()
    // Only read-only tree traversal may defer the full ownership check.
    if (!force && started - this.lastRenewal < RENEW_INTERVAL_MS) return
    const locks = [...this.locks]
    for (let i = 0; i < locks.length; i += BATCH_SIZE) {
      const results = await Promise.allSettled(
        locks.slice(i, i + BATCH_SIZE).map(([key, token]) =>
          this.locker.extendLock(key, token)
        )
      )
      if (
        results.some(result => result.status === 'rejected') ||
        performance.now() - started >= RENEW_INTERVAL_MS
      )
        throw new SyncError('changed')
    }
    this.lastRenewal = started
  }

  async release() {
    const locks = [...this.locks]
    this.locks.clear()
    if (!locks.length) return
    let failed = 0
    let timer
    const deadline = performance.now() + RELEASE_TIMEOUT_MS
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve(null), RELEASE_TIMEOUT_MS)
    })
    try {
      for (let i = 0; i < locks.length; i += BATCH_SIZE) {
        if (performance.now() >= deadline) {
          failed += locks.length - i
          break
        }
        const batch = Promise.allSettled(
          locks.slice(i, i + BATCH_SIZE).map(([key, token]) =>
            this.locker.releaseLock(key, token)
          )
        )
        const results = await Promise.race([batch, timeout])
        if (!results) {
          failed += locks.length - i
          break
        }
        failed += results.filter(result => result.status === 'rejected').length
      }
    } finally {
      clearTimeout(timer)
    }
    // Never mask a sync error or retry an unlock without its original token.
    // Locks which could not be released expire automatically.
    if (failed)
      logger.warn({ count: failed }, 'Nextcloud folder lock release failed')
  }
}
