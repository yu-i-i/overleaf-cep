// HTTP layer of the streaming TeXpresso live preview (contract: section 2 of
// services/live-preview/VIEWER.md). The engine lives in clsi; LivePreviewClsiClient
// forwards the manager calls to it.
import logger from '@overleaf/logger'
import { randomUUID } from 'node:crypto'
import Settings from '@overleaf/settings'
import { fetchStream } from '@overleaf/fetch-utils'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import ClsiManager from '../../../../app/src/Features/Compile/ClsiManager.mjs'
import { retryAfterOf } from './LivePreviewProtocol.mjs'
import * as Manager from './LivePreviewClsiClient.mjs'
import { trace as traceTo } from './LivePreviewTrace.mjs'

// Opt-in latency tracing (LIVE_PREVIEW_TRACE=1). See LivePreviewTrace.mjs.
const trace = (ev, fields) => traceTo('web', ev, fields)

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HEARTBEAT_MS = 15_000
const LIMITS = {
  totalBytes: 50 * 1024 * 1024,
  fileBytes: 20 * 1024 * 1024,
  files: 500,
}
const MAX_LINKS_HEADER = 16 * 1024
// CLSI build ids look like `<hex time>-<hex random>` (zz.buildId / zz.clsiServerId)
const BUILD_ID = /^[0-9a-f]{1,32}-[0-9a-f]{1,32}$/
const CLSI_SERVER_ID = /^[a-z0-9-]{1,128}$/
const AUX_BYTES = 5 * 1024 * 1024
// Project collection admission: at most this many collections hold project data
// in web memory at once (each is bounded by LIMITS.totalBytes plus the docs),
// and one user+project starts a new collection at most every interval.
const COLLECT = { maxConcurrent: 2, minIntervalMs: 750, workers: 4 }
const AUX_MIN_INTERVAL_MS = 2000
const AUX_RESULT_TTL_MS = 60_000
// CLSI's jobname is `output`, but the engine wants the root's stem, so the session renames these files.
const AUX_FILES = { bbl: 'output.bbl', aux: 'output.aux' }

// Largest serialized JSON body (bytes) that this server advertises for PUT /files and POST /edits. The real limit
// is the body parser's (`Settings.max_json_request_size`, 12 MiB by default; Server.mjs `bodyParser.json({limit})`).
// Only 90% of it is advertised, so that clients that measure their own encoding with a small error still fit.
const DEFAULT_JSON_LIMIT = 12 * 1024 * 1024
const REQUEST_MARGIN = 0.9
const UNITS = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }

function jsonLimitBytes() {
  const raw = Settings.max_json_request_size
  let bytes = NaN
  if (typeof raw === 'number') bytes = raw
  else if (typeof raw === 'string') {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(raw)
    if (m) bytes = Number(m[1]) * UNITS[(m[2] ?? 'b').toLowerCase()]
  }
  return Number.isFinite(bytes) && bytes > 0
    ? Math.floor(bytes)
    : DEFAULT_JSON_LIMIT
}

export const requestBytesLimit = () =>
  Math.floor(jsonLimitBytes() * REQUEST_MARGIN)

/** Add `limits.requestBytes` to the events that advertise limits (`ready` always has them). */
function withRequestLimit({ event, data }) {
  if (event !== 'ready' && !(data?.limits && typeof data.limits === 'object'))
    return { event, data }
  return {
    event,
    data: {
      ...data,
      limits: { ...(data?.limits ?? {}), requestBytes: requestBytesLimit() },
    },
  }
}

const tooLarge = (code, what) =>
  Object.assign(new Error(`${what} is too large`), {
    status: 413,
    code,
    extra: { limit: requestBytesLimit() },
  })

/** True when the declared body length is above the advertised limit. */
const bodyTooLarge = req => {
  const length = Number(req.headers?.['content-length'])
  return Number.isFinite(length) && length > requestBytesLimit()
}

/** Resolved lazily so tests can replace the manager module. */
const manager = () => Manager

function enabled(res) {
  if (!process.env.OVERLEAF_TEXPRESSO_IMAGE) {
    res.sendStatus(404)
    return false
  }
  return true
}

function idsOf(req, res) {
  const { sessionId } = req.params
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) {
    res.sendStatus(400)
    return null
  }
  return {
    userId: SessionManager.getLoggedInUserId(req.session),
    projectId: req.params.Project_id,
    sessionId,
  }
}

// Refusals of a new session that the event stream reports as `closed {reason:'limit'}`.
const LIMIT_CODES = new Set(['capacity', 'user-capacity', 'start-rate-limited'])

