import { SyncError } from './Protocol.mjs'

export function remainingImportTime(deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new SyncError('timeout')
  return remaining
}

export function isImportTimeout(err) {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError'
}

export class DavError extends Error {
  constructor(status, method, retryAfter) {
    super('Nextcloud returned HTTP ' + status + ' for ' + method)
    this.status = status
    this.method = method
    this.retryAfter = retryAfter
  }
}

// Retry-After is either delta-seconds or an HTTP date. Never schedule an
// immediate retry on malformed, expired or missing headers.
export function rateLimitDelay(retryAfter, now = Date.now()) {
  const fallback = 60_000
  if (typeof retryAfter !== 'string') return fallback
  const value = retryAfter.trim()
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  if (!Number.isSafeInteger(delay) || delay < 0 || now + delay > 8.64e15)
    return fallback
  return Math.max(1000, delay)
}

export function signalWithTimeout(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export async function request(url, options, accepted) {
  const response = await fetch(url, {
    ...options,
    headers: { 'User-Agent': 'Overleaf CE+ Nextcloud Sync', ...options.headers },
    redirect: 'error',
    signal: signalWithTimeout(options.signal, 60_000),
  })
  if (!accepted.includes(response.status)) {
    await response.body?.cancel()
    throw new DavError(
      response.status, options.method || 'GET', response.headers.get('retry-after')
    )
  }
  return response
}

export function headersFor({ loginName, appPassword }) {
  return {
    Authorization:
      'Basic ' + Buffer.from(loginName + ':' + appPassword).toString('base64'),
  }
}
