import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { PreviewProtocolReader } from './LivePreviewProtocol.mjs'
import {
  LivePreviewSession,
  PreviewError,
  engineResources,
  envSetting,
  resourceHostConfig,
} from './LivePreviewSession.mjs'

export { PreviewError }

/**
 * Version of the manager API that web calls through the internal clsi API (VIEWER.md, "Web to clsi API").
 * Version 2 requires `admitFiles` (returns {reservation, admittedSequence, incarnation}), `checkSession`
 * (optionally with a reservation) and reserved `putFiles`. Every reply carries the session incarnation.
 * `admitFiles` must return a non-empty reservation, a non-negative safe-integer admittedSequence and a
 * non-empty incarnation, or the HTTP layer fails closed. `checkSession` also returns the current `root`, and
 * `refreshAux` payloads carry `expect: {incarnation, root}`.
 * Version 3 adds `cancelRequest(ids, {requestId})` (page walk cancellation). Web rejects a clsi that
 * reports an older version with 503 `clsi-incompatible`.
 */
export const contractVersion = 3

/** Most SSE subscriptions one session accepts (defense in depth; the HTTP layer caps them per user and project). */
export const MAX_SUBSCRIBERS_PER_SESSION = 8

class PreviewRetryError extends Error {}

const MAX_TRACKED_BUCKETS = 10_000
const PRUNE_ABOVE_BUCKETS = 1024

/**
 * Token buckets per key for engine starts: `perMinute` tokens, refilled evenly, burst of `perMinute`.
 * 0 disables the limit. Buckets that have refilled completely carry no information and are dropped, so
 * the map stays small.
 */
export class StartLimiter {
  constructor(perMinute, now) {
    this.capacity = perMinute
    this.perMs = perMinute / 60_000
    this.now = now
    this.buckets = new Map()
  }

  level(key, at) {
    const bucket = this.buckets.get(key)
    if (!bucket) return this.capacity
    return Math.min(
      this.capacity,
      bucket.tokens + Math.max(0, at - bucket.at) * this.perMs
    )
  }

  /** Milliseconds until `key` may start an engine (0 = now). */
  waitMs(key) {
    if (!(this.capacity > 0)) return 0
    const level = this.level(key, this.now())
    return level >= 1 ? 0 : Math.ceil((1 - level) / this.perMs)
  }

  take(key) {
    if (!(this.capacity > 0)) return
    const at = this.now()
    const tokens = this.level(key, at) - 1
    this.buckets.delete(key) // re-insert last: Map order is then least recently used first
    this.buckets.set(key, { tokens, at })
    if (this.buckets.size > PRUNE_ABOVE_BUCKETS) this.prune()
  }

  prune() {
    const at = this.now()
    for (const key of this.buckets.keys())
      if (this.level(key, at) >= this.capacity) this.buckets.delete(key)
    // Only reachable with that many users starting engines at once: forget the least recently used.
    while (this.buckets.size > MAX_TRACKED_BUCKETS)
      this.buckets.delete(this.buckets.keys().next().value)
  }
}