function sendError(res, next, error) {
  const status = error?.status
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    const retryAfter = status === 429 ? retryAfterOf(error) : null
    if (retryAfter !== null)
      res.set('Retry-After', String(Math.ceil(retryAfter)))
    return res.status(status).json({
      code: error.code || 'error',
      message: error.message,
      ...(error.extra ?? {}),
      ...(retryAfter !== null ? { retryAfter } : {}),
    })
  }
  if (status === 503 && error.code === 'clsi-incompatible')
    return res
      .status(503)
      .json({ code: 'clsi-incompatible', message: error.message })
  if (status === 503 && error.code === 'engine-stalled')
    return res
      .status(503)
      .json({ code: 'engine-stalled', message: error.message })
  if (status === 502)
    return res
      .status(502)
      .json({ code: error.code || 'upstream', message: error.message })
  if (status === 504)
    return res.status(504).json({ code: 'timeout', message: error.message })
  return next(error)
}

/** JSON that is safe inside an HTTP header value (ASCII only). */
function headerJson(value) {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

// Contract (VIEWER.md): the clsi client must export this version or newer, plus the operations
// that make PUT /files and aux safe. Anything else fails closed before project data or CLSI output is fetched.
const MIN_CLSI_CONTRACT = 2

const clsiIncompatible = () =>
  Object.assign(
    new Error('The live preview service is too old for this server'),
    {
      status: 503,
      code: 'clsi-incompatible',
    }
  )

function requireClsi() {
  let ok = false
  try {
    const m = manager()
    ok =
      Number.isInteger(m.contractVersion) &&
      m.contractVersion >= MIN_CLSI_CONTRACT &&
      typeof m.admitFiles === 'function' &&
      typeof m.checkSession === 'function'
  } catch {}
  if (!ok) throw clsiIncompatible()
}

const intParam = (value, fallback = undefined) => {
  if (value === undefined || value === '') return fallback
  if (!/^-?\d{1,10}$/.test(String(value))) return NaN
  return Number(value)
}

// ------------------------------------------------------------------- events

// SSE delivery limits (VIEWER.md, "SSE subscribers"). A user and project may have at most MAX_SUBSCRIPTIONS
// event streams. Opening one more closes the OLDEST with `closed {reason:'superseded'}`, so that a
// reconnecting tab wins over its own half-dead predecessor. A reader that stops draining gets `state` and
// `invalidated` events coalesced to the latest of each. A reader that stays blocked for BLOCKED_TIMEOUT_MS,
// or whose queued events exceed MAX_PENDING_BYTES, is disconnected.
const MAX_SUBSCRIPTIONS = 4
const BLOCKED_TIMEOUT_MS = 30_000
const MAX_PENDING_BYTES = 256 * 1024
const REPLACEABLE_EVENTS = new Set(['state', 'invalidated'])
// `${userId}:${projectId}` -> open subscriptions, oldest first
const subscriptions = new Map()

async function events(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const owner = `${ids.userId}:${ids.projectId}`
  let unsubscribe
  let heartbeat
  let ended = false
  let blocked = false
  let blockedTimer
  let pendingBytes = 0
  // events held back while the reader is blocked: [{event, chunk}], oldest first
  let queue = []
  const subscription = { supersede: () => {} }
  const cleanup = () => {
    if (ended) return
    ended = true
    clearInterval(heartbeat)
    clearTimeout(blockedTimer)
    queue = []
    pendingBytes = 0
    res.off?.('drain', onDrain)
    res.off?.('close', cleanup)
    const list = subscriptions.get(owner)
    if (list) {
      const index = list.indexOf(subscription)
      if (index >= 0) list.splice(index, 1)
      if (list.length === 0) subscriptions.delete(owner)
    }
    unsubscribe?.()
  }
  const disconnect = () => {
    cleanup()
    try {
      res.destroy ? res.destroy() : res.end()
    } catch {}
  }
  // false when the reader cannot take more right now ('drain' follows)
  const flushable = chunk => {
    if (res.write(chunk) !== false) return true
    blocked = true
    clearTimeout(blockedTimer)
    blockedTimer = setTimeout(disconnect, BLOCKED_TIMEOUT_MS)
    blockedTimer.unref?.()
    return false
  }
  function onDrain() {
    if (ended || !blocked) return
    blocked = false
    clearTimeout(blockedTimer)
    while (queue.length) {
      const { event, chunk } = queue.shift()
      pendingBytes -= chunk.length
      const open = flushable(chunk)
      if (event === 'closed') return finish()
      if (!open) break
    }
  }
  function finish() {
    cleanup()
    res.end()
  }
  req.on('close', cleanup)
  res.on?.('close', cleanup)
  res.on?.('drain', onDrain)
  subscription.supersede = () => {
    if (ended) return
    const chunk = `event: closed\ndata: ${JSON.stringify({ reason: 'superseded' })}\n\n`
    if (!blocked) {
      try {
        res.write(chunk)
      } catch {}
      return finish()
    }
    disconnect() // a blocked reader cannot be told
  }
  try {
    const write = raw => {
      if (ended) return
      const { event, data } = withRequestLimit(raw)
      trace('web.sse.write', {
        event,
        rev: data?.revision,
        seq: data?.sequence,
      })
      const chunk = `event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`
      if (blocked) {
        // only the newest of a replaceable event is worth sending, and only after the older ones around it
        if (REPLACEABLE_EVENTS.has(event)) {
          const old = queue.findIndex(q => q.event === event)
          if (old >= 0) {
            pendingBytes -= queue[old].chunk.length
            queue.splice(old, 1)
          }
        }
        queue.push({ event, chunk })
        pendingBytes += chunk.length
        if (pendingBytes > MAX_PENDING_BYTES) disconnect()
        return
      }
      flushable(chunk)
      if (event === 'closed') finish()
    }
    // subscribe first so capacity errors can still be plain HTTP errors
    const pending = []
    let open = false
    unsubscribe = await manager().subscribe(ids, event => {
      if (open) write(event)
      else pending.push(event)
    })
    if (ended) return unsubscribe()
    // register; the oldest subscription of this user and project makes room
    const list = subscriptions.get(owner) ?? []
    subscriptions.set(owner, list)
    list.push(subscription)
    while (list.length > MAX_SUBSCRIPTIONS) list.shift().supersede()
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()
    flushable('retry: 3000\n: connected\n\n')
    open = true
    for (const event of pending) write(event)
    // flushing may already have ended the stream (a `closed` event, a disconnect)
    if (ended) return
    heartbeat = setInterval(() => {
      if (!ended && !blocked) flushable(': hb\n\n')
    }, HEARTBEAT_MS)
    heartbeat.unref?.()
  } catch (error) {
    cleanup()
    if (res.headersSent) return res.end()
    if (error?.status === 429 && LIMIT_CODES.has(error.code)) {
      // A browser hides the body of a refused EventSource, so the reason travels inside a normal stream.
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      })
      res.write(
        `event: closed\ndata: ${JSON.stringify({
          reason: 'limit',
          code: error.code,
          retryAfter: retryAfterOf(error),
          message: error.message,
        })}\n\n`
      )
      return res.end()
    }
    return sendError(res, next, error)
  }
}

