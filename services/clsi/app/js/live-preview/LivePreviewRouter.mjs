// Internal API that web uses to drive the live preview engines (the wire
// format is documented in services/live-preview/VIEWER.md). Like the compile
// API it has no authentication: clsi is only reachable from web.
import express from 'express'
import logger from '@overleaf/logger'
import { contractVersion } from './LivePreviewManager.mjs'
import * as LivePreviewService from './LivePreviewService.mjs'

// A putFiles body can carry a whole project (50 MiB of files, base64 encoded).
const MAX_BODY = '100mb'
const MAX_SUBSCRIBE_BODY = '16kb'
const HEARTBEAT_MS = 15_000
const ID_KEYS = ['userId', 'projectId', 'sessionId']

// renderPreview and closePreview take one flat object, every other operation
// takes (ids, payload) and the manager method has the operation's name.
const FLAT_OPS = new Set(['renderPreview', 'closePreview'])
const PAYLOAD_OPS = new Set([
  'admitFiles',
  'checkSession',
  'putFiles',
  'applyEdits',
  'refreshAux',
  'getPage',
  'getPageMeta',
  'cancelRequest',
  'inverse',
  'forward',
  'prepare',
])
const IDS_OPS = new Set(['closeSession'])

const validIds = a =>
  Boolean(a) &&
  typeof a === 'object' &&
  ID_KEYS.every(
    k => typeof a[k] === 'string' && a[k].length > 0 && a[k].length <= 128
  )

const pickIds = a => ({
  userId: a.userId,
  projectId: a.projectId,
  sessionId: a.sessionId,
})

export const decode = (key, value) =>
  value && typeof value === 'object' && typeof value.$b64 === 'string'
    ? Buffer.from(value.$b64, 'base64')
    : value

export const encode = value => {
  if (Buffer.isBuffer(value)) return { $b64: value.toString('base64') }
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = encode(v)
    return out
  }
  return value
}

function errorBody(status, error, code, extra) {
  return {
    ok: false,
    status,
    error,
    ...(code ? { code } : {}),
    ...(extra ? { extra } : {}),
  }
}

function fail(res, status, message, code, extra) {
  return res.status(status).json(errorBody(status, message, code, extra))
}

function failed(res, error) {
  const status =
    Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
      ? error.status
      : 500
  if (status >= 500) logger.error({ err: error }, 'live preview request failed')
  return fail(
    res,
    status,
    error?.message ?? 'Preview failed',
    error?.code,
    error?.extra
  )
}

export function createLivePreviewRouter({
  getManager = LivePreviewService.getManager,
  isEnabled = LivePreviewService.isEnabled,
} = {}) {
  const router = express.Router()

  router.use((req, res, next) => {
    res.set('X-Live-Preview-Contract', String(contractVersion))
    if (!isEnabled()) {
      return fail(res, 503, 'Live preview is not enabled on clsi', 'disabled')
    }
    next()
  })

  router.post(
    '/rpc',
    express.json({ limit: MAX_BODY, reviver: decode }),
    async (req, res) => {
      try {
        const { op, args } = req.body ?? {}
        if (typeof op !== 'string') return fail(res, 400, 'Invalid operation')
        let ids, call
        if (FLAT_OPS.has(op)) {
          if (!validIds(args)) return fail(res, 400, 'Invalid preview request')
          if (
            op === 'renderPreview' &&
            (typeof args.source !== 'string' ||
              args.source.length > 1_000_000 ||
              !Number.isInteger(args.page) ||
              args.page < 0 ||
              args.page > 100_000)
          )
            return fail(res, 400, 'Invalid preview request')
          call = manager => manager[op](args)
        } else if (PAYLOAD_OPS.has(op) || IDS_OPS.has(op)) {
          if (!validIds(args?.ids))
            return fail(res, 400, 'Invalid preview request')
          ids = pickIds(args.ids)
          const { payload } = args
          if (PAYLOAD_OPS.has(op)) {
            if (
              !payload ||
              typeof payload !== 'object' ||
              Array.isArray(payload)
            )
              return fail(res, 400, 'Invalid preview request')
            call = manager => manager[op](ids, payload)
          } else {
            call = manager => manager[op](ids)
          }
          if (op === 'getPage' && typeof payload.requestId === 'string') {
            // web gave up on this request: stop the page walk
            res.on('close', () => {
              if (res.writableFinished) return
              getManager()
                .then(manager =>
                  manager.cancelRequest(ids, { requestId: payload.requestId })
                )
                .catch(() => {})
            })
          }
        } else {
          return fail(res, 400, 'Invalid operation')
        }
        const manager = await getManager()
        const value = await call(manager)
        res.json({ ok: true, value: encode(value ?? null) })
      } catch (error) {
        failed(res, error)
      }
    }
  )

  // Streams newline-delimited JSON: {"ok":true} once the subscription is
  // accepted, then {"event","data"} per engine event, and an empty line as
  // keep-alive. The subscription ends when the client disconnects.
  router.post(
    '/subscribe',
    express.json({ limit: MAX_SUBSCRIBE_BODY }),
    async (req, res) => {
      req.setTimeout(0)
      res.setTimeout(0)
      let closed = false
      let unsubscribe = null
      res.on('close', () => {
        closed = true
        clearInterval(heartbeat)
        unsubscribe?.()
      })
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write('\n')
      }, HEARTBEAT_MS)
      heartbeat.unref()
      try {
        const ids = req.body?.ids
        if (!validIds(ids)) {
          return fail(res, 400, 'Invalid preview request')
        }
        const pending = []
        let live = false
        const send = message =>
          res.write(JSON.stringify(encode(message)) + '\n')
        const emit = ({ event, data }) => {
          if (closed) return
          if (live) send({ event, data })
          else pending.push({ event, data })
        }
        const manager = await getManager()
        const stop = await manager.subscribe(pickIds(ids), emit)
        if (closed) return stop()
        unsubscribe = stop
        res.status(200).set({
          'Content-Type': 'application/x-ndjson',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        })
        send({ ok: true }) // accepted; replayed events follow
        live = true
        for (const e of pending) send(e)
        res.flush?.()
      } catch (error) {
        failed(res, error)
      }
    }
  )

  router.use((error, req, res, next) => {
    if (res.headersSent) return res.destroy()
    if (error?.type === 'entity.too.large')
      return fail(
        res,
        413,
        'The request body is too large',
        'request-too-large'
      )
    if (error?.type === 'entity.parse.failed' || error?.status === 400)
      return fail(res, 400, 'Invalid request')
    failed(res, error)
  })

  return router
}

export default createLivePreviewRouter
