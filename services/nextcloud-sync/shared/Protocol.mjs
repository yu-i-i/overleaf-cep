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