// -------------------------------------------------------------------- files

/**
 * Running memory budget of one collection. Everything that is retained or being
 * downloaded is reserved up front, chunk by chunk, so the peak never exceeds the
 * limits, whatever the project holds.
 */
class CollectionBudget {
  constructor() {
    this.bytes = 0
    this.files = 0
    this.peakBytes = 0
  }

  take(bytes) {
    if (this.bytes + bytes > LIMITS.totalBytes) return false
    this.bytes += bytes
    this.peakBytes = Math.max(this.peakBytes, this.bytes)
    return true
  }

  give(bytes) {
    this.bytes -= bytes
  }

  takeSlot() {
    if (this.files >= LIMITS.files) return false
    this.files++
    return true
  }

  giveSlot() {
    this.files--
  }
}

async function collectProjectFiles(projectId) {
  const project = await ProjectGetter.promises.getProject(projectId, {
    rootDoc_id: 1,
    rootFolder: 1,
    'overleaf.history.id': 1,
  })
  if (!project)
    throw Object.assign(new Error('Project not found'), {
      status: 404,
      code: 'not-found',
    })
  // flush so unsaved edits held by the document updater are included
  await DocumentUpdaterHandler.promises.flushProjectToMongo(projectId)
  const docs = await ProjectEntityHandler.promises.getAllDocs(projectId)
  const binaries = await ProjectEntityHandler.promises.getAllFiles(projectId)
  const budget = new CollectionBudget()
  const files = []
  const skipped = []
  let rootPath = null
  const strip = path => path.replace(/^\//, '')
  for (const [path, doc] of Object.entries(docs)) {
    const content = Buffer.from((doc.lines ?? []).join('\n'), 'utf8')
    if (content.length > LIMITS.fileBytes || !budget.takeSlot()) {
      skipped.push({ path: strip(path), reason: 'too-large' })
      continue
    }
    if (!budget.take(content.length)) {
      budget.giveSlot()
      skipped.push({ path: strip(path), reason: 'too-large' })
      continue
    }
    files.push({
      path: strip(path),
      kind: 'doc',
      content,
      id: String(doc._id),
    })
    if (
      project.rootDoc_id &&
      doc._id.toString() === project.rootDoc_id.toString()
    )
      rootPath = strip(path)
  }
  if (rootPath == null) {
    if (files.some(f => f.path === 'main.tex')) rootPath = 'main.tex'
    else if (files.length === 1) rootPath = files[0].path
  }
  if (rootPath == null)
    throw Object.assign(new Error('No root document'), {
      status: 422,
      code: 'no-root',
    })

  const historyId = project.overleaf?.history?.id
  // Streams one binary into memory. Every chunk is reserved from the budget
  // before it is retained; on overflow the download is aborted at once.
  const fetchOne = async file => {
    const url = HistoryManager.getFilestoreBlobURL(historyId, file.hash)
    const stream = await fetchStream(url, {
      signal: AbortSignal.timeout(30_000),
    })
    const chunks = []
    let size = 0 // bytes reserved from the budget for this file
    let kept = false
    try {
      for await (const chunk of stream) {
        if (size + chunk.length > LIMITS.fileBytes) {
          stream.destroy?.()
          return { reason: 'unavailable-or-too-large' }
        }
        if (!budget.take(chunk.length)) {
          stream.destroy?.()
          return { reason: 'project-too-large' }
        }
        size += chunk.length
        chunks.push(chunk)
      }
      const content =
        size === 0
          ? Buffer.alloc(0)
          : chunks.length === 1
            ? chunks[0]
            : Buffer.concat(chunks)
      kept = true
      return { content }
    } finally {
      // every unsuccessful exit (overflow, abort, failed concatenation, stream error) returns what it reserved
      if (!kept) budget.give(size)
    }
  }
  const queue = Object.entries(binaries)
    .filter(([, file]) => file?.hash)
    .map(([path, file]) => [strip(path), file])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  let cursor = 0
  const results = new Array(queue.length)
  const worker = async () => {
    while (cursor < queue.length) {
      const index = cursor++
      const [path, file] = queue[index]
      if (!budget.takeSlot()) {
        results[index] = { path, reason: 'project-too-large' }
        continue
      }
      let outcome
      try {
        outcome = await fetchOne(file)
      } catch (error) {
        logger.warn(
          { err: error, projectId, path },
          'live preview: could not fetch project file'
        )
        outcome = { reason: 'unavailable-or-too-large' }
      }
      if (outcome.content == null) budget.giveSlot()
      results[index] = { path, ...outcome }
    }
  }
  await Promise.all(Array.from({ length: COLLECT.workers }, worker))
  for (const result of results) {
    if (result.content == null)
      skipped.push({ path: result.path, reason: result.reason })
    else
      files.push({ path: result.path, kind: 'binary', content: result.content })
  }
  return { files, root: rootPath, skipped, peakBytes: budget.peakBytes }
}

// One collection per user+project at a time (concurrent PUTs of the same
// session share it), spaced out in time and capped globally, so a project
// reader cannot make web hold many copies of a project.
const collections = new Map() // `${user}:${project}` -> {sessionId, promise}
const collectionEnds = new Map() // `${user}:${project}` -> ms timestamp
let activeCollections = 0
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function busyError(message) {
  return Object.assign(new Error(message), { status: 429, code: 'busy' })
}

async function runPut(ids, docs, docIds) {
  const projectKey = `${ids.userId}:${ids.projectId}`
  // Reserve the session first (capacity errors surface here, before any wait or download) and remember which
  // session object the result may be applied to and which edit sequence it was admitted at.
  const admission = await manager().admitFiles(ids)
  // A clsi that drops a field would silently fall back to the content-heuristic reconciliation.
  // Fail closed instead, before anything is read from the project.
  const reservation = admission?.reservation
  const incarnation = admission?.incarnation
  if (
    typeof reservation !== 'string' ||
    reservation === '' ||
    !Number.isSafeInteger(admission.admittedSequence) ||
    admission.admittedSequence < 0 ||
    typeof incarnation !== 'string' ||
    incarnation === ''
  )
    throw clsiIncompatible()
  const wait =
    (collectionEnds.get(projectKey) ?? 0) + COLLECT.minIntervalMs - Date.now()
  if (wait > 0) await sleep(wait)
  // The session may have been closed or replaced while waiting: then this sync must neither download nor
  // replace the newer owner (410).
  const check = await manager().checkSession(ids, { reservation })
  if (typeof check?.incarnation !== 'string' || check.incarnation === '')
    throw clsiIncompatible()
  if (check.incarnation !== incarnation)
    throw Object.assign(new Error('Preview session was replaced'), {
      status: 410,
      code: 'no-session',
    })
  const { files, root, skipped, peakBytes } = await collectProjectFiles(
    ids.projectId
  )
  // The editor's own texts replace the collected copies of docs that exist in the project. A text sent with
  // the id of its doc is applied only to that doc, so the override is refused if the doc was renamed or
  // another doc reused its path since the client resolved it.
  const overridden = []
  const mismatched = []
  for (const file of files) {
    if (file.kind === 'doc' && docs && Object.hasOwn(docs, file.path)) {
      if (
        docIds &&
        Object.hasOwn(docIds, file.path) &&
        docIds[file.path] !== file.id
      ) {
        mismatched.push(file.path)
        continue
      }
      file.content = Buffer.from(docs[file.path], 'utf8')
      overridden.push(file.path)
    }
  }
  trace('web.put.collected', { files: files.length, peakBytes })
  const result = await manager().putFiles(ids, {
    root,
    files,
    reservation,
    admittedSequence: admission.admittedSequence,
    ...(overridden.length ? { overridden } : {}),
  })
  // Contract (VIEWER.md): when docs were offered, the reply ALWAYS carries `overridden` as an array (empty when
  // nothing was applied). It carries `rejectedOverrides` as an array whenever an override was refused.
  // Without docs neither field is sent.
  const {
    overridden: _ignored,
    rejectedOverrides: _rejected,
    ...rest
  } = result ?? {}
  if (docs === undefined) return { ...rest, skipped }
  // overrides of docs that took an accepted edit after admission were not applied (the client resends them)
  const rejectedOverrides = Array.isArray(result?.rejectedOverrides)
    ? result.rejectedOverrides.filter(path => typeof path === 'string')
    : []
  for (const path of mismatched) {
    if (!rejectedOverrides.includes(path)) rejectedOverrides.push(path)
  }
  // paths whose body text was applied (the session confirms what it adopted)
  const applied = (
    Array.isArray(result?.overridden) ? result.overridden : overridden
  ).filter(path => !rejectedOverrides.includes(path))
  return {
    ...rest,
    skipped,
    overridden: applied,
    ...(rejectedOverrides.length ? { rejectedOverrides } : {}),
  }
}

// editor document ids (ObjectIds on the wire, anything short and plain in tests)
const DOC_ID = /^[\w-]{1,64}$/

const sameDocs = (a, b) => {
  if ((a === undefined) !== (b === undefined)) return false
  const ka = Object.keys(a ?? {})
  const kb = Object.keys(b ?? {})
  return (
    ka.length === kb.length &&
    ka.every(k => Object.hasOwn(b, k) && a[k] === b[k])
  )
}

async function putFiles(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const projectKey = `${ids.userId}:${ids.projectId}`
  try {
    requireClsi()
    if (bodyTooLarge(req))
      throw tooLarge('request-too-large', 'The file sync request')
    const docs = req.body?.docs
    const docIds = req.body?.docIds
    if (
      docIds !== undefined &&
      (docs === undefined ||
        !docIds ||
        typeof docIds !== 'object' ||
        Array.isArray(docIds) ||
        Object.keys(docIds).length > LIMITS.files ||
        !Object.entries(docIds).every(
          ([path, id]) =>
            Object.hasOwn(docs, path) &&
            typeof id === 'string' &&
            DOC_ID.test(id)
        ))
    )
      return res.sendStatus(400)
    if (
      docs !== undefined &&
      (!docs ||
        typeof docs !== 'object' ||
        Array.isArray(docs) ||
        Object.keys(docs).length > LIMITS.files ||
        !Object.values(docs).every(t => typeof t === 'string'))
    )
      return res.sendStatus(400)
    let flight = collections.get(projectKey)
    if (flight && flight.sessionId !== ids.sessionId)
      throw busyError('Another live preview sync of this project is running')
    if (!flight) {
      if (activeCollections >= COLLECT.maxConcurrent)
        throw busyError('Too many live preview syncs are running')
      activeCollections++
      const promise = runPut(ids, docs, docIds).finally(() => {
        activeCollections--
        collections.delete(projectKey)
        const now = Date.now()
        collectionEnds.set(projectKey, now)
        const timer = setTimeout(() => {
          if (collectionEnds.get(projectKey) === now)
            collectionEnds.delete(projectKey)
        }, COLLECT.minIntervalMs)
        timer.unref?.()
      })
      flight = { sessionId: ids.sessionId, promise, docs, docIds }
      collections.set(projectKey, flight)
    }
    let body = await flight.promise
    // a coalesced request shares the result of the first one: its `overridden` is only valid for a body
    // carrying the same texts. For other texts nothing was applied: say so (empty applied list, every offered
    // path rejected) so the client sends them again instead of treating them as delivered.
    if (!sameDocs(flight.docs, docs) || !sameDocs(flight.docIds, docIds)) {
      const { overridden: _o, rejectedOverrides: _r, ...rest } = body
      body = rest
      if (docs !== undefined) {
        const offered = Object.keys(docs)
        body = {
          ...rest,
          overridden: [],
          ...(offered.length ? { rejectedOverrides: offered } : {}),
        }
      }
    }
    res.set('Cache-Control', 'no-store')
    return res.json(body)
  } catch (error) {
    if (error?.code === 'busy') res.set('Retry-After', '1')
    return sendError(res, next, error)
  }
}

// -------------------------------------------------------------------- edits

const HASH = /^[0-9a-f]{8}$/
const validHashes = hashes =>
  Boolean(hashes) &&
  typeof hashes === 'object' &&
  !Array.isArray(hashes) &&
  Object.keys(hashes).length > 0 &&
  Object.keys(hashes).length <= 64 &&
  Object.values(hashes).every(
    h =>
      h &&
      typeof h.before === 'string' &&
      typeof h.after === 'string' &&
      HASH.test(h.before) &&
      HASH.test(h.after)
  )

async function edits(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  if (bodyTooLarge(req))
    return sendError(res, next, tooLarge('edits-too-large', 'The edit batch'))
  const { doc, baseSeq, edits: batch, hashes } = req.body ?? {}
  if (
    typeof doc !== 'string' ||
    !Number.isSafeInteger(baseSeq) ||
    !Array.isArray(batch)
  )
    return res.sendStatus(400)
  if (hashes !== undefined && !validHashes(hashes)) return res.sendStatus(400)
  trace('web.edits.recv', { n: batch.length })
  try {
    const result = await manager().applyEdits(ids, {
      doc,
      baseSeq,
      edits: batch,
      ...(hashes !== undefined ? { hashes } : {}),
    })
    trace('web.edits.managerDone', {})
    res.once('finish', () => trace('web.edits.finish', {}))
    return res.json(result)
  } catch (error) {
    return sendError(res, next, error)
  }
}

// ---------------------------------------------------------------------- aux

const incarnationField = incarnation =>
  incarnation != null ? { incarnation } : {}

const upstreamStatus = error =>
  error?.info?.status ?? error?.response?.status ?? error?.status

// null: the file does not exist (404, or empty/oversized). Anything else that goes
// wrong is an upstream failure and must not be mistaken for "absent".
async function fetchAuxFile(ids, compileUserId, clsiServerId, buildId, name) {
  let stream
  try {
    stream = await ClsiManager.promises.getOutputFileStream(
      ids.projectId,
      compileUserId,
      clsiServerId,
      buildId,
      name
    )
  } catch (error) {
    if (upstreamStatus(error) === 404) {
      logger.debug(
        { projectId: ids.projectId, name },
        'live preview: no aux file'
      )
      return null
    }
    logger.warn(
      { err: error, projectId: ids.projectId, name },
      'live preview: aux fetch failed'
    )
    throw Object.assign(
      new Error('Could not fetch the build output from CLSI'),
      {
        status: 502,
        code: 'clsi-unavailable',
      }
    )
  }
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      size += chunk.length
      if (size > AUX_BYTES) {
        stream.destroy?.()
        logger.warn(
          { projectId: ids.projectId, name },
          'live preview: aux file too large, ignored'
        )
        return null
      }
      chunks.push(chunk)
    }
  } catch (error) {
    logger.warn(
      { err: error, projectId: ids.projectId, name },
      'live preview: aux download failed'
    )
    throw Object.assign(
      new Error('Could not read the build output from CLSI'),
      {
        status: 502,
        code: 'clsi-unavailable',
      }
    )
  }
  return size > 0 ? Buffer.concat(chunks) : null
}

