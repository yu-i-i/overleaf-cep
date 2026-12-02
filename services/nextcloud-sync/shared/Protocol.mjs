import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  LimitedStream,
  SizeExceededError,
  WritableBuffer,
} from '@overleaf/stream-utils'

// Warning states other than conflicts, which have their own stored snapshot.
export const warningStates = [
  'inactive',
  'review',
  'folder-missing',
  'folder-exists',
  'folder-rename-conflict',
  'folder-name',
  'too-large',
  'too-many',
  'quota',
  'locked',
  'rate-limited',
  'listing',
  'listing-too-large',
  'folder',
]

export class SyncError extends Error {
  constructor(code, path) {
    super(code)
    this.code = code
    this.path = path
  }
}

// A reconnect preserves linkId but replaces credentialId. A claimed job must
// keep using the identity of the credentials it originally decrypted.
export function assertWorkerAccount(account, job, credentialId) {
  if (!account || account.linkId !== job.linkId ||
      account.server !== job.server || account.suspended)
    throw new SyncError('inactive')
  if (!credentialId || account.credentialId !== credentialId)
    throw new SyncError('changed')
  if (account.authError) throw new SyncError('auth')
}

// The released worker already acknowledges uncertainExports on any successful
// file checkpoint. Keep that on-disk name for both directions during upgrades.
export function uncertainTransferPaths(job) {
  return new Set([
    ...(job.uncertainExports || []),
    ...(job.uncertainImports || []), // also read records made with the initial import patch
  ])
}

export function safeSegment(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !/[/\\\u0000-\u001f\u007f]/.test(value)
  )
}

export function serverUrl(input) {
  const url = new URL(input)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  ) {
    throw new Error(
      'Nextcloud server must be the HTTPS base URL of the installation'
    )
  }
  return url.href.replace(/\/+$/, '')
}

// Configuration is administrator-controlled. Preserve order for the default.
export function allowedServers(value) {
  const servers = (value ?? '')
    .split(',')
    .map((server) => server.trim())
    .filter(Boolean)
    .map(serverUrl)
  if (!servers.length)
    throw new Error(
      'NEXTCLOUD_SYNC_SERVERS must contain at least one HTTPS server URL'
    )
  return [...new Set(servers)]
}

// Only the first DNS label may contain a single-character wildcard. Parse the
// pattern before using URL, which would otherwise interpret '?' as a query.
function grantedServerPattern(input) {
  const invalid = () => new Error(
    'Invalid NEXTCLOUD_SYNC_GRANTED_SERVERS URL or hostname pattern'
  )
  if (!input.includes('?')) return serverUrl(input)
  const match = input.trim().match(
    /^https:\/\/([a-z0-9?-]+)(\.[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::[0-9]+)?(?:\/[^?#\\\s]*)?$/i
  )
  if (!match || !match[1].includes('?')) throw invalid()
  const label = match[1].toLowerCase()
  const suffix = match[2].toLowerCase()
  const hostname = label + suffix
  if (
    hostname.length > 253 ||
    hostname.split('.').some(part =>
      part.length > 63 || part.startsWith('-') || part.endsWith('-')
    )
  ) throw invalid()
  const example = label.replace(/\?/g, 'a')
  const normalized = serverUrl(input.trim().replace(/\?/g, 'a'))
  if (new URL(normalized).hostname !== example + suffix) throw invalid()
  return 'https://' + label + normalized.slice('https://'.length + example.length)
}

// Compile once at startup. Strings and regexes can both be used in MongoDB $in.
function compileGrant(pattern) {
  if (!pattern.includes('?')) return pattern
  const source = pattern.split('?')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[a-z0-9]')
  return new RegExp('^' + source + '(?![\\s\\S])')
}

export function serverConfiguration(configured, granted) {
  const servers = allowedServers(configured)
  const mapping = granted?.trim() ? JSON.parse(granted) : {}
  const invalid = () => new Error(
    'NEXTCLOUD_SYNC_GRANTED_SERVERS must map configured HTTPS servers to arrays of HTTPS server URLs'
  )
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))
    throw invalid()
  const grantedServers = {}
  const connections = new Map(servers.map(server => [server, server]))
  for (const [gateway, destinations] of Object.entries(mapping)) {
    const loginServer = serverUrl(gateway)
    if (
      !servers.includes(loginServer) ||
      Object.hasOwn(grantedServers, loginServer) ||
      !Array.isArray(destinations) ||
      destinations.some(server => typeof server !== 'string')
    ) throw invalid()
    grantedServers[loginServer] = [...new Set(destinations.map(input => {
      const pattern = grantedServerPattern(input)
      if (!connections.has(pattern)) connections.set(pattern, compileGrant(pattern))
      return connections.get(pattern)
    }))]
  }
  return { servers, grantedServers, connectionServers: [...connections.values()] }
}

// A destination permitted for another gateway does not authorize this account.
export function isAllowedServer(config, server, loginServer = server) {
  if (typeof server !== 'string' || !config.servers.includes(loginServer))
    return false
  return server === loginServer || (config.grantedServers[loginServer] ?? []).some(
    grant => typeof grant === 'string' ? grant === server : grant.test(server)
  )
}

export function isAllowedAccount(config, account) {
  return Boolean(account && isAllowedServer(config, account.server, account.loginServer))
}

// Names are display-only and follow the order of the normalized server list.
export function serverNames(servers, value) {
  const names = (value ?? '').split(',').map((name) => name.trim())
  return Object.fromEntries(
    servers.flatMap((server, index) =>
      names[index] ? [[server, names[index]]] : []
    )
  )
}

export function syncIntervalMs(value) {
  const seconds = Number(value)
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) {
    throw new Error(
      'NEXTCLOUD_SYNC_INTERVAL_SECONDS must be a whole number between 1 and 86400'
    )
  }
  return seconds * 1000
}

export async function readBytes(stream, limit) {
  const buffer = new WritableBuffer()
  try {
    await pipeline(
      Readable.from(stream, { objectMode: false }),
      new LimitedStream(limit),
      buffer
    )
  } catch (err) {
    if (err instanceof SizeExceededError) throw new SyncError('too-large')
    throw err
  }
  return buffer.contents()
}
