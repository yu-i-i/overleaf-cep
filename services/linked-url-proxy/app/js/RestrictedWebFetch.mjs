import dns from 'node:dns/promises'
import ipaddr from 'ipaddr.js'
import { Agent, fetch } from 'undici'

const MAX_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 5
const textType = /^(text\/[^;]+|application\/(?:[\w.+-]+\+)?(?:json|xml))$/i
const redirects = new Set([301, 302, 303, 307, 308])

function failure(status, message) {
  return Object.assign(new Error(message), { status })
}

export function publicWebUrl(value, allowedHosts = []) {
  if (typeof value !== 'string' || value.length > 4096) throw failure(400, 'Invalid web URL')
  let url
  try { url = new URL(value) } catch { throw failure(400, 'Invalid web URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw failure(403, 'Only public HTTP(S) URLs on default ports are allowed')
  }
  const hostname = url.hostname.replace(/\.$/, '').toLowerCase()
  if (allowedHosts.length && !allowedHosts.some(host => hostname === host || hostname.endsWith('.' + host))) {
    throw failure(403, 'Web host is not allowed')
  }
  url.hash = ''
  return url
}

export function publicAddress(value, blockedNetworks = []) {
  try {
    let address = ipaddr.parse(value)
    if (address.kind() === 'ipv6' && address.isIPv4MappedAddress()) address = address.toIPv4Address()
    if (address.range() !== 'unicast') return false
    if (address.kind() === 'ipv6' && (!address.match(ipaddr.parseCIDR('2000::/3')) ||
      ['2001::/23', '2002::/16', '3fff::/20'].some(net => address.match(ipaddr.parseCIDR(net))))) return false
    // Additional non-global IPv4 assignments, independently of ipaddr's version.
    if (address.kind() === 'ipv4' && ['192.0.0.0/24', '192.88.99.0/24', '198.18.0.0/15'].some(net => address.match(ipaddr.parseCIDR(net)))) return false
    return !blockedNetworks.some(net => {
      const parsed = ipaddr.parseCIDR(net)
      return address.kind() === parsed[0].kind() && address.match(parsed)
    })
  } catch { return false } // invalid administrator CIDRs fail closed
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

export async function resolvePublicAddress(url, blockedNetworks, signal, lookup = dns.lookup) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const records = await abortable(lookup(hostname, { all: true }), signal)
  signal.throwIfAborted()
  if (!records.length || records.some(({ address }) => !publicAddress(address, blockedNetworks))) throw failure(403, 'Non-public or blocked address')
  return records[0]
}

export function pinnedLookup(record) {
  return (_hostname, options, callback) => {
    // Node's autoSelectFamily asks for an array. Preserve IPv6 families too.
    if (options?.all) callback(null, [record])
    else callback(null, record.address, record.family)
  }
}

export async function readWebBody(response, signal, maxBytes = MAX_BYTES) {
  const size = Number(response.headers.get('content-length'))
  if (size > maxBytes) throw failure(413, 'Web page is too large')
  if (!response.body) throw failure(422, 'Missing web page body')
  const reader = response.body.getReader()
  const chunks = []
  let bytes = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await abortable(reader.read(), signal)
      if (done) return Buffer.concat(chunks, bytes)
      bytes += value.byteLength
      if (bytes > maxBytes) throw failure(413, 'Web page is too large')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Separate from the linked-file route: allowedResources never bypasses these
// checks. Every redirect uses a newly validated and pinned address.
export async function fetchPublicPage(value, { signal, blockedNetworks = [], allowedHosts = [], lookup, fetchPage = fetch, createAgent = options => new Agent(options) }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
  let url = publicWebUrl(value, allowedHosts)
  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    deadline.throwIfAborted()
    const address = await resolvePublicAddress(url, blockedNetworks, deadline, lookup)
    const agent = createAgent({ connect: { lookup: pinnedLookup(address) } })
    let response
    try {
      response = await fetchPage(url.href, { dispatcher: agent, signal: deadline, redirect: 'manual', headers: { Accept: 'text/html, text/plain, application/json, application/xml, application/xhtml+xml', 'User-Agent': 'Overleaf Extended CE web reader' } })
      if (redirects.has(response.status)) {
        const location = response.headers.get('location')
        if (!location) throw failure(422, 'Invalid web redirect')
        url = publicWebUrl(new URL(location, url).href, allowedHosts)
        continue
      }
      if (!response.ok) throw failure(422, `Web page returned HTTP ${response.status}`)
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
      if (!textType.test(contentType)) throw failure(415, 'Only text web pages are supported')
      return { url: url.href, contentType, body: await readWebBody(response, deadline) }
    } finally {
      await response?.body?.cancel().catch(() => {})
      await agent.destroy().catch(() => {})
    }
  }
  throw failure(422, 'Too many web redirects')
}

export function restrictedWebFetch({ blockedNetworks, allowedHosts = [] }) {
  return async (req, res) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    res.once('close', abort)
    try {
      const { url, contentType, body } = await fetchPublicPage(req.body?.url, { signal: controller.signal, blockedNetworks, allowedHosts })
      if (controller.signal.aborted) return
      // Return text as inert JSON, never executable HTML from the proxy origin.
      res.setHeader('Cache-Control', 'no-store')
      res.json({ url, contentType, content: body.toString('utf8') })
    } catch (error) {
      if (!controller.signal.aborted) res.status(error.status || (error.name === 'TimeoutError' ? 504 : 502)).json({ error: error.status ? error.message : 'Web page retrieval failed' })
    } finally {
      res.off('close', abort)
    }
  }
}