// Keyed by session, incarnation and root identity (the root path the engine runs): a session recreated under
// the same UUID, or one whose root changed, must neither be answered from the cache of its predecessor nor share
// its in-flight work.
const auxFlights = new Map() // `${user}:${project}:${session}:${incarnation}:${root}` -> {buildId, promise}
const auxRecent = new Map() // same key -> {buildId, at, files}

const staleAux = (message, incarnation) =>
  Object.assign(new Error(message), {
    status: 409,
    code: 'stale',
    extra: incarnationField(incarnation),
  })

async function fetchAndRefreshAux(ids, clsiServerId, buildId, expect) {
  // Same namespace as the normal compile: the user id only with per-user compiles
  const compileUserId = Settings.disablePerUserCompiles ? undefined : ids.userId
  const found = {}
  await Promise.all(
    Object.entries(AUX_FILES).map(async ([key, name]) => {
      const content = await fetchAuxFile(
        ids,
        compileUserId,
        clsiServerId,
        buildId,
        name
      )
      if (content) found[key] = content.toString('base64')
    })
  )
  const names = Object.keys(found)
  if (names.length === 0)
    return {
      restarted: false,
      files: [],
      ...incarnationField(expect.incarnation),
    }
  // The download takes time: the session may have been replaced or its root changed meanwhile. Check again
  // before queueing, and let the session check once more when the work runs.
  const probe = await manager().checkSession(ids)
  if (probe?.incarnation !== expect.incarnation)
    throw staleAux('Preview session was replaced', probe?.incarnation)
  if ((probe?.root ?? null) !== expect.root)
    throw staleAux('The root document changed', probe?.incarnation)
  const result = await manager().refreshAux(ids, { files: found, expect })
  return { ...result, files: names }
}