export function createLivePreviewManager({
  dockerClient,
  image = () => process.env.OVERLEAF_TEXPRESSO_IMAGE,
  maxSessions = Number(process.env.OVERLEAF_TEXPRESSO_MAX_SESSIONS || 8),
  idleMs = Number(process.env.OVERLEAF_TEXPRESSO_IDLE_MS || 5 * 60 * 1000),
  timeoutMs = Number(process.env.OVERLEAF_TEXPRESSO_TIMEOUT_MS || 30_000),
  evictGraceMs = Number(
    process.env.OVERLEAF_TEXPRESSO_EVICT_GRACE_MS || 30_000
  ),
  stdinTimeoutMs,
  env = process.env,
  log = console.warn,
  // engine sessions one user may hold at once (legacy and streaming together), 0 = no per-user cap
  maxSessionsPerUser = envSetting(
    env,
    'OVERLEAF_TEXPRESSO_MAX_SESSIONS_PER_USER',
    2,
    { log }
  ),
  // engine starts per user and per minute (also the burst size), 0 = unlimited
  startsPerMinute = envSetting(env, 'OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE', 6, {
    log,
  }),
  // the same for all users together
  globalStartsPerMinute = envSetting(
    env,
    'OVERLEAF_TEXPRESSO_GLOBAL_STARTS_PER_MINUTE',
    60,
    { log }
  ),
  // clock of the start limiters (tests)
  now = Date.now,
} = {}) {
  const sessions = new Map()
  // streaming sessions (LivePreviewSession), key -> session
  const streams = new Map()
  // key -> promise of the session being created
  const creating = new Map()
  // sessions that are no longer reachable by key but still own a container (busy)
  const retiring = new Set()
  // key -> user of the legacy creation in flight
  const creatingUsers = new Map()

  const userStarts = new StartLimiter(startsPerMinute, now)
  const globalStarts = new StartLimiter(globalStartsPerMinute, now)
  const GLOBAL_KEY = 'global'

  const projectKeyOf = (userId, projectId) => `${userId}:${projectId}`

  // Set synchronously by close(). From then on no work is admitted (503 `shutting-down`), and creations that
  // are still in flight dispose their result instead of publishing it.
  let closing = false
  const shuttingDown = () =>
    new PreviewError(503, 'shutting-down', 'Live preview is shutting down')
  const assertOpen = () => {
    if (closing) throw shuttingDown()
  }

  const removeSession = async (key, session) => {
    if (sessions.get(key) === session) sessions.delete(key)
    retiring.delete(session)
    await session.container.remove({ force: true }).catch(() => {})
  }

  // Dispose of a session: now if idle, after its current request otherwise.
  const disposeSession = async (key, session) => {
    if (sessions.get(key) === session) sessions.delete(key)
    if (session.busy) {
      session.disposeAfter = true
      retiring.add(session)
      return
    }
    await removeSession(key, session)
  }

  // Idle sessions become evictable after the grace period, so that is when a retry can succeed.
  const capacityRetryAfter = () => Math.max(5, Math.ceil(evictGraceMs / 1000))

  const capacityError = () =>
    Object.assign(new Error('Live preview capacity reached'), {
      status: 429,
      code: 'capacity',
      retryAfter: capacityRetryAfter(),
      extra: { retryAfter: capacityRetryAfter() },
    })

  const userCapacityError = () =>
    new PreviewError(
      429,
      'user-capacity',
      'Too many live previews are open. Close the preview of another project and try again.',
      { retryAfter: capacityRetryAfter() }
    )

  const startRateError = waitMs => {
    const retryAfter = Math.max(1, Math.ceil(waitMs / 1000))
    return new PreviewError(
      429,
      'start-rate-limited',
      'Live preview engines are being started too quickly. Try again in a moment.',
      { retryAfter }
    )
  }

  const startWaitMs = userId =>
    Math.max(userStarts.waitMs(userId), globalStarts.waitMs(GLOBAL_KEY))

  // Charges one engine start to the user and to the global bucket, or charges neither and returns the wait.
  const takeStart = userId => {
    const wait = startWaitMs(userId)
    if (wait > 0) return wait
    userStarts.take(userId)
    globalStarts.take(GLOBAL_KEY)
    return 0
  }

  // Sessions of a user that hold or are about to hold an engine (busy and closing ones included).
  const userCount = userId => {
    let count = 0
    for (const s of sessions.values()) if (s.userId === userId) count++
    for (const s of retiring) if (s.userId === userId) count++
    for (const s of streams.values()) if (s.userId === userId) count++
    for (const [key, owner] of creatingUsers)
      if (owner === userId && !sessions.has(key)) count++
    return count
  }

  // Idle sessions that may be evicted, best candidate first: abandoned (no subscriber) before watched, then
  // least recently active.
  const evictionCandidates = () => {
    const at = Date.now()
    const list = []
    for (const [key, s] of sessions) {
      if (!s.busy && at - s.lastUsed >= evictGraceMs)
        list.push({
          ref: s,
          userId: s.userId,
          watched: 0,
          active: s.lastUsed,
          evict: () => removeSession(key, s),
        })
    }
    for (const s of streams.values()) {
      if (!s.busy && !s.closed && at - activityOf(s) >= evictGraceMs)
        list.push({
          ref: s,
          userId: s.userId,
          watched: Number((s.subscribers ?? 0) > 0),
          active: activityOf(s),
          evict: () => disposeStream(s, 'evicted'),
        })
    }
    return list.sort((a, b) => a.watched - b.watched || a.active - b.active)
  }

  /**
   * Evicts idle sessions until the user is under their cap and the global cap has a free slot. A user at their
   * cap only ever gives up their own sessions, and when the global cap is hit their own idle sessions go before
   * anyone else's. Callers re-check the counts without awaiting before they register a session.
   */
  async function makeRoom(userId) {
    const tried = new Set()
    const evictOne = async accept => {
      const candidate = evictionCandidates().find(
        c => !tried.has(c.ref) && accept(c)
      )
      if (!candidate) return false
      tried.add(candidate.ref)
      await candidate.evict()
      return true
    }
    if (maxSessionsPerUser > 0) {
      while (userCount(userId) >= maxSessionsPerUser)
        if (!(await evictOne(c => c.userId === userId))) break
    }
    while (total() >= maxSessions) {
      if (
        !(await evictOne(c => c.userId === userId)) &&
        !(await evictOne(() => true))
      )
        break
    }
  }

  // Throws when the session cannot be admitted; no await, so a following registration cannot overshoot.
  function assertRoomAndTakeStart(userId) {
    assertOpen()
    if (maxSessionsPerUser > 0 && userCount(userId) >= maxSessionsPerUser)
      throw userCapacityError()
    if (total() >= maxSessions) throw capacityError()
    const wait = takeStart(userId)
    if (wait > 0) throw startRateError(wait)
  }

  const total = () =>
    sessions.size + creating.size + retiring.size + streams.size

  const cleanupIdle = () => {
    const now = Date.now()
    userStarts.prune()
    globalStarts.prune()
    for (const [key, session] of sessions) {
      if (now - session.lastUsed > idleMs && !session.busy)
        void removeSession(key, session)
    }
    for (const [, stream] of streams) {
      // Only real commands count as activity (see markActive). An open event
      // stream (it carries heartbeats) does not: a background tab must not keep
      // an engine alive forever. Subscribers get `closed {reason:'idle'}` and
      // re-open on demand.
      if (now - activityOf(stream) > idleMs && !stream.busy && !stream.closed)
        void disposeStream(stream, 'idle')
    }
  }
  const cleanupTimer = setInterval(
    cleanupIdle,
    Math.max(1000, Math.min(idleMs, 60_000))
  )
  cleanupTimer.unref()

  async function createSession(imageName) {
    const client = dockerClient || new (await import('dockerode')).default()
    const container = await client.createContainer({
      Image: imageName,
      Entrypoint: ['/usr/local/bin/texpresso'],
      Cmd: ['-headless', '-json', '-stream', '-texlive', 'main.tex'],
      Tty: false,
      OpenStdin: true,
      StdinOnce: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      WorkingDir: '/tmp',
      User: '10001:10001',
      StopTimeout: 2,
      HostConfig: {
        NetworkMode: 'none',
        ...resourceHostConfig(engineResources()),
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=256m,mode=1777' },
        AutoRemove: true,
      },
    })
    let stream
    try {
      stream = await container.attach({
        hijack: true,
        stream: true,
        stdin: true,
        stdout: true,
        stderr: true,
      })
      await container.start()
    } catch (error) {
      await container.remove({ force: true }).catch(() => {})
      throw error
    }

    const session = {
      container,
      stream,
      lastUsed: Date.now(),
      busy: false,
      disposeAfter: false,
      projectKey: null,
      sequence: 0,
      pending: null,
      waitingState: null,
      waitingComplete: null,
      state: null,
    }
    const fail = error => {
      session.waitingState?.reject(error)
      session.waitingComplete?.reject(error)
      session.pending?.reject(error)
    }
    const reader = new PreviewProtocolReader(event => {
      const message = event.message
      if (event.type === 'notification' && message?.[0] === 'preview-state') {
        const state = {
          revision: message[1],
          sequence: message[2],
          pageCount: message[3],
          complete: message[4],
        }
        if (
          !Number.isSafeInteger(state.revision) ||
          state.revision < 0 ||
          !Number.isSafeInteger(state.sequence) ||
          state.sequence < 0 ||
          !Number.isSafeInteger(state.pageCount) ||
          state.pageCount < 0 ||
          state.pageCount > 100_001 ||
          typeof state.complete !== 'boolean'
        ) {
          fail(new Error('Invalid texpresso preview state'))
          return
        }
        session.state = state
        if (session.waitingState?.sequence === state.sequence)
          session.waitingState.resolve(state)
        if (
          session.waitingComplete?.sequence === state.sequence &&
          (state.complete ||
            state.pageCount >= session.waitingComplete.minimumPageCount)
        )
          session.waitingComplete.resolve(state)
      } else if (
        event.type === 'notification' &&
        message?.[0] === 'preview-error'
      ) {
        if (session.pending?.requestId === message[1])
          session.pending.reject(
            new Error(message[2] || 'Preview rendering failed')
          )
      } else if (
        event.type === 'notification' &&
        message?.[0] === 'preview-stopped'
      ) {
        if (session.waitingComplete?.sequence === message[2])
          session.waitingComplete.resolve({
            sequence: message[2],
            pageCount: message[3],
            complete: false,
          })
      } else if (
        event.type === 'notification' &&
        message?.[0] === 'preview-retry'
      ) {
        if (session.pending?.requestId === message[1])
          session.pending.reject(
            new PreviewRetryError('Preview source changed; retry the request')
          )
      } else if (
        event.type === 'image' &&
        session.pending?.requestId === event.header.requestId
      ) {
        session.pending.resolve({
          header: event.header,
          bytes: event.bytes,
          pageCount: session.state?.pageCount,
        })
      }
    })
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    stderr.resume()
    client.modem.demuxStream(stream, stdout, stderr)
    stdout.on('data', chunk => {
      try {
        reader.push(chunk)
      } catch (error) {
        fail(error)
      }
    })
    stdout.on('end', () => {
      try {
        reader.finish()
      } catch (error) {
        fail(error)
      }
      fail(new Error('texpresso container exited'))
    })
    stdout.on('error', fail)
    stream.on('error', fail)
    return session
  }

  async function renderPreview({ userId, projectId, sessionId, source, page }) {
    assertOpen()
    const imageName = typeof image === 'function' ? image() : image
    if (!imageName)
      throw Object.assign(new Error('Live preview is disabled'), {
        status: 404,
      })
    cleanupIdle()
    const projectKey = projectKeyOf(userId, projectId)
    const owner = String(userId)
    const key = `${projectKey}:${sessionId}`
    if (!Number.isInteger(page) || page < 0 || page > 100_000)
      throw Object.assign(new Error('Invalid preview page'), { status: 400 })
    let session = sessions.get(key)
    if (!session && creating.has(key)) {
      // Share the creation already in progress for this key.
      session = await creating.get(key)
    }
    if (!session) {
      // Creation goes through the same per-owner lock as streaming sessions, so a legacy session and a
      // streaming one (or two legacy UUIDs) of one project can never both be created and published.
      let shared = creating.get(key)
      if (!shared) {
        shared = withOwner(projectKey, async () => {
          assertOpen()
          const existing = sessions.get(key)
          if (existing) return existing
          // Refuse before replacing the user's own session, so a rejected request changes nothing.
          const wait = startWaitMs(owner)
          if (wait > 0) throw startRateError(wait)
          // At most one engine session per user+project: replace older ones.
          for (const [otherKey, other] of [...sessions]) {
            if (other.projectKey === projectKey && otherKey !== key)
              await disposeSession(otherKey, other)
          }
          for (const stream of [...streams.values()]) {
            if (stream.projectKey === projectKey)
              await disposeStream(stream, 'replaced')
          }
          await makeRoom(owner)
          assertRoomAndTakeStart(owner)
          const creation = createSession(imageName).then(async created => {
            // a result that is no longer wanted (shutdown) is disposed, never published
            if (closing) {
              await created.container.remove({ force: true }).catch(() => {})
              throw shuttingDown()
            }
            created.projectKey = projectKey
            created.userId = owner
            sessions.set(key, created)
            return created
          })
          creating.set(key, creation)
          creatingUsers.set(key, owner)
          try {
            return await creation
          } finally {
            creating.delete(key)
            creatingUsers.delete(key)
          }
        })
      }
      session = await shared
    }
    if (session.busy)
      throw Object.assign(
        new Error('A preview is already running for this session'),
        { status: 429, code: 'busy' }
      )
    session.busy = true
    session.lastUsed = Date.now()
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const sequence = ++session.sequence
        const state = await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new Error('Live preview timed out waiting for compiler state')
              ),
            timeoutMs
          )
          session.waitingState = {
            sequence,
            resolve: value => {
              clearTimeout(timer)
              session.waitingState = null
              resolve(value)
            },
            reject: error => {
              clearTimeout(timer)
              session.waitingState = null
              reject(error)
            },
          }
          session.stream.write(
            `${JSON.stringify(['open', 'main.tex', source])}\n`
          )
          session.stream.write(
            `${JSON.stringify(['preview-barrier', sequence])}\n`
          )
          session.stream.write(`${JSON.stringify(['resume'])}\n`)
        })
        const requestId = Math.floor(Math.random() * 0x7fffffff) + 1
        try {
          const response = await new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error('Live preview timed out')),
              timeoutMs
            )
            session.pending = {
              requestId,
              resolve: value => {
                clearTimeout(timer)
                session.pending = null
                resolve(value)
              },
              reject: error => {
                clearTimeout(timer)
                session.pending = null
                reject(error)
              },
            }
            session.stream.write(
              `${JSON.stringify(['preview-render', requestId, page, 1200, state.revision, sequence])}\n`
            )
          })
          const { header, bytes, pageCount } = response
          if (
            header.mime !== 'image/png' ||
            header.page !== page ||
            header.revision !== state.revision ||
            header.sequence !== sequence ||
            !Number.isSafeInteger(header.byteLength) ||
            header.byteLength !== bytes.length ||
            bytes.length < 8 ||
            !bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          ) {
            throw new Error('Invalid texpresso image response')
          }
          let knownPageCount = pageCount
          if (!session.state?.complete && session.state.pageCount < page + 2) {
            const lookaheadId = Math.floor(Math.random() * 0x7fffffff) + 1
            const pageState = await new Promise((resolve, reject) => {
              const timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      'Live preview timed out waiting for the next page'
                    )
                  ),
                timeoutMs
              )
              session.waitingComplete = {
                sequence,
                minimumPageCount: page + 2,
                resolve: completeState => {
                  clearTimeout(timer)
                  session.waitingComplete = null
                  resolve(completeState)
                },
                reject: error => {
                  clearTimeout(timer)
                  session.waitingComplete = null
                  reject(error)
                },
              }
              session.stream.write(
                `${JSON.stringify(['preview-render', lookaheadId, page + 1, 1200, state.revision, sequence])}\n`
              )
            })
            knownPageCount = pageState.pageCount
          }
          if (
            !Number.isInteger(knownPageCount) ||
            knownPageCount < 0 ||
            knownPageCount > 100_001
          )
            throw new Error('Invalid texpresso page count')
          return {
            png: bytes.toString('base64'),
            page,
            pageCount: knownPageCount,
          }
        } catch (error) {
          if (!(error instanceof PreviewRetryError) || attempt === 1)
            throw error
        }
      }
    } catch (error) {
      await removeSession(key, session)
      throw error
    } finally {
      session.waitingState = null
      session.waitingComplete = null
      session.pending = null
      session.busy = false
      session.lastUsed = Date.now()
      if (session.disposeAfter) await removeSession(key, session)
    }
  }

  async function closePreview({ userId, projectId, sessionId }) {
    const key = `${projectKeyOf(userId, projectId)}:${sessionId}`
    if (creating.has(key)) await creating.get(key).catch(() => {})
    const session = sessions.get(key)
    if (session) await disposeSession(key, session)
  }

  // ------------------------------------------------------------ streaming API
  // Every call takes {userId, projectId, sessionId}. Results are plain data
  // (Buffers for bytes) so the API can be proxied over a socket.

  let clientPromise = null
  const getClient = () => {
    clientPromise ??= dockerClient
      ? Promise.resolve(dockerClient)
      : import('dockerode').then(m => new m.default())
    return clientPromise
  }

  const requireImage = () => {
    const imageName = typeof image === 'function' ? image() : image
    if (!imageName)
      throw Object.assign(new Error('Live preview is disabled'), {
        status: 404,
      })
    return imageName
  }

  // Ownership changes (create / replace / close) are serialized per user+project
  // so two sessions of one project can never both survive.
  const ownerLocks = new Map()
  function withOwner(projectKey, fn) {
    const previous = ownerLocks.get(projectKey) ?? Promise.resolve()
    const result = previous.then(fn)
    const tail = result.catch(() => {})
    ownerLocks.set(projectKey, tail)
    void tail.then(() => {
      if (ownerLocks.get(projectKey) === tail) ownerLocks.delete(projectKey)
    })
    return result
  }

  // Idle accounting: commands, not event subscriptions
  const activityOf = stream => stream.activityAt ?? stream.lastUsed ?? 0
  const markActive = stream => {
    stream.activityAt = Date.now()
    stream.touch?.()
  }

  // Dispose once, and let concurrent callers (also for streams that closed
  // themselves, e.g. engine-exited) wait for the container to be gone.
  const disposals = new Map()
  function disposeStream(stream, reason) {
    let pending = disposals.get(stream)
    if (pending) return pending
    if (stream.closed) {
      pending = new Promise(resolve => {
        if (![...streams.values()].includes(stream)) return resolve()
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
        stream.once('disposed', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    } else {
      pending = Promise.resolve(stream.dispose(reason)).catch(() => {})
    }
    pending = pending.finally(() => disposals.delete(stream))
    disposals.set(stream, pending)
    return pending
  }

  function getStream(ids, { create }) {
    if (closing) return Promise.reject(shuttingDown())
    const projectKey = projectKeyOf(ids.userId, ids.projectId)
    const key = `${projectKey}:${ids.sessionId}`
    const existing = streams.get(key)
    if (existing && !existing.closed) return Promise.resolve(existing)
    if (!create)
      return Promise.reject(
        new PreviewError(410, 'no-session', 'Preview session not found')
      )
    requireImage()
    return withOwner(projectKey, () => createStream(ids, projectKey, key))
  }

  async function createStream(ids, projectKey, key) {
    assertOpen()
    const imageName = requireImage()
    const current = streams.get(key)
    if (current && !current.closed) return current
    cleanupIdle()
    const owner = String(ids.userId)
    // Refuse before replacing the user's own session, so a rejected request changes nothing.
    const wait = startWaitMs(owner)
    if (wait > 0) throw startRateError(wait)
    // At most one engine session per user+project: replace older ones (and wait
    // for streams that are closing, their container still counts).
    for (const other of [...streams.values()]) {
      if (other.projectKey === projectKey)
        await disposeStream(other, 'replaced')
    }
    for (const [otherKey, other] of [...sessions]) {
      if (other.projectKey === projectKey) await disposeSession(otherKey, other)
    }
    await makeRoom(owner)
    // no await between these checks and the registration below
    assertRoomAndTakeStart(owner)
    const stream = new LivePreviewSession({
      ids,
      getClient,
      image: imageName,
      timeoutMs,
      incarnation: randomUUID(),
      // an engine recovery is an engine start too
      admitStart: () => takeStart(owner) === 0,
      ...(stdinTimeoutMs != null ? { stdinTimeoutMs } : {}),
    })
    stream.projectKey = projectKey
    stream.userId = owner
    stream.reservation = randomUUID()
    stream.activityAt = Date.now()
    streams.set(key, stream)
    stream.once('disposed', () => {
      if (streams.get(key) === stream) streams.delete(key)
    })
    return stream
  }

  /** Subscribe to session events; resolves to an unsubscribe function. */
  async function subscribe(ids, onEvent) {
    const stream = await getStream(ids, { create: true })
    if ((stream.subscribers ?? 0) >= MAX_SUBSCRIBERS_PER_SESSION)
      throw new PreviewError(
        429,
        'too-many-subscribers',
        'Too many event streams for this preview'
      )
    stream.subscribers = (stream.subscribers ?? 0) + 1
    const listener = (event, data) => onEvent({ event, data })
    stream.on('event', listener)
    for (const [event, data] of stream.snapshot()) onEvent({ event, data })
    let released = false
    return () => {
      if (released) return
      released = true
      stream.off('event', listener)
      stream.subscribers = Math.max(0, stream.subscribers - 1)
    }
  }

  /**
   * Reserves (creates) the session before the caller collects the project, so
   * capacity errors come first and a later putFiles can be tied to this very
   * session object. Resolves to {reservation, admittedSequence, incarnation}.
   * `admittedSequence` is the session's current edit sequence. A snapshot collected
   * after this call must not undo edit batches that were accepted after it.
   */
  async function admitFiles(ids) {
    const stream = await getStream(ids, { create: true })
    markActive(stream)
    return {
      reservation: stream.reservation,
      admittedSequence: stream.clientSeq,
      incarnation: stream.incarnation,
    }
  }

  /**
   * Cheap ownership and readiness probe (aux work is pointless without a started engine). With
   * `{reservation}` it only verifies that the session is still the admitted one (410 otherwise). A first
   * snapshot has no engine yet, so readiness is not required then.
   */
  async function checkSession(ids, { reservation } = {}) {
    const stream = await getStream(ids, { create: false })
    if (reservation != null) {
      if (stream.reservation !== reservation)
        throw new PreviewError(
          410,
          'no-session',
          'Preview session was replaced'
        )
    } else if (!stream.started)
      throw new PreviewError(409, 'not-ready', 'No project files loaded yet')
    markActive(stream)
    // `root`: the root document path the engine currently runs (null before the first PUT)
    return {
      ready: Boolean(stream.started),
      incarnation: stream.incarnation,
      root: stream.root ?? null,
    }
  }

  async function putFiles(
    ids,
    { root, files, reservation, admittedSequence, overridden }
  ) {
    // With a reservation the session must be the one that was admitted: a PUT
    // that finishes after close/replacement may not bring a session back.
    const stream = await getStream(ids, { create: reservation == null })
    if (reservation != null && stream.reservation !== reservation)
      throw new PreviewError(410, 'no-session', 'Preview session was replaced')
    markActive(stream)
    return stream.putFiles(files, root, { admittedSequence, overridden })
  }

  async function refreshAux(ids, payload) {
    const stream = await getStream(ids, { create: false })
    markActive(stream)
    return stream.refreshAux(payload)
  }

  async function applyEdits(ids, batch) {
    const stream = await getStream(ids, { create: false }).catch(error => {
      if (error.code === 'no-session')
        throw new PreviewError(409, 'resync', 'No project loaded', {
          resync: true,
        })
      throw error
    })
    markActive(stream)
    return stream.applyEdits(batch)
  }

  const command = name => async (ids, request) => {
    const stream = await getStream(ids, { create: false })
    markActive(stream)
    return stream[name](request)
  }
  const getPage = command('getPage')
  const getPageMeta = command('getPageMeta')

  /**
   * The caller of a page request is gone (HTTP abort): stop its page walk. Never creates a session, never counts
   * as activity, and a session that is already gone is not an error.
   */
  async function cancelRequest(ids, { requestId } = {}) {
    let stream
    try {
      stream = await getStream(ids, { create: false })
    } catch (error) {
      if (error.code === 'no-session') return { cancelled: false }
      throw error
    }
    return stream.cancelRequest({ requestId })
  }
  const inverse = command('inverse')
  const forward = command('forward')
  const prepare = command('prepare')

  async function closeSession(ids) {
    const projectKey = projectKeyOf(ids.userId, ids.projectId)
    const key = `${projectKey}:${ids.sessionId}`
    await withOwner(projectKey, async () => {
      const stream = streams.get(key)
      if (stream) await disposeStream(stream, 'closed')
    })
    await closePreview(ids)
  }

  /** Remove containers/volumes labelled by a previous (crashed) process. */
  async function reapOrphans() {
    const client = await getClient()
    const filters = JSON.stringify({ label: ['cep.live-preview=1'] })
    const containers = await client.listContainers({ all: true, filters })
    for (const info of containers)
      await client
        .getContainer(info.Id)
        .remove({ force: true })
        .catch(() => {})
    const { Volumes } = await client.listVolumes({ filters })
    for (const volume of Volumes ?? [])
      await client
        .getVolume(volume.Name)
        .remove({ force: true })
        .catch(() => {})
  }

  let closePromise = null
  function close() {
    closing = true
    clearInterval(cleanupTimer)
    closePromise ??= shutdown()
    return closePromise
  }

  async function shutdown() {
    // Drain what was admitted before the flag. Queued owner operations reject or finish, and creations in
    // flight dispose their result. Only then is everything that exists disposed.
    while (ownerLocks.size || creating.size)
      await Promise.all([
        ...ownerLocks.values(),
        ...[...creating.values()].map(p => p.catch(() => {})),
      ])
    await Promise.all(
      [...streams.values()].map(s => disposeStream(s, 'shutdown'))
    )
    await Promise.all(
      [...sessions].map(([key, session]) => removeSession(key, session))
    )
    await Promise.all(
      [...retiring].map(session => removeSession(null, session))
    )
  }

  return {
    renderPreview,
    closePreview,
    close,
    cleanupIdle,
    subscribe,
    admitFiles,
    checkSession,
    putFiles,
    applyEdits,
    refreshAux,
    getPage,
    getPageMeta,
    cancelRequest,
    inverse,
    forward,
    prepare,
    closeSession,
    reapOrphans,
  }
}
