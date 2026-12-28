// Identical copies: services/clsi/app/js/live-preview/ and services/web/modules/live-preview/app/src/ (web labels its traces "web", clsi "clsi").
// Opt-in latency tracing (LIVE_PREVIEW_TRACE=1). Privacy rules:
//  - Only allowlisted telemetry is written: numbers, booleans and short enum-like tokens under known
//    keys. Arguments, document text, paths and error messages never reach the file. Unknown keys and
//    everything else are dropped, not escaped.
//  - The destination is private. It is a directory created with mode 0700 (LIVE_PREVIEW_TRACE_DIR, default a
//    per-user directory under the OS temp dir) that must be owned by this process and not accessible to
//    others. Files are created exclusively (`wx`) with mode 0600 and a random, non-predictable suffix.
//  - Retention is bounded. A file is rotated at LIVE_PREVIEW_TRACE_MAX_BYTES (default 8 MiB), and only the
//    newest LIVE_PREVIEW_TRACE_KEEP files (default 5) of a label are kept.
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'

const NUMERIC_KEYS = new Set([
  'n',
  'files',
  'peakBytes',
  'rev',
  'seq',
  'page',
  'bytes',
  'id',
  'w',
  'exportMs',
  'generation',
  'ms',
  'count',
  'args',
])
const ENUM_KEYS = new Set(['verb', 'name', 'event', 'mime'])
const ENUM_VALUE = /^[A-Za-z0-9._:-]{1,40}$/
const EVENT_NAME = /^[a-z][A-Za-z0-9.]{0,48}$/
const LABEL = /^[a-z][a-z0-9-]{0,20}$/

export function sanitizeTraceFields(fields) {
  const out = {}
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (NUMERIC_KEYS.has(key)) {
      if (typeof value === 'boolean' || Number.isFinite(value)) out[key] = value
    } else if (ENUM_KEYS.has(key)) {
      if (typeof value === 'string' && ENUM_VALUE.test(value)) out[key] = value
    }
  }
  return out
}

export const traceEnabled = () => process.env.LIVE_PREVIEW_TRACE === '1'

const positive = (value, fallback) => {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

const sinks = new Map() // `${dir}\0${label}` -> {fd, bytes, dir, label}

function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    return false
  if (stat.mode & 0o077) {
    chmodSync(dir, 0o700)
    stat = lstatSync(dir)
    if (stat.mode & 0o077) return false
  }
  return true
}

function prune(dir, label, keep) {
  const mine = readdirSync(dir)
    .filter(name => name.startsWith(`${label}-`) && name.endsWith('.jsonl'))
    .sort()
  for (const name of mine.slice(0, Math.max(0, mine.length - keep)))
    try {
      unlinkSync(path.join(dir, name))
    } catch {}
}

function openSink(dir, label) {
  if (!privateDir(dir)) return null
  const name = `${label}-${String(Date.now()).padStart(15, '0')}-${randomBytes(8).toString('hex')}.jsonl`
  const fd = openSync(path.join(dir, name), 'wx', 0o600)
  prune(dir, label, positive(process.env.LIVE_PREVIEW_TRACE_KEEP, 5))
  return { fd, bytes: 0, dir, label }
}

export function trace(label, ev, fields) {
  if (!traceEnabled() || !LABEL.test(label) || !EVENT_NAME.test(ev)) return
  try {
    const dir =
      process.env.LIVE_PREVIEW_TRACE_DIR ||
      path.join(tmpdir(), `live-preview-trace-${process.getuid?.() ?? 'user'}`)
    const id = `${dir}\0${label}`
    let sink = sinks.get(id)
    const line =
      JSON.stringify({
        t: performance.timeOrigin + performance.now(),
        ev,
        ...sanitizeTraceFields(fields),
      }) + '\n'
    const max = positive(
      process.env.LIVE_PREVIEW_TRACE_MAX_BYTES,
      8 * 1024 * 1024
    )
    if (sink && sink.bytes + line.length > max) {
      closeSync(sink.fd)
      sinks.delete(id)
      sink = undefined
    }
    if (!sink) {
      sink = openSink(dir, label)
      if (!sink) return
      sinks.set(id, sink)
    }
    sink.bytes += writeSync(sink.fd, line)
  } catch {}
}

/** Close all trace files (tests, shutdown). */
export function closeTraces() {
  for (const sink of sinks.values())
    try {
      closeSync(sink.fd)
    } catch {}
  sinks.clear()
}