async function aux(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const { buildId, clsiServerId } = req.body ?? {}
  if (typeof buildId !== 'string' || !BUILD_ID.test(buildId))
    return res.sendStatus(400)
  if (
    clsiServerId != null &&
    (typeof clsiServerId !== 'string' || !CLSI_SERVER_ID.test(clsiServerId))
  )
    return res.sendStatus(400)
  try {
    // Ownership and readiness first: no CLSI traffic for unknown sessions.
    requireClsi()
    const probe = await manager().checkSession(ids)
    const incarnation = probe?.incarnation
    if (typeof incarnation !== 'string' || incarnation === '')
      throw clsiIncompatible()
    const expect = { incarnation, root: probe.root ?? null }
    const key = `${ids.userId}:${ids.projectId}:${ids.sessionId}:${incarnation}:${expect.root ?? ''}`
    res.set('Cache-Control', 'no-store')
    const flight = auxFlights.get(key)
    if (flight) {
      if (flight.buildId === buildId) return res.json(await flight.promise)
      throw busyError('Another build is being applied to this preview')
    }
    const recent = auxRecent.get(key)
    if (recent && Date.now() - recent.at < AUX_RESULT_TTL_MS) {
      // a build never changes: the first answer already applied it (to this very incarnation and root)
      if (recent.buildId === buildId)
        return res.json({ restarted: false, files: recent.files, incarnation })
      if (Date.now() - recent.at < AUX_MIN_INTERVAL_MS)
        throw busyError('Builds are being applied too quickly')
    }
    const promise = fetchAndRefreshAux(
      ids,
      clsiServerId ?? undefined,
      buildId,
      expect
    )
    const entry = { buildId, promise }
    auxFlights.set(key, entry)
    try {
      const body = await promise
      auxRecent.set(key, { buildId, at: Date.now(), files: body.files })
      const timer = setTimeout(() => {
        if (auxRecent.get(key)?.buildId === buildId) auxRecent.delete(key)
      }, AUX_RESULT_TTL_MS)
      timer.unref?.()
      return res.json(body)
    } finally {
      if (auxFlights.get(key) === entry) auxFlights.delete(key)
    }
  } catch (error) {
    if (error?.code === 'busy') res.set('Retry-After', '2')
    return sendError(res, next, error)
  }
}

