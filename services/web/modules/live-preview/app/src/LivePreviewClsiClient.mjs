// The live preview engines run in clsi, which owns the Docker access. This
// module offers the manager interface that the controllers use and forwards
// every call to clsi's internal /live-preview API (wire format: VIEWER.md,
// "Web to clsi API"). Buffers travel as {"$b64": ...}; `subscribe` reads a
// stream of newline-delimited JSON events.
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'

// Contract version 3 adds cancelRequest (VIEWER.md). clsi reports its own version in the
// X-Live-Preview-Contract header, and a lower one is refused as `clsi-incompatible`.
export const contractVersion = 3

const DEFAULT_TIMEOUT_MS = 95_000
const SUBSCRIBE_TIMEOUT_MS = 30_000
const CONTRACT_HEADER = 'x-live-preview-contract'

// Same encoding as clsi's LivePreviewRouter.
const encode = value => {
  if (Buffer.isBuffer(value)) return { $b64: value.toString('base64') }
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = encode(v)
    return out
  }
  return value
}
const decode = (key, value) =>
  value && typeof value === 'object' && typeof value.$b64 === 'string'
    ? Buffer.from(value.$b64, 'base64')
    : value

const url = path => `${Settings.apis.clsi.url}/live-preview/${path}`

const failure = (r, fallbackStatus = 500) =>
  Object.assign(new Error(r.error || 'Preview failed'), {
    status: r.status || fallbackStatus,
    code: r.code,
    extra: r.extra,
  })
const unavailable = cause =>
  Object.assign(new Error('Live preview service unavailable'), {
    cause,
    status: 503,
  })
const timedOut = () =>
  Object.assign(new Error('Live preview service timed out'), { status: 504 })
const incompatible = () =>
  Object.assign(
    new Error('The live preview service is too old for this server'),
    {
      status: 503,
      code: 'clsi-incompatible',
    }
  )

const supportsContract = response =>
  Number(response.headers.get(CONTRACT_HEADER)) >= contractVersion

function parseJson(text, response) {
  try {
    return JSON.parse(text, decode)
  } catch {
    throw unavailable(new Error(`Unexpected reply (HTTP ${response.status})`))
  }
}

function parseReply(text, response) {
  const reply = parseJson(text, response)
  if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean')
    throw unavailable(new Error(`Unexpected reply (HTTP ${response.status})`))
  return reply
}

async function call(op, args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    controller.abort()
  }, timeoutMs)
  try {
    const response = await fetch(url('rpc'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, args: encode(args) }),
      signal: controller.signal,
    })
    const text = await response.text()
    if (!supportsContract(response)) throw incompatible()
    const reply = parseReply(text, response)
    if (!reply.ok) throw failure(reply, response.status)
    return reply.value
  } catch (error) {
    if (expired) throw timedOut()
    if (error?.status) throw error
    throw unavailable(error)
  } finally {
    clearTimeout(timer)
  }
}

export const renderPreview = args => call('renderPreview', args)
export const closePreview = args => call('closePreview', args)
export const admitFiles = ids => call('admitFiles', { ids, payload: {} })
export const checkSession = (ids, options) =>
  call('checkSession', { ids, payload: options ?? {} })
export const putFiles = (ids, payload) =>
  call('putFiles', { ids, payload }, { timeoutMs: 120_000 })
export const applyEdits = (ids, payload) => call('applyEdits', { ids, payload })
export const refreshAux = (ids, payload) => call('refreshAux', { ids, payload })
export const getPage = (ids, payload) => call('getPage', { ids, payload })
export const getPageMeta = (ids, payload) =>
  call('getPageMeta', { ids, payload })
// The HTTP request of a page was aborted ({requestId}): best effort, short timeout.
export const cancelRequest = (ids, payload) =>
  call('cancelRequest', { ids, payload }, { timeoutMs: 5000 })
export const inverse = (ids, payload) => call('inverse', { ids, payload })
export const forward = (ids, payload) => call('forward', { ids, payload })
export const prepare = (ids, payload) => call('prepare', { ids, payload })
export const closeSession = ids => call('closeSession', { ids })

/**
 * Resolves to an unsubscribe function once clsi accepted the subscription. A stream that ends later
 * without an unsubscribe is reported as `closed {reason: 'clsi-lost'}`.
 */
export function subscribe(ids, onEvent) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController()
    let accepted = false
    let done = false
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      controller.abort()
    }, SUBSCRIBE_TIMEOUT_MS)
    const unsubscribe = () => {
      done = true
      controller.abort()
    }
    const deliver = message => {
      try {
        onEvent(message)
      } catch (err) {
        logger.warn({ err }, 'live preview event handler failed')
      }
    }

    async function run() {
      const response = await fetch(url('subscribe'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
        signal: controller.signal,
      })
      if (!supportsContract(response)) {
        controller.abort()
        throw incompatible()
      }
      if (!response.ok) {
        throw failure(
          parseReply(await response.text(), response),
          response.status
        )
      }
      const decoder = new TextDecoder()
      let buffer = ''
      const handle = line => {
        if (!line.trim()) return // keep-alive
        if (!accepted) {
          const message = parseReply(line, response)
          if (!message.ok) throw failure(message, response.status)
          accepted = true
          clearTimeout(timer)
          resolve(unsubscribe)
        } else if (!done) {
          deliver(parseJson(line, response))
        }
      }
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const line = buffer.slice(0, i)
          buffer = buffer.slice(i + 1)
          handle(line)
        }
      }
    }

    const lost = error => {
      clearTimeout(timer)
      if (!accepted) {
        if (expired) return reject(timedOut())
        return reject(error?.status ? error : unavailable(error))
      }
      if (!done) {
        done = true
        deliver({ event: 'closed', data: { reason: 'clsi-lost' } })
      }
    }
    run().then(() => lost(), lost)
  })
}