// -------------------------------------------------------------------- pages

function pageParams(req, res) {
  const page = intParam(req.params.n)
  const rev = intParam(req.query.rev, null)
  const gen = intParam(req.query.gen, undefined)
  const w = intParam(req.query.w, 1200)
  const dark = req.query.dark === '1'
  if (
    !Number.isSafeInteger(page) ||
    page < 0 ||
    page > 100_000 ||
    Number.isNaN(rev) ||
    Number.isNaN(gen) ||
    !Number.isSafeInteger(w) ||
    w < 1 ||
    w > 4096 ||
    (req.query.dark !== undefined &&
      req.query.dark !== '0' &&
      req.query.dark !== '1')
  ) {
    res.sendStatus(400)
    return null
  }
  const format = req.query.format === 'png' ? 'png' : undefined
  // `discover=1`: also probe the exact page count after this page; `have`: etag of the image the client shows
  const discover = req.query.discover === '1' ? true : undefined
  const have =
    typeof req.query.have === 'string' &&
    /^[A-Za-z0-9_-]{1,32}$/.test(req.query.have)
      ? req.query.have
      : undefined
  return { page, rev, gen, w, dark, format, discover, have }
}

async function page(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const params = pageParams(req, res)
  if (!params) return
  const controller = new AbortController()
  // A client that went away cancels the page walk of this request (the signal cannot cross to clsi, so the
  // request carries an id and a separate `cancelRequest` call names it). Optional on older clsi versions.
  const requestId = randomUUID()
  req.on('close', () => {
    controller.abort()
    if (res.writableFinished) return
    try {
      const cancel = manager().cancelRequest
      if (typeof cancel === 'function')
        Promise.resolve(cancel(ids, { requestId })).catch(() => {})
    } catch {}
  })
  trace('web.page.recv', { page: params.page, rev: params.rev, w: params.w })
  try {
    const result = await manager().getPage(ids, { ...params, requestId })
    trace('web.page.managerDone', {
      page: params.page,
      bytes: result.bytes?.length,
    })
    res.once('finish', () => trace('web.page.finish', { page: params.page }))
    if (controller.signal.aborted) return
    const links = headerJson(result.links)
    res.status(200).set({
      'Content-Type': result.mime,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      'X-TP-Revision': String(result.revision),
      ...(result.generation != null
        ? { 'X-TP-Generation': String(result.generation) }
        : {}),
      ...(result.incarnation != null
        ? { 'X-TP-Incarnation': String(result.incarnation) }
        : {}),
      'X-TP-Bounds': headerJson(result.bounds),
      'X-TP-Page-Count': String(result.pageCount),
      'X-TP-Complete': result.complete ? '1' : '0',
      ...(result.etag ? { 'X-TP-Etag': result.etag } : {}),
      ...(result.unchanged ? { 'X-TP-Unchanged': '1' } : {}),
    })
    if (links.length <= MAX_LINKS_HEADER) res.set('X-TP-Links', links)
    else res.set('X-TP-Links-Truncated', '1')
    return res.end(Buffer.from(result.bytes))
  } catch (error) {
    if (controller.signal.aborted) return // nobody is listening
    return sendError(res, next, error)
  }
}

async function pageMeta(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const params = pageParams(req, res)
  if (!params) return
  try {
    const meta = await manager().getPageMeta(ids, {
      page: params.page,
      rev: params.rev ?? undefined,
      gen: params.gen,
    })
    res.set('Cache-Control', 'no-store')
    if (meta?.generation != null)
      res.set('X-TP-Generation', String(meta.generation))
    if (meta?.incarnation != null)
      res.set('X-TP-Incarnation', String(meta.incarnation))
    return res.json(meta)
  } catch (error) {
    return sendError(res, next, error)
  }
}

// ------------------------------------------------------------------ synctex

function jsonWithGeneration(res, result) {
  if (result?.generation != null)
    res.set('X-TP-Generation', String(result.generation))
  if (result?.incarnation != null)
    res.set('X-TP-Incarnation', String(result.incarnation))
  return res.json(result)
}

async function inverse(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const { rev, page, x, y, gen } = req.body ?? {}
  if (
    !Number.isSafeInteger(page) ||
    page < 0 ||
    page > 100_000 ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    (rev != null && !Number.isSafeInteger(rev)) ||
    (gen != null && !Number.isSafeInteger(gen))
  )
    return res.sendStatus(400)
  try {
    return jsonWithGeneration(
      res,
      await manager().inverse(ids, { rev, gen, page, x, y })
    )
  } catch (error) {
    return sendError(res, next, error)
  }
}

async function forward(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const { file, line, column, gen } = req.body ?? {}
  if (
    typeof file !== 'string' ||
    file.length > 1024 ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    (column != null && (!Number.isSafeInteger(column) || column < 0)) ||
    (gen != null && !Number.isSafeInteger(gen))
  )
    return res.sendStatus(400)
  try {
    return jsonWithGeneration(
      res,
      await manager().forward(ids, { file, line, column, gen })
    )
  } catch (error) {
    return sendError(res, next, error)
  }
}

// ------------------------------------------------------------ edit prewarming

async function prepare(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  const { doc, line, column, baseSeq } = req.body ?? {}
  if (
    typeof doc !== 'string' ||
    doc.length > 1024 ||
    !Number.isSafeInteger(line) ||
    line < 0 ||
    !Number.isSafeInteger(column) ||
    column < 0 ||
    (baseSeq != null && !Number.isSafeInteger(baseSeq))
  )
    return res.sendStatus(400)
  try {
    res.set('Cache-Control', 'no-store')
    return res.json(
      await manager().prepare(ids, { doc, line, column, baseSeq })
    )
  } catch (error) {
    return sendError(res, next, error)
  }
}

async function close(req, res, next) {
  if (!enabled(res)) return
  const ids = idsOf(req, res)
  if (!ids) return
  try {
    await manager().closeSession(ids)
    return res.sendStatus(204)
  } catch (error) {
    return next(error)
  }
}

export default {
  events,
  putFiles,
  edits,
  aux,
  page,
  pageMeta,
  inverse,
  forward,
  prepare,
  close,
  _collectProjectFiles: collectProjectFiles,
  _resetForTests() {
    subscriptions.clear()
    collections.clear()
    collectionEnds.clear()
    auxFlights.clear()
    auxRecent.clear()
    activeCollections = 0
  },
}
