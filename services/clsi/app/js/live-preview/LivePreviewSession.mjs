// One long-lived TeXpresso engine container per (user, project) live-preview
// session. See services/live-preview/VIEWER.md (section 2) for the contract.
//
// Layout inside the container: the project is a per-session volume mounted
// read-only at /proj (images must exist as real files: the display-list renderer
// re-opens them from disk). Text documents are additionally pushed into the
// engine VFS with `open` and edited with `change-range`; the VFS has priority
// over the disk. The engine runs `texpresso -headless -json -stream -texlive
// /proj/<root>`.
import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import { PassThrough } from 'node:stream'
import { trace as traceTo, traceEnabled } from './LivePreviewTrace.mjs'
import { PreviewProtocolReader, fnv1a32 } from './LivePreviewProtocol.mjs'
import { TexLog, extractTexError } from './LivePreviewTexLog.mjs'

export const MOUNT = '/proj'
export const LIMITS = {
  totalBytes: 50 * 1024 * 1024,
  fileBytes: 20 * 1024 * 1024,
  files: 500,
  editsPerBatch: 1000,
  editTextBytes: 1024 * 1024,
  // Limits on the texts of one batch, on bytes queued in the session, and on the "work" one batch may cost
  // (characters copied or scanned, plus a share of the line-array shifts).
  batchTextBytes: 4 * 1024 * 1024,
  queuedEditBytes: 8 * 1024 * 1024,
  batchWork: 64 * 1024 * 1024,
  // serialized bytes written to the engine's stdin and not yet flushed (see _writeLine / _reserve)
  engineStdinBytes: 32 * 1024 * 1024,
  // Hard cap for one serialized engine command (a doc of `fileBytes` can grow to several times its size when escaped).
  engineCommandBytes: 64 * 1024 * 1024,
  maxPage: 100_000,
  maxWidth: 4096,
  linksPerPage: 4096,
}
// Edit prewarming (`preview-prepare`, see VIEWER.md): the engine replays to a checkpoint just before the
// caret, so the first key after a caret jump does not pay for a cold replay.
const PREPARE_BUCKET_BYTES = 64
const PREPARE_CACHE_SIZE = 16
const PREPARE_WATCHDOG_MS = 5000
const RESTORE_RENDER_WIDTH = 256
const PREPARE_STATUSES = new Set(['ready', 'cached', 'skipped', 'cancelled'])
// Page count probing (`_discover`) runs only after the last edit of a burst, not after every revision.
const IDLE_DISCOVERY_MS = 1500
const VECTOR_LIMIT = 200_000
// If a write to the engine's stdin has not completed after this long, the engine has stopped reading. It is
// marked broken and restarted (OVERLEAF_TEXPRESSO_STDIN_TIMEOUT_MS).
const STDIN_TIMEOUT_MS = Number(
  process.env.OVERLEAF_TEXPRESSO_STDIN_TIMEOUT_MS || 10_000
)
const MAX_REQUEST_ID = 128
const MAX_EARLY_CANCELS = 256
const LABEL = 'cep.live-preview'
const HASH = /^[0-9a-f]{8}$/
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

// Opt-in latency tracing (LIVE_PREVIEW_TRACE=1). See LivePreviewTrace.mjs.
const trace = (ev, fields) => traceTo('clsi', ev, fields)

export class PreviewError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code)
    this.status = status
    this.code = code
    this.extra = extra
    // seconds until a retry can succeed (429 only), sent as Retry-After
    if (Number.isFinite(extra.retryAfter)) this.retryAfter = extra.retryAfter
  }
}

const AUX_EXTENSIONS = ['bbl', 'aux']
const AUX_BYTES = 5 * 1024 * 1024

/** `dir/stem` of a root document path: the prefix of its .bbl/.aux names. */
function auxBase(root) {
  return root.replace(/\.[^./]*$/, '')
}

/** Replace [from, to] (line, UTF-16 column) in text; out-of-range positions clamp. */
export function applyRange(text, from, to, replacement) {
  const offsetOf = ([line, column]) => {
    let start = 0
    for (let i = 0; i < line; i++) {
      const next = text.indexOf('\n', start)
      if (next < 0) return text.length
      start = next + 1
    }
    const end = text.indexOf('\n', start)
    return Math.min(start + column, end < 0 ? text.length : end)
  }
  const a = offsetOf(from)
  const b = Math.max(a, offsetOf(to))
  return text.slice(0, a) + replacement + text.slice(b)
}

const noop = () => {}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** UTF-8 byte offset of [line, UTF-16 column] in text (positions past the end clamp like applyRange). */
export function utf8OffsetOf(text, line, column) {
  let start = 0
  for (let i = 0; i < line; i++) {
    const next = text.indexOf('\n', start)
    if (next < 0) return Buffer.byteLength(text)
    start = next + 1
  }
  const end = text.indexOf('\n', start)
  const index = Math.min(start + column, end < 0 ? text.length : end)
  return Buffer.byteLength(text.slice(0, index))
}

/**
 * A document as an array of lines (split at '\n' like the engine and `applyRange`) with its UTF-8 size: edits
 * touch only the lines they cover, positions are checked, never clamped.
 */
export class DocModel {
  constructor(text) {
    this.lines = text.split('\n')
    this.bytes = Buffer.byteLength(text)
    this.origBytes = this.bytes
    this._text = text
    this._hash = null
  }

  /** FNV-1a content hash of the text (see fnv1a32), cached per model. */
  hash() {
    this._hash ??= fnv1a32(this.text)
    return this._hash
  }

  get text() {
    if (this._text === null) this._text = this.lines.join('\n')
    return this._text
  }

  /**
   * Apply `edits` ([{from, to, text}], sequential) to a copy of the lines. `limit(bytes)` throws when the
   * resulting size of the document (or project) is not allowed. Returns the new model; this one is untouched.
   */
  applied(edits, { limit, workBudget = LIMITS.batchWork } = {}) {
    let lines = this.lines.slice()
    let bytes = this.bytes
    let work = lines.length >> 5
    const spend = n => {
      work += n
      if (work > workBudget)
        throw new PreviewError(
          413,
          'edits-too-expensive',
          'Edit batch is too large'
        )
    }
    for (const { from, to, text } of edits) {
      const [l1, c1] = from
      const [l2, c2] = to
      if (l2 >= lines.length)
        throw new PreviewError(
          400,
          'bad-position',
          'Edit position is outside the document'
        )
      const a = lines[l1]
      const b = lines[l2]
      if (c1 > a.length || c2 > b.length)
        throw new PreviewError(
          400,
          'bad-position',
          'Edit position is outside the document'
        )
      let removed
      let removedBytes
      if (l1 === l2) {
        removed = c2 - c1
        removedBytes = Buffer.byteLength(a.slice(c1, c2))
      } else {
        removed = a.length - c1 + c2
        removedBytes =
          Buffer.byteLength(a.slice(c1)) +
          Buffer.byteLength(b.slice(0, c2)) +
          (l2 - l1)
        for (let i = l1 + 1; i < l2; i++) {
          removed += lines[i].length
          removedBytes += Buffer.byteLength(lines[i])
        }
      }
      spend(1 + text.length + removed + a.length + b.length)
      bytes += Buffer.byteLength(text) - removedBytes
      limit?.(bytes)
      const head = a.slice(0, c1)
      const tail = b.slice(c2)
      const inserted = text.includes('\n')
        ? (head + text + tail).split('\n')
        : [head + text + tail]
      if (inserted.length === l2 - l1 + 1) {
        for (let i = 0; i < inserted.length; i++) lines[l1 + i] = inserted[i]
      } else {
        spend((lines.length - l2) >> 5)
        if (inserted.length <= 1000) lines.splice(l1, l2 - l1 + 1, ...inserted)
        else lines = lines.slice(0, l1).concat(inserted, lines.slice(l2 + 1))
      }
    }
    const next = Object.create(DocModel.prototype)
    next.lines = lines
    next.bytes = bytes
    next.origBytes = this.origBytes
    next._text = null
    next._hash = null
    return next
  }
}

/** Identifies the displayed content of a page response (image bytes, size and links). */
export function pageEtag({ bytes, bounds, links, mime }) {
  return crypto
    .createHash('sha1')
    .update(mime)
    .update('\0')
    .update(JSON.stringify([bounds, links]))
    .update('\0')
    .update(bytes)
    .digest('base64url')
    .slice(0, 22)
}

// ------------------------------------------------------------ engine resources

/**
 * Reads one numeric setting. Unset or blank gives `fallback`. A value that is not a plain non-negative
 * number (or not a whole number when `integer`) is logged and replaced by `fallback`, because
 * Number('') and Number(' ') are 0 and would switch a limit off by accident.
 * `zero` says what 0 means: 'off' (accepted, the limit is disabled), 'default' (use `fallback`) or
 * 'invalid' (rejected, since a zero cap would mean no memory at all).
 */
export const envSetting = (
  env,
  name,
  fallback,
  { integer = true, zero = 'off', log = console.warn } = {}
) => {
  const raw = env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '')
    return fallback
  const text = String(raw).trim()
  const valid = integer ? /^\d+$/.test(text) : /^\d+(\.\d+)?$/.test(text)
  const value = valid ? Number(text) : NaN
  if (
    !Number.isFinite(value) ||
    value > Number.MAX_SAFE_INTEGER ||
    (value === 0 && zero === 'invalid')
  ) {
    log(
      `live-preview: ignoring invalid ${name}=${JSON.stringify(text)}, using ${fallback}`
    )
    return fallback
  }
  if (value === 0 && zero === 'default') return fallback
  return value
}

/**
 * Engine container limits, read from the environment of the process that creates the containers. Unset or
 * blank values mean the default. Anything else must be a plain non-negative number, or it is logged and
 * ignored in favour of the default.
 *
 *  OVERLEAF_TEXPRESSO_PIDS_LIMIT  default 8192, whole number, 0 = unlimited. TeXpresso forks one checkpoint
 *      process per typeset page position and edit, so a long document needs thousands of pids. Much lower
 *      limits froze the preview or aborted large documents, while 8192 (the memory limit still applies) still
 *      stops a fork bomb from untrusted TeX within a fraction of a second.
 *  OVERLEAF_TEXPRESSO_MEMORY_MB   default 1024 (the pids above need room). Positive whole number.
 *      0 is invalid (there is no "unlimited memory") and gives the default.
 *  OVERLEAF_TEXPRESSO_CPUS        default 4, may be fractional, 0 = unlimited. A hard quota is a cliff: with
 *      1 CPU the median edit latency rose several times over, while 4 CPUs behaved like unlimited.
 *  OVERLEAF_TEXPRESSO_CPU_SHARES  default 2048 (twice the Docker default of 1024), whole number,
 *      0 = leave the runtime default. Under contention, previews win against compiles and other containers.
 *  OVERLEAF_TEXPRESSO_CPU_FALLBACK  default on. Set to 0 to fail instead of starting engines without CPU
 *      quota/weight when the runtime reports an unsupported CPU controller.
 */
export function engineResources(env = process.env, log = console.warn) {
  return {
    pidsLimit: envSetting(env, 'OVERLEAF_TEXPRESSO_PIDS_LIMIT', 8192, { log }),
    memoryBytes:
      envSetting(env, 'OVERLEAF_TEXPRESSO_MEMORY_MB', 1024, {
        zero: 'invalid',
        log,
      }) *
      1024 *
      1024,
    cpus: envSetting(env, 'OVERLEAF_TEXPRESSO_CPUS', 4, {
      integer: false,
      log,
    }),
    cpuShares: envSetting(env, 'OVERLEAF_TEXPRESSO_CPU_SHARES', 2048, { log }),
    cpuFallback: !/^(0|false|no|off)$/i.test(
      String(env.OVERLEAF_TEXPRESSO_CPU_FALLBACK ?? '').trim()
    ),
  }
}

// Runtime error messages (as worded by crun, runc, podman and docker) saying that this host cannot apply a CPU
// quota or weight, because the cgroup cpu controller is not delegated or not mounted. Any other error (a
// transient cgroup error, a missing image, a full disk) is NOT a reason to run without limits.
const CPU_UNSUPPORTED = [
  /\bcpu controller\b[^\n]{0,80}\b(?:not (?:available|enabled|delegated|supported|mounted)|unavailable|disabled)/i,
  /\b(?:requested )?cgroup controller\s+[`'"]?cpu[`'"]?\s+(?:is\s+)?(?:not (?:available|enabled|delegated)|unavailable)/i,
  /\bcontroller\s+[`'"]?cpu[`'"]?\s+(?:is\s+)?(?:not (?:available|enabled|delegated|supported)|unavailable)/i,
  /your kernel does not support (?:cpu cfs|cgroup cpu|cpu shares|cpu cgroup)/i,
  /nanocpus can not be set/i,
  /cpu (?:cfs )?(?:period|quota)[^\n]{0,60}not (?:supported|available)/i,
  /cpu\.(?:weight|max)[^\n]{0,120}(?:no such file or directory|permission denied|read-only file system)/i,
]
export const isCpuUnsupportedError = error =>
  CPU_UNSUPPORTED.some(pattern => pattern.test(String(error?.message ?? error)))

// Maps a runtime (docker client object) to the time until which it is known to lack CPU controllers. The entry
// expires so that a host that gained the controller is probed again. Only an unsupported-controller error sets it.
const CPU_UNSUPPORTED_TTL_MS = 10 * 60 * 1000
let cpuUnsupportedRuntimes = new WeakMap()

/** HostConfig fields for the limits. With `cpu` false the CPU fields are left out (rootless without cpu delegation). */
export function resourceHostConfig(resources, { cpu = true } = {}) {
  const host = {
    Memory: resources.memoryBytes,
    MemorySwap: resources.memoryBytes,
    PidsLimit: resources.pidsLimit > 0 ? Math.round(resources.pidsLimit) : -1,
  }
  if (cpu && resources.cpus > 0)
    host.NanoCpus = Math.round(resources.cpus * 1e9)
  if (cpu && resources.cpuShares > 0)
    host.CpuShares = Math.round(resources.cpuShares)
  return host
}

/**
 * Runs `create(cpu)`. If the `runtime` reports that it cannot apply the CPU options (known messages only),
 * that is remembered for this runtime for a while, logged, and `create` is retried without CPU options.
 * Other errors propagate.
 */
export async function withCpuFallback(
  resources,
  create,
  log = console.warn,
  runtime = withCpuFallback
) {
  const wantsCpu = resources.cpus > 0 || resources.cpuShares > 0
  if (!wantsCpu) return create(false)
  const until = cpuUnsupportedRuntimes.get(runtime)
  if (resources.cpuFallback !== false && until && until > Date.now())
    return create(false)
  try {
    return await create(true)
  } catch (error) {
    if (resources.cpuFallback === false || !isCpuUnsupportedError(error))
      throw error
    cpuUnsupportedRuntimes.set(runtime, Date.now() + CPU_UNSUPPORTED_TTL_MS)
    log(
      `live-preview: container runtime rejected CPU limits, unsupported controller (${String(error?.message ?? error).slice(0, 200)}); running engines without CPU quota/weight`
    )
    return create(false)
  }
}

export function _resetCpuFallbackForTests() {
  cpuUnsupportedRuntimes = new WeakMap()
}

// A stderr line from TeXpresso that means a fork/exec of a checkpoint or xetex child failed.
const FORK_FAILURE =
  /fork_with_channel failure|vfork|fork:? .*(resource temporarily|cannot allocate)|Resource temporarily unavailable|Cannot allocate memory/i
const RESTART_WINDOW_MS = 120_000
const MAX_RESTARTS = 3
const PIDS_PROBE_MS = 10_000
const PIDS_RECYCLE_RATIO = 0.75

// ---------------------------------------------------------------- validation

/** Normalise a project-relative path or throw a 400. */
export function normalizePath(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 1024)
    throw new PreviewError(400, 'bad-path', 'Invalid path')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(input))
    throw new PreviewError(400, 'bad-path', 'Invalid path')
  const path = input.replace(/^(\.\/)+/, '')
  if (path.startsWith('/'))
    throw new PreviewError(400, 'bad-path', 'Absolute paths are not allowed')
  const segments = path.split('/')
  for (const segment of segments) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      Buffer.byteLength(segment) > 255
    )
      throw new PreviewError(400, 'bad-path', 'Invalid path')
  }
  if (Buffer.byteLength(path) > 400)
    throw new PreviewError(400, 'bad-path', 'Path too long')
  return path
}

const MAX_DOC_ID = 64

export function validateFiles(files, root) {
  if (!Array.isArray(files))
    throw new PreviewError(400, 'bad-files', 'files must be an array')
  if (files.length > LIMITS.files)
    throw new PreviewError(413, 'too-many-files', 'Too many files')
  const seen = new Map()
  let total = 0
  for (const file of files) {
    if (!file || typeof file !== 'object')
      throw new PreviewError(400, 'bad-files', 'Invalid file entry')
    const path = normalizePath(file.path)
    if (file.kind !== 'doc' && file.kind !== 'binary')
      throw new PreviewError(400, 'bad-files', 'Invalid file kind')
    if (!Buffer.isBuffer(file.content))
      throw new PreviewError(400, 'bad-files', 'Invalid file content')
    if (file.content.length > LIMITS.fileBytes)
      throw new PreviewError(413, 'file-too-large', `File too large: ${path}`)
    total += file.content.length
    if (total > LIMITS.totalBytes)
      throw new PreviewError(413, 'project-too-large', 'Project too large')
    if (seen.has(path))
      throw new PreviewError(400, 'bad-files', `Duplicate path ${path}`)
    // The project doc that the file came from (older callers send none). It lets edits and snapshots tell
    // apart two docs that held the same path one after the other.
    const id = file.id
    if (
      id != null &&
      (typeof id !== 'string' || id === '' || id.length > MAX_DOC_ID)
    )
      throw new PreviewError(400, 'bad-files', 'Invalid file id')
    seen.set(path, {
      path,
      kind: file.kind,
      ...(id != null ? { id } : {}),
      content: file.content,
      hash: crypto.createHash('sha1').update(file.content).digest('hex'),
    })
  }
  const rootPath = normalizePath(root)
  if (seen.get(rootPath)?.kind !== 'doc')
    throw new PreviewError(400, 'bad-root', 'Root document not found')
  return { files: seen, root: rootPath }
}

/**
 * Reject SVG that could do anything but draw: scripts, foreignObject, entity
 * declarations, event handler attributes, external references. The browser
 * loads it only through <img>, so this is defense in depth.
 */
export function isSvgSafe(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)
  if (!/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text))
    return false
  if (
    /<script|foreignObject|<!ENTITY|<iframe|<embed|<object|<audio|<video/i.test(
      text
    )
  )
    return false
  if (/[\s"'/]on[a-z]+\s*=/i.test(text)) return false
  if (/javascript:|@import/i.test(text)) return false
  for (const match of text.matchAll(/url\(\s*(['"]?)(.{0,12})/gi)) {
    if (!match[2].startsWith('#')) return false
  }
  for (const match of text.matchAll(
    /(?:xlink:)?href\s*=\s*(["'])([^"']*)\1/gi
  )) {
    const value = match[2]
    if (value.startsWith('#')) continue
    if (
      /^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]*$/i.test(
        value
      )
    )
      continue
    return false
  }
  // href without quotes
  if (/(?:xlink:)?href\s*=\s*[^\s"'>]/i.test(text)) return false
  return true
}

// XML 1.0 forbids C0 controls other than tab, LF and CR, also as character
// references. The engine emits some in data-text attributes.
const ILLEGAL_CHAR_REF = /&#(?:[xX]0*([0-9a-fA-F]{1,2})|0*(\d{1,2}));/g
const illegalCode = (hex, dec) => {
  const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10)
  return code < 0x20 && code !== 9 && code !== 10 && code !== 13
}
/** Drops character references and raw bytes that make the SVG invalid XML. */
export function sanitizeSvgXml(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)
  const clean = text
    .replace(ILLEGAL_CHAR_REF, (all, hex, dec) =>
      illegalCode(hex, dec) ? '' : all
    )
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  return Buffer.from(clean, 'utf8')
}

/** Cheap well-formedness guard (not a parser): what browsers reject most often. */
export function svgLooksWellFormed(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)
  if (!/<\/svg>\s*$/.test(text)) return false
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return false
  for (const m of text.matchAll(ILLEGAL_CHAR_REF))
    if (illegalCode(m[1], m[2])) return false
  // bare ampersands
  if (/&(?!(?:#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);)/.test(text))
    return false
  return true
}

const SAFE_LINK = /^(https?:\/\/|mailto:|#)/i
function sanitizeLinks(annotations) {
  const links = []
  for (const link of annotations?.links ?? []) {
    if (links.length >= LIMITS.linksPerPage) break
    if (
      Array.isArray(link?.bounds) &&
      link.bounds.length === 4 &&
      link.bounds.every(Number.isFinite) &&
      typeof link.uri === 'string' &&
      SAFE_LINK.test(link.uri) &&
      link.uri.length <= 4096
    )
      links.push({ bounds: link.bounds, uri: link.uri })
  }
  const destinations = []
  for (const dest of annotations?.destinations ?? []) {
    if (destinations.length >= LIMITS.linksPerPage) break
    if (
      typeof dest?.name === 'string' &&
      Number.isFinite(dest.x) &&
      Number.isFinite(dest.y)
    )
      destinations.push({ name: dest.name, x: dest.x, y: dest.y })
  }
  return { links, destinations }
}

// ----------------------------------------------------------------------- tar

function tarHeader(name, size, type, mode) {
  const header = Buffer.alloc(512)
  let prefix = ''
  let base = name
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155)
    if (cut < 1 || Buffer.byteLength(name) - cut - 1 > 100)
      throw new PreviewError(400, 'bad-path', 'Path too long')
    prefix = name.slice(0, cut)
    base = name.slice(cut + 1)
  }
  header.write(base, 0, 100)
  header.write(mode.toString(8).padStart(7, '0'), 100, 7)
  header.write('0000000', 108, 7)
  header.write('0000000', 116, 7)
  header.write(size.toString(8).padStart(11, '0'), 124, 11)
  header.write(
    Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, '0'),
    136,
    11
  )
  header.write('        ', 148, 8)
  header.write(type, 156, 1)
  header.write('ustar\x0000', 257, 8, 'latin1')
  header.write(prefix, 345, 155)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1')
  return header
}

export function buildTar(files) {
  const parts = []
  const dirs = new Set()
  for (const { path } of files) {
    const segments = path.split('/').slice(0, -1)
    for (let i = 1; i <= segments.length; i++)
      dirs.add(segments.slice(0, i).join('/'))
  }
  for (const dir of [...dirs].sort())
    parts.push(tarHeader(`${dir}/`, 0, '5', 0o755))
  for (const { path, content } of files) {
    parts.push(tarHeader(path, content.length, '0', 0o644), content)
    const pad = (512 - (content.length % 512)) % 512
    if (pad) parts.push(Buffer.alloc(pad))
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

// ----------------------------------------------------------------- the session

export class LivePreviewSession extends EventEmitter {
  constructor({
    ids,
    getClient,
    image,
    timeoutMs = 30_000,
    resources = engineResources(),
    memoryBytes,
    incarnation = crypto.randomUUID(),
    stdinTimeoutMs = STDIN_TIMEOUT_MS,
    admitStart = null,
  }) {
    super()
    // Called before an automatic engine restart; false (start rate limit) refuses it.
    this.admitStart = admitStart
    this.stdinTimeoutMs = stdinTimeoutMs
    this.stdinPending = 0 // serialized bytes handed to the engine's stdin whose write callback has not fired
    this.stdinWrites = new Set() // outstanding write entries of the current engine
    this.stdinWaiters = new Set() // callers waiting for 'drain'
    this.stdinBlocked = false // stream.write() returned false and 'drain' has not come yet
    this.pendingPuts = 0 // project snapshots queued or running (see putFiles)
    this.stdinBrokenEpoch = -1 // epoch of an engine whose stdin failed or stalled
    this.detachEngine = null // removes the listeners of the current engine's streams
    this.pageRequests = new Map() // requestId -> {cancelled} of page requests in flight
    this.earlyCancels = new Map() // requestId -> time: cancels that arrived before their page request
    this.ids = ids
    // identifies this session object for its whole life (an engine restart only bumps the generation)
    this.incarnation = incarnation
    this.getClient = getClient
    this.image = image
    this.timeoutMs = timeoutMs
    this.resources =
      Number.isSafeInteger(memoryBytes) && memoryBytes > 0
        ? { ...resources, memoryBytes }
        : resources
    this.restarts = [] // timestamps of automatic engine recoveries
    this.recovering = false
    this.peakPages = 0
    this.pidsTimer = null
    this.editedSincePidsProbe = false
    this.lastUsed = Date.now()
    this.closed = false
    this.started = false
    this.root = null
    this.docs = new Map() // path -> hash
    this.lastFiles = null // validated files map of the last put (restart source)
    this.docModels = new Map() // path -> DocModel (current text), only for docs edited since the last put
    this.docEditSeq = new Map() // path -> sequence of the last accepted edit batch of the doc (survives puts)
    this.docEditId = new Map() // path -> id of the project doc that batch edited, when known (kept with docEditSeq)
    this.baseTotal = 0 // bytes of the files of the last put
    this.queuedEditBytes = 0 // text bytes of edit batches waiting in the queue
    this.engineGeneration = 0 // see VIEWER.md: +1 on every engine launch (start, restart, recovery)
    this.epoch = 0 // internal: guards callbacks of a replaced engine process
    this.themeApplied = false // what the CURRENT engine process has (reset on every launch)
    this.aux = null // { bbl?: Buffer, aux?: Buffer } from the last project compile
    this.auxApplied = null // hash of the aux entries the running engine started with
    this.bins = new Map() // path -> hash
    this.seq = 0 // engine barrier counter
    this.clientSeq = 0 // last sequence handed to the client by files/edits
    this.state = null
    this.texLog = new TexLog() // engine "log" stream of the current run (bounded)
    this.dark = false
    this.requests = new Map()
    this.slot = null
    this.nextId = 1
    this.meta = new Map() // `${generation}:${revision}:${page}` -> page meta
    this.queue = Promise.resolve()
    this.stateWaiters = []
    this.stderrTail = ''
    this.container = null
    this.volume = null
    this.stream = null
    this.discovering = false
    this.discoveryTimer = null
    this.lastPageAt = 0
    this.buckets = {
      edits: bucket(200, 100),
      pages: bucket(100, 50),
      prepare: bucket(20, 5),
    }
    this.queueDepth = 0 // queued or running enqueued operations (edits, files, ...)
    this.foreground = 0 // page / synctex requests between arrival and answer
    this.preparing = null // outstanding preview-prepare request entry
    // The engine only has SyncTeX data for pages it typeset in its current state. After a barrier (edit,
    // refresh) or a preview-prepare (which replays only up to the caret and may be cancelled halfway), an
    // inverse search on a page that nobody rendered yet returns no result. `rendered` holds the
    // revision:sequence:page keys rendered since the last preview-prepare (see _inverse).
    this.rendered = new Set()
    this.prepared = new Map() // `${path}\0${seq}\0${bucket}` -> true, bounded
    this.discoverWanted = false
    this.idleDiscoveryTimer = null
  }

  get busy() {
    return this.requests.size > 0 || this.starting === true
  }

  touch() {
    this.lastUsed = Date.now()
  }

  announce(name, data = {}) {
    if (traceEnabled())
      trace('sess.announce', { name, rev: data.revision, seq: data.sequence })
    this.emit('event', name, {
      ...data,
      generation: this.engineGeneration,
      incarnation: this.incarnation,
    })
  }

  /** Events to replay to a late subscriber. */
  snapshot() {
    const events = []
    if (this.started) {
      events.push(['ready', this.capabilities()])
      if (this.state) events.push(['state', this.publicState()])
    }
    return events
  }

  capabilities() {
    return {
      generation: this.engineGeneration,
      incarnation: this.incarnation,
      svg: true,
      dark: true,
      synctex: true,
      links: true,
      limits: {
        files: LIMITS.files,
        totalBytes: LIMITS.totalBytes,
        fileBytes: LIMITS.fileBytes,
      },
    }
  }

  publicState() {
    const { revision, sequence, pageCount, complete, stopped, texError } =
      this.state
    return {
      revision,
      sequence,
      pageCount,
      complete,
      // only while the engine is stopped on a TeX error; absent otherwise
      ...(stopped ? { stopped: true, texError: texError ?? '' } : {}),
      generation: this.engineGeneration,
      incarnation: this.incarnation,
    }
  }

  _enqueue(fn) {
    this.queueDepth += 1
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    const done = () => {
      this.queueDepth -= 1
    }
    run.then(done, done)
    return run
  }

  /** Run a foreground (viewer-facing) operation: it cancels edit preparation and blocks new preparation. */
  async _foreground(fn) {
    this._cancelPrepare()
    this.foreground += 1
    try {
      return await fn()
    } finally {
      this.foreground -= 1
    }
  }

  _assertOpen() {
    if (this.closed)
      throw new PreviewError(410, 'no-session', 'Preview session is closed')
  }

  // -------------------------------------------------------------- engine IO

  _send(...message) {
    if (!this.stream || this.closed)
      throw new PreviewError(410, 'no-session', 'Preview engine is not running')
    if (traceEnabled())
      trace('engine.write', {
        verb: message[0],
        args: message.length - 1,
        bytes: message.reduce(
          (sum, part) => sum + (typeof part === 'string' ? part.length : 0),
          0
        ),
      })
    return this._writeLine(`${JSON.stringify(message)}\n`)
  }

  /**
   * Hands one serialized command line to the engine's stdin. The returned promise settles when the write
   * callback fires and never causes an unhandled rejection (callers that need the outcome await it).
   * The bytes count as outstanding (`stdinPending`) until then. A write that fails, or that is not done
   * within `stdinTimeoutMs`, marks the engine broken and restarts it (see _stdinFailed).
   */
  _writeLine(line) {
    const stream = this.stream
    if (!stream || this.closed)
      throw new PreviewError(410, 'no-session', 'Preview engine is not running')
    if (this.stdinBrokenEpoch === this.epoch) throw this._stalled()
    const epoch = this.epoch
    const bytes = Buffer.byteLength(line)
    const entry = { bytes, epoch, settled: false }
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
    entry.promise.catch(() => {})
    this.stdinPending += bytes
    this.stdinWrites.add(entry)
    entry.timer = setTimeout(
      () => this._stdinFailed(epoch, this._stalled()),
      this.stdinTimeoutMs
    )
    entry.timer.unref?.()
    entry.finish = error => {
      if (entry.settled) return
      entry.settled = true
      clearTimeout(entry.timer)
      this.stdinWrites.delete(entry)
      this.stdinPending -= bytes
      if (error) entry.reject(error)
      else entry.resolve()
      if (error) this._stdinFailed(epoch, error)
    }
    let accepted = true
    try {
      accepted = stream.write(line, error => entry.finish(error ?? undefined))
    } catch (error) {
      entry.finish(error)
      return entry.promise
    }
    if (accepted === false && !this.stdinBlocked && !entry.settled) {
      this.stdinBlocked = true
      stream.once('drain', () => {
        if (epoch !== this.epoch) return
        this.stdinBlocked = false
        for (const waiter of [...this.stdinWaiters]) waiter.resolve()
        this.stdinWaiters.clear()
      })
    }
    return entry.promise
  }

  /**
   * Waits until `bytes` more can be handed to the engine's stdin without exceeding LIMITS.engineStdinBytes,
   * and until a blocked stream has drained. The caller must call `_writeLine` right after this resolves, with
   * no await in between, so that the budget holds. Rejects with engine-stalled when the engine is broken.
   * The per-write watchdog (`stdinTimeoutMs`) decides that, so a stalled engine fails the waiter instead of
   * leaving it waiting forever.
   *
   * A single command larger than the budget is allowed only when nothing else is outstanding. It is written
   * alone and the next command waits for it. That bounds the extra memory to one command, which the request
   * size limits already bound (a doc is at most LIMITS.fileBytes, see engineCommandBytes for the hard cap).
   */
  async _reserve(bytes) {
    const epoch = this.epoch
    for (;;) {
      if (!this.stream || this.closed || this.epoch !== epoch)
        throw this.closed
          ? new PreviewError(410, 'no-session', 'Preview session is closed')
          : this._stalled()
      if (this.stdinBrokenEpoch === epoch) throw this._stalled()
      if (this.stdinBlocked) {
        try {
          await this._drained()
        } catch {
          throw this._stalled()
        }
        continue
      }
      if (
        this.stdinPending === 0 ||
        this.stdinPending + bytes <= LIMITS.engineStdinBytes
      )
        return
      const [oldest] = this.stdinWrites
      try {
        await oldest.promise
      } catch {
        throw this._stalled()
      }
    }
  }

  /**
   * Serialize and write one command of a snapshot (initial upload or file sync) within the stdin budget.
   * Resolves once the command is handed to the stream, with `done`: the promise of its write callback.
   */
  async _sendBounded(...message) {
    const line = `${JSON.stringify(message)}\n`
    const bytes = Buffer.byteLength(line)
    if (bytes > LIMITS.engineCommandBytes)
      throw new PreviewError(
        413,
        'command-too-large',
        'A document is too large for the preview engine'
      )
    await this._reserve(bytes)
    if (traceEnabled()) trace('engine.write', { verb: message[0], bytes })
    return { done: this._writeLine(line) }
  }

  /**
   * Write the commands of `messages` (an iterable, serialized one at a time) in order, never holding more
   * than the stdin budget, then wait until the engine took all of them. Any failure is reported as a
   * PreviewError; the caller decides what state to keep.
   */
  async _sendSnapshot(messages) {
    const writes = []
    try {
      for (const message of messages)
        writes.push((await this._sendBounded(...message)).done)
      await Promise.all(writes)
    } catch (error) {
      throw error instanceof PreviewError ? error : this._stalled()
    }
  }

  _stalled() {
    return new PreviewError(
      503,
      'engine-stalled',
      'Preview engine stopped reading its input'
    )
  }

  /** Resolves when the engine's stdin accepts more data ('drain'); rejects when the engine is marked broken. */
  _drained() {
    if (!this.stdinBlocked) return Promise.resolve()
    return new Promise((resolve, reject) =>
      this.stdinWaiters.add({ resolve, reject })
    )
  }

  /** Drop the accounting of the current engine's writes (engine replaced or broken). */
  _dropWrites(error) {
    const writes = [...this.stdinWrites]
    this.stdinWrites.clear()
    this.stdinPending = 0
    this.stdinBlocked = false
    for (const entry of writes) {
      entry.settled = true
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    for (const waiter of [...this.stdinWaiters]) waiter.reject(error)
    this.stdinWaiters.clear()
  }

  /**
   * The engine's stdin failed or stopped draining. Its input can no longer be trusted (a command may be half
   * written), so the engine is marked broken and replaced by one started from the current snapshot
   * (`_currentFiles`, which includes accepted edits), as in any other recovery.
   */
  _stdinFailed(epoch, error) {
    if (epoch !== this.epoch || this.closed || this.stdinBrokenEpoch === epoch)
      return
    this.stdinBrokenEpoch = epoch
    this._dropWrites(error)
    if (this.starting) return // the start fails on its own (no state arrives)
    if (!this._recover('stdin-stalled')) this._fatal(error)
  }

  _newId() {
    this.nextId = (this.nextId % 0x7ffffff0) + 1
    return this.nextId
  }

  async _launch(files, root) {
    const client = await this.getClient()
    this.themeApplied = false // a new process has the default colors
    const volume = `cep-lp-${crypto.randomUUID()}`
    this.volume = volume
    await client.createVolume({ Name: volume, Labels: { [LABEL]: '1' } })
    const auxEntries = this._auxEntries(files, root)
    this.auxApplied = this._auxHash(auxEntries)
    await this._writeVolume([...files.values(), ...auxEntries])
    const spec = cpu => ({
      Image: this.image,
      Entrypoint: ['/usr/local/bin/texpresso'],
      Cmd: ['-headless', '-json', '-stream', '-texlive', `${MOUNT}/${root}`],
      Tty: false,
      OpenStdin: true,
      StdinOnce: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      WorkingDir: '/tmp',
      User: '10001:10001',
      StopTimeout: 2,
      Labels: { [LABEL]: '1' },
      HostConfig: {
        NetworkMode: 'none',
        ...resourceHostConfig(this.resources, { cpu }),
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        ReadonlyRootfs: true,
        Binds: [`${volume}:${MOUNT}:ro`],
        Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=256m,mode=1777' },
        AutoRemove: true,
      },
    })
    let container
    let stream
    try {
      ;({ container, stream } = await withCpuFallback(
        this.resources,
        async cpu => {
          const created = await client.createContainer(spec(cpu))
          try {
            const attached = await created.attach({
              hijack: true,
              stream: true,
              stdin: true,
              stdout: true,
              stderr: true,
            })
            await created.start()
            return { container: created, stream: attached }
          } catch (error) {
            await created.remove({ force: true }).catch(() => {})
            throw error
          }
        },
        console.warn,
        client
      ))
    } catch (error) {
      await this._removeEngine()
      throw error
    }
    this.container = container
    this.stream = stream
    const generation = (this.epoch += 1)
    this.stdinBlocked = false
    // events decoded from a replaced (or closed) engine's output never reach the session
    const reader = new PreviewProtocolReader(event => {
      if (generation !== this.epoch || this.closed) return
      this._onEngine(event)
    })
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    this.stderrTail = ''
    const onStderr = chunk => {
      if (generation !== this.epoch) return
      this.stderrTail = (this.stderrTail + chunk).slice(-4096)
      if (
        generation === this.epoch &&
        FORK_FAILURE.test(this.stderrTail.slice(-(String(chunk).length + 80)))
      )
        if (this.started && !this.starting && !this._recover('fork-failure'))
          this._fatal(new Error('Preview engine keeps failing to fork'))
    }
    stderr.on('data', onStderr)
    client.modem.demuxStream(stream, stdout, stderr)
    const died = error => {
      if (generation === this.epoch) this._engineDied(error)
    }
    const onData = chunk => {
      if (generation !== this.epoch) return
      try {
        reader.push(chunk)
      } catch (error) {
        died(error)
      }
    }
    const onEnd = () => {
      if (generation !== this.epoch) return
      try {
        reader.finish()
      } catch (error) {
        return died(error)
      }
      died(new Error('texpresso container exited'))
    }
    stdout.on('data', onData)
    stdout.on('end', onEnd)
    stdout.on('error', died)
    stream.on('error', died)
    // listeners of a removed engine are detached; a late 'error' of its streams must still not crash the process
    this.detachEngine = () => {
      stderr.off('data', onStderr)
      stdout.off('data', onData)
      stdout.off('end', onEnd)
      stdout.off('error', died)
      stream.off('error', died)
      for (const emitter of [stdout, stderr, stream]) emitter.on('error', noop)
    }
  }

  /** Aux files named after the root; a real project file of that name wins. */
  _auxEntries(files, root, aux = this.aux) {
    if (!aux) return []
    const base = auxBase(root)
    const entries = []
    for (const ext of AUX_EXTENSIONS) {
      const content = aux[ext]
      const path = `${base}.${ext}`
      if (!Buffer.isBuffer(content) || files.has(path)) continue
      entries.push({ path, kind: 'binary', content })
    }
    return entries
  }

  _auxHash(entries) {
    const hash = crypto.createHash('sha1')
    for (const { path, content } of entries)
      hash.update(`${path}\0${content.length}\0`).update(content)
    return hash.digest('hex')
  }

  async _writeVolume(files) {
    const client = await this.getClient()
    const tar = buildTar(files)
    const helper = await client.createContainer({
      Image: this.image,
      Entrypoint: ['/bin/true'],
      Labels: { [LABEL]: '1' },
      NetworkMode: 'none',
      HostConfig: {
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        Binds: [`${this.volume}:${MOUNT}:rw`],
      },
    })
    try {
      await helper.putArchive(tar, { path: MOUNT })
    } finally {
      await helper.remove({ force: true }).catch(() => {})
    }
  }

  async _removeEngine() {
    const { container, volume, stream } = this
    this.container = null
    this.volume = null
    this.stream = null
    this.epoch += 1
    this.detachEngine?.()
    this.detachEngine = null
    this._dropWrites(
      new PreviewError(409, 'superseded', 'Preview engine was replaced')
    )
    try {
      stream?.end()
    } catch {}
    await container?.remove({ force: true }).catch(() => {})
    if (volume) {
      const client = await this.getClient().catch(() => null)
      for (let attempt = 0; client && attempt < 6; attempt++) {
        try {
          await client.getVolume(volume).remove({ force: true })
          break
        } catch (error) {
          if (error?.statusCode === 404) break
          await sleep(150 * (attempt + 1))
        }
      }
    }
  }

  _engineDied(error) {
    if (this.closed) return
    // An engine that dies after it was serving (fork failure, abort, OOM kill) is restarted in place with the
    // current file contents; only repeated failures end the session.
    if (this.started && !this.starting && !this.recovering) {
      if (this._recover('engine-exited')) return
    }
    this._fatal(error)
  }

  _fatal(error) {
    if (this.closed) return
    const message = error?.message || 'Preview engine stopped'
    this.announce('error', {
      code: 'engine-exited',
      message: this.stderrTail
        ? `${message}: ${this.stderrTail.slice(-300)}`
        : message,
    })
    void this.dispose('engine-exited')
  }

  /**
   * Restart the engine in place (same session, subscribers get invalidated then ready). False when
   * recoveries are exhausted (MAX_RESTARTS within RESTART_WINDOW_MS) or the session cannot restart.
   */
  _recover(reason) {
    if (
      this.closed ||
      !this.started ||
      this.starting ||
      !this.root ||
      !this.lastFiles
    )
      return false
    if (this.recovering) return true
    const now = Date.now()
    this.restarts = this.restarts.filter(t => now - t < RESTART_WINDOW_MS)
    if (this.restarts.length >= MAX_RESTARTS) return false
    if (this.admitStart && !this.admitStart()) return false
    this.restarts.push(now)
    this.recovering = true
    this.recoveries = (this.recoveries || 0) + 1
    console.warn(
      `live-preview: restarting engine of ${this.ids?.projectId ?? '?'} (${reason}): ${this.stderrTail.slice(-160).replace(/\s+/g, ' ')}`
    )
    this._enqueue(async () => {
      if (this.closed) return
      try {
        await this._restart(this._currentFiles(), this.root)
      } catch (error) {
        this._fatal(error)
      }
    }).finally(() => {
      this.recovering = false
    })
    return true
  }

  /** Recycle the engine before its pid count reaches the cgroup limit (checkpoint processes only accumulate). */
  async _probePids(force = false) {
    if (
      !this.container ||
      !this.started ||
      this.starting ||
      this.recovering ||
      this.closed
    )
      return
    if (!force && !this.editedSincePidsProbe) return
    this.editedSincePidsProbe = false
    const limit = this.resources.pidsLimit
    if (!(limit > 0)) return
    let current
    try {
      const stats = await this.container.stats({ stream: false })
      current = stats?.pids_stats?.current
    } catch {
      return
    }
    if (
      Number.isFinite(current) &&
      current >= limit * PIDS_RECYCLE_RATIO &&
      !this._recover('pids')
    )
      this._fatal(
        new Error('Preview engine keeps exhausting its process limit')
      )
  }

  _onEngine(event) {
    const message = event.message
    if (traceEnabled()) {
      if (event.type === 'image')
        trace('engine.image', {
          id: event.header.requestId,
          rev: event.header.revision,
          seq: event.header.sequence,
          page: event.header.page,
          mime: event.header.mime,
          bytes: event.header.byteLength,
          exportMs: event.header.exportMs,
        })
      else if (String(message?.[0]).startsWith('preview-'))
        trace('engine.read', { verb: message[0] })
    }
    if (event.type === 'image') {
      const entry = this.requests.get(event.header.requestId)
      if (!entry) return
      let image
      try {
        image = this._checkImage(entry, event.header, event.bytes)
      } catch (error) {
        return this._settle(entry, 'reject', error)
      }
      this._settle(entry, 'resolve', image)
      return
    }
    switch (message?.[0]) {
      case 'preview-state': {
        const state = {
          revision: message[1],
          sequence: message[2],
          pageCount: message[3],
          complete: message[4],
        }
        if (
          ![state.revision, state.sequence, state.pageCount].every(
            n => Number.isSafeInteger(n) && n >= 0
          ) ||
          state.pageCount > LIMITS.maxPage + 1 ||
          typeof state.complete !== 'boolean'
        )
          return this._engineDied(new Error('Invalid texpresso preview state'))
        // a state after a stop starts a new run (this state has no `stopped`); a new revision restarts the log
        if (this.state && this.state.revision !== state.revision)
          this.texLog.reset()
        this._setState(state)
        break
      }
      case 'append':
        if (message[1] === 'log') this.texLog.append(message[2], message[3])
        break
      case 'preview-stopped': {
        const [revision, sequence, pageCount] = message.slice(1)
        if (
          ![revision, sequence, pageCount].every(
            n => Number.isSafeInteger(n) && n >= 0
          )
        )
          break
        this._setState({
          revision,
          sequence,
          pageCount: Math.min(pageCount, LIMITS.maxPage + 1),
          complete: false,
          stopped: true,
          texError: extractTexError(this.texLog.text),
        })
        break
      }
      case 'preview-invalidated':
        if (Number.isSafeInteger(message[1]))
          this.announce('invalidated', { revision: message[1] })
        break
      case 'preview-retry':
      case 'preview-error':
      case 'preview-cancelled': {
        const entry = this.requests.get(message[1])
        if (!entry) break
        if (message[0] === 'preview-retry')
          this._settle(
            entry,
            'reject',
            new PreviewError(409, 'retry', 'Snapshot changed')
          )
        else if (message[0] === 'preview-cancelled')
          this._settle(
            entry,
            'reject',
            new PreviewError(409, 'superseded', 'Request cancelled')
          )
        else
          this._settle(
            entry,
            'reject',
            new PreviewError(
              404,
              'no-page',
              String(message[2] || 'No such page')
            )
          )
        break
      }
      case 'preview-prepared': {
        const entry = this.requests.get(message[1])
        if (entry?.kind === 'prepare')
          this._settle(
            entry,
            'resolve',
            PREPARE_STATUSES.has(message[4]) ? message[4] : 'skipped'
          )
        break
      }
      case 'preview-inverse-result':
      case 'preview-source-precise': {
        const entry = this.requests.get(message[1])
        if (entry) this._settle(entry, 'resolve', message)
        break
      }
      default:
        break
    }
  }

  _setState(state) {
    const previous = this.state
    this.state = state
    if (state.pageCount > this.peakPages) this.peakPages = state.pageCount
    this.stateWaiters = this.stateWaiters.filter(waiter => {
      if (waiter.predicate(state)) {
        clearTimeout(waiter.timer)
        waiter.resolve(state)
        return false
      }
      return true
    })
    if (
      !previous ||
      previous.revision !== state.revision ||
      previous.sequence !== state.sequence ||
      previous.pageCount !== state.pageCount ||
      previous.complete !== state.complete ||
      previous.stopped !== state.stopped ||
      previous.texError !== state.texError
    ) {
      if (this.started) this.announce('state', this.publicState())
    }
    if (!state.complete && this.lastPageAt && this.discoverWanted)
      this._scheduleDiscovery(150)
  }

  _waitState(predicate, label = 'compiler state') {
    if (this.state && predicate(this.state)) return Promise.resolve(this.state)
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject }
      waiter.timer = setTimeout(() => {
        this.stateWaiters = this.stateWaiters.filter(w => w !== waiter)
        reject(
          new PreviewError(504, 'timeout', `Timed out waiting for ${label}`)
        )
      }, this.timeoutMs)
      this.stateWaiters.push(waiter)
    })
  }

  /**
   * An image must answer exactly the render command it was asked by: same request id, revision, sequence
   * and page. PNG commands need a PNG with a valid signature, and SVG must pass the sanitizer and safety
   * check. Anything else is a faulty engine and is neither served nor counted as rendered.
   */
  _checkImage(entry, header, bytes) {
    const bad = why =>
      new PreviewError(
        502,
        'bad-image',
        `Invalid texpresso image response: ${why}`
      )
    const expect = entry.expect
    if (!expect) return { header, bytes }
    if (
      header.revision !== expect.revision ||
      header.sequence !== expect.sequence ||
      header.page !== expect.page
    )
      throw bad('revision, sequence or page does not match the request')
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length === 0 ||
      bytes.length !== header.byteLength
    )
      throw bad('size')
    if (header.mime === 'image/png') {
      if (!bytes.subarray(0, 8).equals(PNG_MAGIC))
        throw bad('bad PNG signature')
    } else if (header.mime === 'image/svg+xml') {
      if (expect.png) throw bad('SVG answer to a PNG command')
      const clean = sanitizeSvgXml(bytes)
      if (!isSvgSafe(clean) || !svgLooksWellFormed(clean))
        throw new PreviewError(502, 'unsafe-svg', 'Unsafe or malformed SVG')
      return { header: { ...header, byteLength: clean.length }, bytes: clean }
    } else throw bad('mime')
    return { header, bytes }
  }

  _request(
    kind,
    send,
    { internal = false, key = null, timeoutMs, expect = null } = {}
  ) {
    if (kind === 'render') {
      if (this.slot && key && this.slot.key === key) return this.slot.promise
      if (this.slot)
        this._settle(
          this.slot,
          'reject',
          new PreviewError(409, 'superseded', 'Superseded by a newer request')
        )
    }
    const id = this._newId()
    const entry = { id, kind, key, internal, expect }
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
    entry.timer = setTimeout(
      () =>
        this._settle(
          entry,
          'reject',
          new PreviewError(504, 'timeout', 'Preview timed out')
        ),
      timeoutMs ?? this.timeoutMs
    )
    this.requests.set(id, entry)
    if (kind === 'render') this.slot = entry
    try {
      send(id)
    } catch (error) {
      this._settle(entry, 'reject', error)
    }
    return entry.promise
  }

  _settle(entry, how, value) {
    if (!this.requests.delete(entry.id)) return
    clearTimeout(entry.timer)
    if (this.slot === entry) this.slot = null
    entry[how](value)
  }

  _rejectAll(error) {
    for (const entry of [...this.requests.values()])
      this._settle(entry, 'reject', error)
    for (const waiter of this.stateWaiters) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.stateWaiters = []
  }

  // ------------------------------------------------------------------ files

  /**
   * `admittedSequence`: the session's edit sequence when the snapshot was admitted (before it was collected).
   * Docs that took an accepted edit batch after that keep their current text, whatever the snapshot says.
   * `overridden`: paths whose snapshot text is the editor's own current text (PUT body `docs`). It wins over the
   * snapshot and counts as an edit made now, unless an edit batch for that doc was accepted after admission (its
   * edit sequence is above `admittedSequence`). Such an override is stale: it is not applied and is reported in
   * `rejectedOverrides`, so that the client can send the current editor text again.
   */
  putFiles(files, root, { admittedSequence, overridden } = {}) {
    this.touch()
    // While the engine does not read its input, a snapshot that is already waiting holds the only copy that this
    // session keeps of a project in flight. Another one is refused (as edits are) instead of queued behind it.
    if (this.pendingPuts > 0 && this.stdinBlocked)
      return Promise.reject(this._engineBusy())
    this.pendingPuts += 1
    return this._enqueue(async () => {
      this._assertOpen()
      const checked = validateFiles(files, root)
      if (!this.started) return this._startWith(checked)
      return this._syncWith(
        checked,
        admittedSequence,
        Array.isArray(overridden) ? new Set(overridden) : null
      )
    }).finally(() => {
      this.pendingPuts -= 1
    })
  }

  _beginGeneration() {
    this.engineGeneration += 1
    this.texLog.reset()
    this.rendered.clear()
    this.prepared.clear()
  }

  async _startWith({ files, root }, { bumped = false } = {}) {
    this.starting = true
    try {
      if (!bumped) this._beginGeneration()
      await this._launch(files, root)
      this.root = root
      this.lastFiles = files
      this.docModels.clear()
      this._recordFiles(files)
      await this._sendSnapshot(
        (function* (session) {
          for (const path of session.docs.keys())
            yield [
              'open',
              `${MOUNT}/${path}`,
              files.get(path).content.toString('utf8'),
            ]
        })(this)
      )
      // the replacement process starts with the default colors: replay the wanted theme before the first pass
      if (this.dark) this._sendTheme(true)
      this._barrier()
      this._send('resume')
      // Converge \ref/TOC on idle (re-run with the aux of the prior pass), but only while no project
      // compile supplied .aux/.bbl. With them the first pass already resolves everything, and every
      // extra convergence pass after an edit re-renders the whole document, which delays the edit's
      // final render.
      if (!this._auxEntries(files, root).length) this._send('rerun', true)
      await this._waitState(
        s => s.sequence >= this.seq || s.stopped === true,
        'the first compiler state'
      )
      this.started = true
      if (!this.pidsTimer) {
        this.pidsTimer = setInterval(
          () => void this._probePids(),
          PIDS_PROBE_MS
        )
        this.pidsTimer.unref?.()
      }
      this.announce('ready', this.capabilities())
      this.announce('state', this.publicState())
      return this._filesResult(files, false)
    } catch (error) {
      await this._removeEngine()
      this.started = false
      throw error
    } finally {
      this.starting = false
    }
  }

  _recordFiles(files) {
    this.docs = new Map()
    this.bins = new Map()
    this.baseTotal = 0
    for (const file of files.values()) {
      this.baseTotal += file.content.length
      ;(file.kind === 'doc' ? this.docs : this.bins).set(file.path, file.hash)
    }
    // edit state belongs to a doc, not to a path: a path that is gone, or now holds another doc, starts clean
    for (const path of [...this.docEditSeq.keys()]) {
      if (!this.docs.has(path) || !this._sameDoc(path, files.get(path))) {
        this.docEditSeq.delete(path)
        this.docEditId.delete(path)
      }
    }
  }

  _filesResult(files, restarted, overridden = null, rejected = []) {
    const applied = [...(overridden ?? [])].filter(
      path => files.get(path)?.kind === 'doc'
    )
    return {
      // present whenever overrides were offered, so an empty list is not mistaken for "not reported"
      ...(overridden ? { overridden: applied } : {}),
      ...(rejected.length ? { rejectedOverrides: rejected } : {}),
      sequence: this.clientSeq,
      incarnation: this.incarnation,
      root: this.root,
      files: files.size,
      restarted,
      need: [],
    }
  }

  _barrier() {
    this.seq += 1
    this.clientSeq = this.seq
    return this._send('preview-barrier', this.seq)
  }

  /** Full engine restart (same session, same subscribers) from `files`. */
  async _restart(files, root) {
    this._rejectAll(new PreviewError(409, 'superseded', 'Preview restarted'))
    await this._removeEngine()
    this.started = false
    this.state = null
    this.peakPages = 0
    this.meta.clear()
    this._beginGeneration() // subscribers learn the new generation with the invalidation
    this.announce('invalidated', { revision: -1 })
    return this._startWith({ files, root }, { bumped: true })
  }

  /** Last put files with the edits applied since (what the engine VFS holds). */
  _currentFiles() {
    const files = new Map(this.lastFiles)
    for (const [path, model] of this.docModels) {
      const content = Buffer.from(model.text, 'utf8')
      const id = this.lastFiles?.get(path)?.id
      files.set(path, {
        path,
        kind: 'doc',
        ...(id !== undefined ? { id } : {}),
        content,
        hash: crypto.createHash('sha1').update(content).digest('hex'),
      })
    }
    return files
  }

  /**
   * New .bbl/.aux from a project compile. The TeXpresso engine never runs BibTeX
   * and does not discover aux files that appeared after it started, so a changed
   * set means a full restart with the files next to the root.
   */
  refreshAux(payload) {
    this.touch()
    return this._enqueue(async () => {
      this._assertOpen()
      // The caller fetched these files for one incarnation and root; whatever replaced them while the work
      // waited in the queue (a recreated session, a changed root) must not receive them.
      const expect = payload?.expect
      if (expect && typeof expect === 'object') {
        if (
          expect.incarnation != null &&
          expect.incarnation !== this.incarnation
        )
          throw this._stale('Preview session was replaced')
        if (expect.root != null && expect.root !== this.root)
          throw this._stale('The root document changed')
      }
      const aux = {}
      const given = payload?.files
      if (!given || typeof given !== 'object')
        throw new PreviewError(400, 'bad-request', 'Invalid aux files')
      for (const ext of AUX_EXTENSIONS) {
        const value = given[ext]
        if (value == null) continue
        const content = Buffer.isBuffer(value)
          ? value
          : typeof value === 'string' &&
              value.length <= Math.ceil((AUX_BYTES * 4) / 3) + 4
            ? Buffer.from(value, 'base64')
            : null
        if (!content || content.length > AUX_BYTES)
          throw new PreviewError(400, 'bad-request', `Invalid ${ext} file`)
        aux[ext] = content
      }
      if (!this.started || !this.lastFiles || !this.root)
        throw new PreviewError(409, 'not-ready', 'No project loaded')
      const wanted = this._auxHash(
        this._auxEntries(this.lastFiles, this.root, aux)
      )
      this.aux = aux
      if (wanted === this.auxApplied)
        return { restarted: false, incarnation: this.incarnation }
      await this._restart(this._currentFiles(), this.root)
      return {
        restarted: true,
        sequence: this.clientSeq,
        incarnation: this.incarnation,
      }
    })
  }

  _sha1(buffer) {
    return crypto.createHash('sha1').update(buffer).digest('hex')
  }

  /** Current text of a doc: its edited model, else the last put. */
  _currentText(path) {
    const model = this.docModels.get(path)
    if (model) return model.text
    const file = this.lastFiles?.get(path)
    return file?.kind === 'doc' ? file.content.toString('utf8') : undefined
  }

  /**
   * Snapshot versioning against accepted edits. The put was admitted when the session's edit sequence was
   * `admittedSequence`. Every doc that took an accepted edit batch after that (docEditSeq) is newer here than in
   * the snapshot, which was collected from the project some time after admission and may predate the edit
   * (as may any later snapshot admitted at that sequence). The doc's current text replaces the snapshot's copy,
   * and other docs adopt the snapshot. Without a sequence (older callers) only a content heuristic applies:
   * a snapshot copy that still equals the content the engine was given before the edits predates them.
   */
  _reconcile(files, admittedSequence, overridden = null) {
    let out = files
    for (const [path, seq] of this.docEditSeq) {
      const incoming = files.get(path)
      if (!incoming || incoming.kind !== 'doc' || overridden?.has(path))
        continue
      // another doc now lives at this path: its snapshot text is the only truth, the edits were for the old one
      if (!this._sameDoc(path, incoming)) continue
      const newer = Number.isSafeInteger(admittedSequence)
        ? seq > admittedSequence
        : this.docModels.has(path) && incoming.hash === this.docs.get(path)
      if (!newer) continue
      const text = this._currentText(path)
      if (text === undefined) continue
      if (out === files) out = new Map(files)
      const content = Buffer.from(text, 'utf8')
      out.set(path, {
        path,
        kind: 'doc',
        ...(incoming.id !== undefined ? { id: incoming.id } : {}),
        content,
        hash: this._sha1(content),
      })
    }
    return out
  }

  /**
   * False only when both the doc that took the last accepted edit at `path` and the snapshot's doc there are known
   * and differ. Unknown ids (older callers) keep the path-based behavior.
   */
  _sameDoc(path, incoming) {
    const editId = this.docEditId.get(path)
    return !(editId && incoming?.id && editId !== incoming.id)
  }

  /** Hash of what the engine holds for a doc: its edited text, else the last put. */
  _engineHash(path) {
    const model = this.docModels.get(path)
    return model
      ? this._sha1(Buffer.from(model.text, 'utf8'))
      : this.docs.get(path)
  }

  _markOverridden(files, overridden) {
    for (const path of overridden ?? [])
      if (files.get(path)?.kind === 'doc') {
        this.docEditSeq.set(path, this.clientSeq)
        const id = files.get(path).id
        if (id !== undefined) this.docEditId.set(path, id)
        else this.docEditId.delete(path)
      }
  }

  async _syncWith(put, admittedSequence, offered = null) {
    const { root } = put
    let overridden = offered
    const rejected = []
    if (offered && Number.isSafeInteger(admittedSequence)) {
      overridden = new Set()
      for (const path of offered) {
        // an edit of another doc that lived at this path earlier says nothing about the override's doc
        if (
          (this.docEditSeq.get(path) ?? -1) > admittedSequence &&
          this._sameDoc(path, put.files.get(path))
        )
          rejected.push(path)
        else overridden.add(path)
      }
    }
    const files = this._reconcile(put.files, admittedSequence, overridden)
    // kept (edited) docs can be larger than the snapshot's copies: the combined size is checked again
    // before anything is written, restarted or mutated
    let total = 0
    for (const file of files.values()) total += file.content.length
    if (total > LIMITS.totalBytes)
      throw new PreviewError(413, 'project-too-large', 'Project too large')
    const removedBin = [...this.bins.keys()].some(
      p => !files.has(p) || files.get(p).kind !== 'binary'
    )
    if (root !== this.root || removedBin) {
      // aux files are named after the root: another stem means they are stale
      if (root !== this.root && auxBase(root) !== auxBase(this.root))
        this.aux = null
      return this._restart(files, root).then(r => {
        this._markOverridden(files, overridden)
        return {
          ...r,
          restarted: true,
          ...this._filesResult(files, true, overridden, rejected),
        }
      })
    }
    const changedBins = []
    const changedDocs = []
    const have = new Map()
    for (const path of this.docModels.keys())
      have.set(path, this._engineHash(path))
    for (const file of files.values()) {
      if (file.kind === 'binary' && this.bins.get(file.path) !== file.hash)
        changedBins.push(file)
      if (
        file.kind === 'doc' &&
        (have.get(file.path) ?? this.docs.get(file.path)) !== file.hash
      )
        changedDocs.push(file)
    }
    const removedDocs = [...this.docs.keys()].filter(p => !files.has(p))
    // The volume write and the commands are streamed within the stdin budget. The session's record of the
    // snapshot (`docs`, `bins`, `lastFiles`, `docModels`) advances only once the engine took all of them.
    // If a command fails halfway, the engine holds a mix of both snapshots and is replaced by one started
    // from `_currentFiles()`, which is still the previous coherent snapshot plus accepted edits.
    try {
      if (changedBins.length) await this._writeVolume(changedBins)
      await this._sendSnapshot(
        (function* () {
          for (const file of changedDocs)
            yield [
              'open',
              `${MOUNT}/${file.path}`,
              file.content.toString('utf8'),
            ]
          for (const path of removedDocs) yield ['close', `${MOUNT}/${path}`]
        })()
      )
    } catch (error) {
      // An archive that failed halfway may have extracted some of its files, so the cached hashes of every file
      // in it no longer describe the volume. Nothing is skipped as "unchanged" until it is written again
      // (recovery starts a new volume from `_currentFiles()` anyway).
      for (const file of changedBins) this.bins.delete(file.path)
      if (!this.closed && !this._recover('sync-failed')) this._fatal(error)
      throw error
    }
    // a doc that equals what the engine already holds (reconciled overlay) needs no command: its overlay is
    // now the base of the snapshot
    this._recordFiles(files)
    this.lastFiles = files
    this.docModels.clear()
    if (changedBins.length) this._send('rescan')
    if (changedBins.length || changedDocs.length || removedDocs.length) {
      this._barrier()
      this.announce('invalidated', { revision: this.state?.revision ?? 0 })
    }
    this._markOverridden(files, overridden)
    return this._filesResult(files, false, overridden, rejected)
  }

  // ------------------------------------------------------------------ edits

  /** Shape checks that need no document: run before an edit batch is queued. Returns the batch's text bytes. */
  _checkEditShape(doc, baseSeq, edits, hashes) {
    const path = normalizePath(doc)
    if (!Number.isSafeInteger(baseSeq))
      throw new PreviewError(400, 'bad-request', 'Invalid baseSeq')
    if (hashes != null) {
      const entries =
        hashes && typeof hashes === 'object' && !Array.isArray(hashes)
          ? Object.entries(hashes)
          : null
      if (
        !entries ||
        entries.length === 0 ||
        entries.length > 64 ||
        !(path in hashes)
      )
        throw new PreviewError(400, 'bad-request', 'Invalid hashes')
      for (const [key, value] of entries) {
        if (
          normalizePath(key) !== key ||
          !value ||
          typeof value.before !== 'string' ||
          typeof value.after !== 'string' ||
          !HASH.test(value.before) ||
          !HASH.test(value.after)
        )
          throw new PreviewError(400, 'bad-request', 'Invalid hashes')
      }
    }
    if (!Array.isArray(edits) || edits.length > LIMITS.editsPerBatch)
      throw new PreviewError(400, 'bad-request', 'Invalid edits')
    const position = p =>
      Array.isArray(p) &&
      p.length === 2 &&
      p.every(n => Number.isSafeInteger(n) && n >= 0 && n < 2 ** 31)
    let textBytes = 0
    for (const edit of edits) {
      const { from, to, text } = edit ?? {}
      if (
        !position(from) ||
        !position(to) ||
        typeof text !== 'string' ||
        from[0] > to[0] ||
        (from[0] === to[0] && from[1] > to[1])
      )
        throw new PreviewError(400, 'bad-request', 'Invalid edit')
      // a paste above the per-text limit is not malformed: the client falls back to a document sync
      if (text.length > LIMITS.editTextBytes)
        throw new PreviewError(413, 'edits-too-large', 'Edit text is too large')
      const bytes = Buffer.byteLength(text)
      if (bytes > LIMITS.editTextBytes)
        throw new PreviewError(413, 'edits-too-large', 'Edit text is too large')
      textBytes += bytes
      if (textBytes > LIMITS.batchTextBytes)
        throw new PreviewError(
          413,
          'edits-too-large',
          'Edit batch is too large'
        )
    }
    return textBytes
  }

  applyEdits({ doc, baseSeq, edits, hashes }) {
    trace('sess.edits.recv', { n: edits?.length })
    this.touch()
    if (!this.buckets.edits())
      return Promise.reject(
        new PreviewError(429, 'rate-limited', 'Too many edit batches')
      )
    this._cancelPrepare()
    let queued
    try {
      queued = this._checkEditShape(doc, baseSeq, edits, hashes)
    } catch (error) {
      return Promise.reject(error)
    }
    if (this.queuedEditBytes + queued > LIMITS.queuedEditBytes)
      return Promise.reject(
        new PreviewError(429, 'rate-limited', 'Too many queued edits')
      )
    // The engine is not reading: nothing more is accepted until it has caught up (or has been restarted).
    if (this.stdinPending > LIMITS.engineStdinBytes)
      return Promise.reject(this._engineBusy())
    this.queuedEditBytes += queued
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.queuedEditBytes -= queued
    }
    // queued bytes stay counted until this batch's engine writes completed (or failed)
    return this._enqueue(async () => {
      try {
        return await this._applyEditBatch({ doc, baseSeq, edits, hashes })
      } finally {
        release()
      }
    })
  }

  _engineBusy() {
    return new PreviewError(
      429,
      'engine-busy',
      'The preview engine is not keeping up with the edits'
    )
  }

  async _applyEditBatch({ doc, baseSeq, edits, hashes }) {
    if (this.closed || !this.started)
      throw new PreviewError(409, 'resync', 'No project loaded', {
        resync: true,
      })
    const path = normalizePath(doc)
    // With content hashes, the hashes decide (below). Without them the sequence decides.
    if (!this.docs.has(path) || (hashes == null && baseSeq !== this.seq))
      throw new PreviewError(409, 'resync', 'Out of sync', {
        resync: true,
        sequence: this.seq,
      })
    if (hashes != null) {
      const verdict = this._judgeHashes(hashes)
      if (verdict.state === 'duplicate')
        return {
          sequence: this.seq,
          incarnation: this.incarnation,
          duplicate: true,
        }
      if (verdict.state === 'diverged')
        throw new PreviewError(
          409,
          'diverged',
          'Document differs from the edit batch base',
          {
            paths: verdict.paths,
            sequence: this.seq,
            incarnation: this.incarnation,
            generation: this.engineGeneration,
          }
        )
    }
    // Validate the whole batch against a temporary copy before the engine sees any of it.
    const current = this._docModel(path)
    if (!current)
      throw new PreviewError(409, 'resync', 'Out of sync', {
        resync: true,
        sequence: this.seq,
      })
    const projectBytes = bytes =>
      this.baseTotal + this._overlayDelta(path) + (bytes - current.origBytes)
    const next = current.applied(edits, {
      limit: bytes => {
        if (bytes > LIMITS.fileBytes)
          throw new PreviewError(
            413,
            'file-too-large',
            `File too large: ${path}`
          )
        if (projectBytes(bytes) > LIMITS.totalBytes)
          throw new PreviewError(413, 'project-too-large', 'Project too large')
      },
    })
    // The caller's own result hash must match what the batch really produced, checked before the engine sees
    // any command: a conversion bug on either side must not persist silently.
    const expected = hashes?.[path]?.after
    if (expected != null && next.hash() !== expected)
      throw new PreviewError(
        409,
        'diverged',
        'The edit batch does not produce the announced document',
        {
          paths: [path],
          sequence: this.seq,
          incarnation: this.incarnation,
          generation: this.engineGeneration,
        }
      )
    // Serialize everything first: the whole batch is either handed to the engine or rejected, never half sent.
    const prefix = `${MOUNT}/${path}`
    const lines = edits.map(
      ({ from, to, text }) =>
        `${JSON.stringify(['change-range', prefix, from[0], from[1], to[0], to[1], text])}\n`
    )
    const total = lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0)
    if (this.stdinBlocked) {
      try {
        await this._drained()
      } catch {
        throw this._stalled()
      }
    }
    if (
      this.stdinPending > 0 &&
      this.stdinPending + total > LIMITS.engineStdinBytes
    )
      throw this._engineBusy()
    if (!this.stream || this.closed) throw this._stalled()
    const writes = lines.map(line => this._writeLine(line))
    // From here on the batch is part of the session: a restart (also one forced by a failed write below)
    // starts from `_currentFiles()`, which includes it.
    this.docModels.set(path, next)
    this.editedSincePidsProbe = true
    writes.push(this._barrier())
    this.docEditSeq.set(path, this.clientSeq)
    const editedId = this.lastFiles?.get(path)?.id
    if (editedId !== undefined) this.docEditId.set(path, editedId)
    else this.docEditId.delete(path)
    this.announce('invalidated', { revision: this.state?.revision ?? 0 })
    this._scheduleIdleDiscovery()
    // bytes count as queued until the engine has taken them; a failed or stalled write has already marked the
    // engine broken and queued its replacement
    await Promise.allSettled(writes)
    trace('sess.edits.done', { seq: this.clientSeq })
    return { sequence: this.clientSeq, incarnation: this.incarnation }
  }

  /**
   * Compare the current text hash of every doc of a batch with its `before` / `after` hashes: 'apply' (all at
   * before), 'duplicate' (all at after: the batch is already reflected) or 'diverged' (+ the paths that match
   * neither, or, in a mixed state, the paths that are not at before).
   */
  _judgeHashes(hashes) {
    const entries = Object.entries(hashes).map(([path, { before, after }]) => ({
      path,
      before,
      after,
      now: this._docModel(path)?.hash() ?? null,
    }))
    if (entries.every(e => e.now === e.before)) return { state: 'apply' }
    if (entries.every(e => e.now === e.after)) return { state: 'duplicate' }
    let off = entries.filter(e => e.now !== e.before && e.now !== e.after)
    if (off.length === 0) off = entries.filter(e => e.now !== e.before)
    return { state: 'diverged', paths: off.map(e => e.path) }
  }

  /** The model of the current text of a doc, built from the last put on first use. */
  _docModel(path) {
    let model = this.docModels.get(path)
    if (model) return model
    const file = this.lastFiles?.get(path)
    if (!file || file.kind !== 'doc') return null
    model = new DocModel(file.content.toString('utf8'))
    this.docModels.set(path, model)
    return model
  }

  /** Bytes added or removed by edits since the last put, over all docs except `except`. */
  _overlayDelta(except) {
    let delta = 0
    for (const [path, model] of this.docModels)
      if (path !== except) delta += model.bytes - model.origBytes
    return delta
  }

  _sendTheme(dark) {
    if (dark) this._send('theme', [0.11, 0.11, 0.12], [0.88, 0.88, 0.9])
    else this._send('theme', [1, 1, 1], [0, 0, 0])
    this.themeApplied = dark
  }

  /** `this.dark` is the wanted theme; `themeApplied` what the current engine process has. */
  _setTheme(dark) {
    return this._enqueue(async () => {
      this._assertOpen()
      this.dark = dark
      if (this.themeApplied === dark) return
      this._cancelPrepare()
      this._sendTheme(dark)
      this.seq += 1
      this._send('preview-barrier', this.seq)
      this.announce('invalidated', { revision: this.state?.revision ?? 0 })
    })
  }

  // ------------------------------------------------------------------ pages

  async _renderLoop(spec) {
    let last
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.closed)
        throw new PreviewError(410, 'no-session', 'Preview session is closed')
      const current = this.state
      if (
        !current ||
        current.revision !== spec.rev ||
        current.sequence !== spec.seq
      )
        throw this._stale()
      const key = JSON.stringify([
        spec.cmd,
        spec.page,
        spec.w,
        spec.rev,
        spec.seq,
      ])
      try {
        const result = await this._request(
          'render',
          id => {
            const args = [spec.cmd, id, spec.page, spec.w, spec.rev, spec.seq]
            if (spec.cmd === 'preview-auto') args.push(VECTOR_LIMIT)
            this._send(...args)
          },
          {
            internal: spec.internal,
            key,
            expect: {
              revision: spec.rev,
              sequence: spec.seq,
              page: spec.page,
              png: spec.cmd === 'preview-render',
            },
          }
        )
        this.rendered.add(`${spec.rev}:${spec.seq}:${spec.page}`)
        if (this.rendered.size > 1000)
          this.rendered.delete(this.rendered.keys().next().value)
        return result
      } catch (error) {
        last = error
        if (error.code !== 'retry') throw error
        await sleep(25 * (attempt + 1))
      }
    }
    throw this._stale(last?.message || 'Preview kept changing')
  }

  /** `gen` of a request must be the current engine generation (revisions are engine-local). */
  _checkGeneration(gen, generation = this.engineGeneration) {
    if (gen != null && !Number.isSafeInteger(gen))
      throw new PreviewError(400, 'bad-request', 'Invalid generation')
    if (
      (gen != null && gen !== this.engineGeneration) ||
      generation !== this.engineGeneration
    )
      throw this._stale('Stale engine generation')
  }

  _stale(message = 'Stale revision') {
    return new PreviewError(409, 'stale', message, {
      currentRevision: this.state?.revision,
      generation: this.engineGeneration,
      incarnation: this.incarnation,
    })
  }

  getPage(request) {
    this.touch()
    // `requestId`: lets the caller cancel the request (cancelRequest) while its page walk is running
    const requestId = request?.requestId
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      requestId.length > MAX_REQUEST_ID
    )
      return this._foreground(() => this._getPage(request))
    const ticket = { cancelled: this.earlyCancels.delete(requestId) }
    this.pageRequests.set(requestId, ticket)
    return this._foreground(() => this._getPage(request, ticket)).finally(
      () => {
        if (this.pageRequests.get(requestId) === ticket)
          this.pageRequests.delete(requestId)
      }
    )
  }

  /**
   * The caller of page request `requestId` went away (HTTP abort). The page walk of that request stops before
   * its next probe. A walk that other callers still wait for goes on, because every caller walks (and is
   * cancelled) on its own while identical probes are shared through the render slot. A cancel that arrives
   * before its request is remembered briefly (bounded).
   */
  cancelRequest({ requestId } = {}) {
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      requestId.length > MAX_REQUEST_ID
    )
      throw new PreviewError(400, 'bad-request', 'Invalid request id')
    const ticket = this.pageRequests.get(requestId)
    if (ticket) {
      ticket.cancelled = true
      return { cancelled: true }
    }
    this.earlyCancels.set(requestId, Date.now())
    if (this.earlyCancels.size > MAX_EARLY_CANCELS)
      this.earlyCancels.delete(this.earlyCancels.keys().next().value)
    return { cancelled: false }
  }

  _checkCancelled(ticket) {
    if (ticket?.cancelled)
      throw new PreviewError(499, 'cancelled', 'Request cancelled')
  }

  async _getPage(
    { page, rev, w, dark = false, format, discover = false, have, gen },
    ticket
  ) {
    this.touch()
    trace('sess.page.recv', { page, rev, w })
    if (!Number.isSafeInteger(page) || page < 0 || page > LIMITS.maxPage)
      throw new PreviewError(400, 'bad-request', 'Invalid page')
    if (!Number.isSafeInteger(w) || w < 1 || w > LIMITS.maxWidth)
      throw new PreviewError(400, 'bad-request', 'Invalid width')
    if (rev != null && !Number.isSafeInteger(rev))
      throw new PreviewError(400, 'bad-request', 'Invalid revision')
    if (!this.buckets.pages())
      throw new PreviewError(429, 'rate-limited', 'Too many page requests')
    this._assertOpen()
    this._checkGeneration(gen)
    // files not uploaded yet: the client retries shortly (not a lost session)
    if (!this.started)
      throw new PreviewError(409, 'not-ready', 'No project loaded')
    const generation = this.engineGeneration
    this.lastPageAt = Date.now()
    if (Boolean(dark) !== this.dark || Boolean(dark) !== this.themeApplied)
      await this._setTheme(Boolean(dark))
    this._checkGeneration(null, generation)
    const state = await this._waitState(s => s.sequence >= this.seq)
    trace('sess.page.stateReady', {
      page,
      rev: state.revision,
      seq: state.sequence,
    })
    // An older revision is answered with the newest one (X-TP-Revision says
    // which); only a revision from the future is an error.
    if (rev != null && rev > state.revision) throw this._stale()
    await this._assertPageExists(page, state, ticket)
    this._checkCancelled(ticket)
    const spec = {
      cmd: format === 'png' ? 'preview-render' : 'preview-auto',
      page,
      w,
      rev: state.revision,
      seq: state.sequence,
    }
    let result
    try {
      try {
        result = await this._renderLoop(spec)
      } catch (error) {
        // unsafe or unrepairable SVG: ask for the PNG, which must really be one (checked on arrival)
        if (error.code !== 'unsafe-svg') throw error
        result = await this._renderLoop({ ...spec, cmd: 'preview-render' })
      }
    } catch (error) {
      if (error.code === 'no-page') {
        // page 0 vanished after the document had pages: a stuck engine (exhausted pids) or a broken document
        if (page === 0 && this.peakPages > 0) void this._probePids(true)
        error.extra = { pageCount: this.state?.pageCount ?? 0 }
        this._noteEnd(spec)
      }
      throw error
    }
    // a restart while the image was on its way: its revision belongs to another engine
    this._checkGeneration(null, generation)
    // The page count probe typesets to the end of the document (a forked checkpoint process per page), so it
    // only runs when the viewer asks for it: first load, scrolled near the end, or after typing stopped.
    if (discover) {
      this.discoverWanted = true
      this._scheduleDiscovery(30)
    }
    trace('sess.page.done', {
      page,
      rev: spec.rev,
      mime: result.header.mime,
      bytes: result.bytes.length,
    })
    const reply = this._pageResult(page, result, generation)
    reply.etag = pageEtag(reply)
    // The client already shows these exact bytes, so skip the body. The render itself is cheap because of the
    // engine's page export cache, but the transfer is 150-500 KB per page and edit.
    if (typeof have === 'string' && have === reply.etag)
      return { ...reply, bytes: Buffer.alloc(0), unchanged: true }
    return reply
  }

  /**
   * The engine never answers a request for a page far past the end of the document (only for the first page
   * past it), so a page beyond the known count must not reach it. A final count (`complete`) answers at once;
   * otherwise the undiscovered pages are typeset in order (the same walk as the page count discovery) until the
   * page exists or the end shows. A page that is merely not typeset yet is never a 404.
   */
  async _assertPageExists(page, state, ticket) {
    const generation = this.engineGeneration
    const missing = () =>
      new PreviewError(404, 'no-page', 'No such page', {
        pageCount: this.state?.pageCount ?? 0,
      })
    let current = state
    while (page >= current.pageCount) {
      if (current.complete) throw missing()
      if (page === current.pageCount) return // the engine answers this one itself
      // nobody waits for this walk any more: stop before the next probe
      this._checkCancelled(ticket)
      const probe = {
        cmd: 'preview-render',
        page: current.pageCount,
        w: 32,
        rev: current.revision,
        seq: current.sequence,
        internal: true,
      }
      try {
        await this._renderLoop(probe)
      } catch (error) {
        if (error.code === 'no-page') {
          this._noteEnd(probe)
          this._checkGeneration(null, generation)
          throw missing()
        }
        throw error
      }
      this._checkGeneration(null, generation)
      this._checkCancelled(ticket)
      // the engine publishes the grown count right after the image
      const known = probe.page
      current = await this._waitState(
        s => s.pageCount > known || s.complete || s.sequence !== probe.seq
      )
      if (current.sequence !== probe.seq || current.revision !== probe.rev)
        throw this._stale()
    }
  }

  _pageResult(page, { header, bytes }, generation) {
    const state = this.state
    const okMime =
      header.mime === 'image/svg+xml' || header.mime === 'image/png'
    if (
      !okMime ||
      header.page !== page ||
      bytes.length !== header.byteLength ||
      bytes.length === 0 ||
      (header.mime === 'image/png' &&
        !bytes.subarray(0, 8).equals(PNG_MAGIC)) ||
      (header.mime === 'image/svg+xml' &&
        !(isSvgSafe(bytes) && svgLooksWellFormed(bytes)))
    )
      throw new PreviewError(
        502,
        'bad-image',
        'Invalid texpresso image response'
      )
    const bounds = header.bounds
    if (
      !Array.isArray(bounds) ||
      bounds.length !== 4 ||
      !bounds.every(Number.isFinite)
    )
      throw new PreviewError(502, 'bad-image', 'Invalid page bounds')
    const { links, destinations } = sanitizeLinks(header.annotations)
    const textBounds =
      Array.isArray(header.textBounds) &&
      header.textBounds.length === 4 &&
      header.textBounds.every(Number.isFinite)
        ? header.textBounds
        : null
    const meta = {
      page,
      revision: header.revision,
      generation,
      incarnation: this.incarnation,
      bounds,
      textBounds,
      links,
      destinations,
      mime: header.mime,
    }
    this.meta.set(`${generation}:${header.revision}:${page}`, meta)
    if (this.meta.size > 300) this.meta.delete(this.meta.keys().next().value)
    return {
      mime: header.mime,
      bytes,
      revision: header.revision,
      generation,
      incarnation: this.incarnation,
      sequence: header.sequence,
      bounds,
      links,
      meta,
      pageCount: state?.pageCount ?? 0,
      complete: Boolean(state?.complete),
    }
  }

  getPageMeta({ page, rev, gen }) {
    this.touch()
    this._checkGeneration(gen)
    const meta = this.meta.get(
      `${this.engineGeneration}:${rev ?? this.state?.revision}:${page}`
    )
    if (!meta)
      throw new PreviewError(404, 'no-meta', 'No metadata for that page')
    return { ...meta }
  }

  // ----------------------------------------------------- page count discovery

  _scheduleDiscovery(delay) {
    if (this.closed || this.discoveryTimer || !this.started) return
    this.discoveryTimer = setTimeout(() => {
      this.discoveryTimer = null
      void this._discover().catch(() => {})
    }, delay)
    this.discoveryTimer.unref?.()
  }

  _noteEnd(spec) {
    // A request for a page past the end tells the exact count.
    const state = this.state
    if (
      state &&
      !state.complete &&
      spec.page >= state.pageCount &&
      state.sequence === spec.seq
    )
      this._setState({ ...state, complete: true })
  }

  _scheduleIdleDiscovery() {
    if (!this.lastPageAt) return
    clearTimeout(this.idleDiscoveryTimer)
    this.idleDiscoveryTimer = setTimeout(() => {
      this.idleDiscoveryTimer = null
      this.discoverWanted = true
      this._scheduleDiscovery(0)
    }, IDLE_DISCOVERY_MS)
    this.idleDiscoveryTimer.unref?.()
  }

  async _discover() {
    if (this.discovering) return
    this.discovering = true
    try {
      for (let i = 0; i < LIMITS.maxPage; i++) {
        const state = this.state
        if (this.closed || !state) return
        if (state.complete) {
          this.discoverWanted = false
          return
        }
        if (state.sequence < this.seq) return
        if (this.slot || this.foreground > 0) {
          // a viewer request is active: try again once it is done
          this._scheduleDiscovery(250)
          return
        }
        const spec = {
          cmd: 'preview-render',
          page: state.pageCount,
          w: 32,
          rev: state.revision,
          seq: state.sequence,
          internal: true,
        }
        try {
          await this._renderLoop(spec)
        } catch (error) {
          if (error.code === 'no-page') {
            // the engine normally publishes complete:true itself
            await sleep(100)
            this._noteEnd(spec)
            this.discoverWanted = false
          }
          return
        }
      }
    } finally {
      this.discovering = false
    }
  }

  // ----------------------------------------------------------- edit prewarming

  /** Abort an outstanding preparation (foreground work and edits always win). */
  _cancelPrepare() {
    const entry = this.preparing
    if (!entry) return
    this.preparing = null
    try {
      this._send('preview-prepare-cancel', entry.id)
    } catch {}
    this._settle(entry, 'resolve', 'cancelled')
  }

  /**
   * Prepare the engine for an edit at the caret `{line, column}` (0-based, UTF-16 column like /edits) of
   * `doc`: `preview-prepare` replays to a checkpoint right before it. Best effort and never ahead of real
   * work: nothing is sent while edits, page or synctex requests are queued or running. The answer is a
   * status string: ready | cached | skipped | cancelled (engine), busy | stale | rate-limited | timeout.
   */
  async prepare({ doc, line, column, baseSeq }) {
    this.touch()
    const path = normalizePath(doc)
    const position = n => Number.isSafeInteger(n) && n >= 0 && n < 2 ** 31
    if (
      !position(line) ||
      !position(column) ||
      (baseSeq != null && !Number.isSafeInteger(baseSeq))
    )
      throw new PreviewError(400, 'bad-request', 'Invalid caret position')
    if (!this.buckets.prepare())
      return { incarnation: this.incarnation, status: 'rate-limited' }
    this._assertOpen()
    if (!this.started || this.starting || this.recovering)
      return { incarnation: this.incarnation, status: 'skipped' }
    if (!this.docs.has(path))
      throw new PreviewError(404, 'no-source', 'Unknown source file')
    const state = this.state
    if (!state || (baseSeq != null && baseSeq !== this.seq))
      return { incarnation: this.incarnation, status: 'stale' }
    if (
      this.queueDepth > 0 ||
      this.foreground > 0 ||
      this.slot ||
      this.discovering ||
      state.sequence !== this.seq
    )
      return { incarnation: this.incarnation, status: 'busy' }
    const text =
      this.docModels.get(path)?.text ??
      this.lastFiles?.get(path)?.content.toString('utf8')
    if (text === undefined)
      return { incarnation: this.incarnation, status: 'skipped' }
    const offset = utf8OffsetOf(text, line, column)
    const key = `${path}\0${this.seq}\0${Math.floor(offset / PREPARE_BUCKET_BYTES)}`
    if (this.prepared.has(key))
      return { incarnation: this.incarnation, status: 'cached', offset }
    this._cancelPrepare()
    const entry = { cancelled: false }
    this.rendered.clear()
    const request = this._request(
      'prepare',
      id => {
        entry.id = id
        this._send(
          'preview-prepare',
          id,
          `${MOUNT}/${path}`,
          offset,
          state.revision,
          state.sequence
        )
      },
      { internal: true, timeoutMs: PREPARE_WATCHDOG_MS }
    )
    this.preparing = this.requests.get(entry.id) ?? null
    let status
    try {
      status = await request
    } catch (error) {
      if (error.code !== 'timeout') throw error
      // the engine never answered: stop it before it blocks foreground work
      if (this.preparing?.id === entry.id) this.preparing = null
      try {
        this._send('preview-prepare-cancel', entry.id)
      } catch {}
      return { incarnation: this.incarnation, status: 'timeout', offset }
    }
    if (this.preparing?.id === entry.id) this.preparing = null
    if (status === 'ready' || status === 'cached') {
      // only while no edit intervened: the key carries the barrier sequence
      this.prepared.set(key, true)
      if (this.prepared.size > PREPARE_CACHE_SIZE)
        this.prepared.delete(this.prepared.keys().next().value)
    }
    return { incarnation: this.incarnation, status, offset }
  }

  // ---------------------------------------------------------------- synctex

  inverse(request) {
    this.touch()
    return this._foreground(() => this._inverse(request))
  }

  async _inverse({ rev, page, x, y, gen }) {
    this.touch()
    this._assertOpen()
    if (!this.started)
      throw new PreviewError(410, 'no-session', 'No project loaded')
    this._checkGeneration(gen)
    const generation = this.engineGeneration
    if (
      !Number.isSafeInteger(page) ||
      page < 0 ||
      page > LIMITS.maxPage ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      (rev != null && !Number.isSafeInteger(rev))
    )
      throw new PreviewError(400, 'bad-request', 'Invalid inverse request')
    const state = this.state
    if (!state || (rev != null && rev !== state.revision)) throw this._stale()
    const meta = this.meta.get(`${generation}:${state.revision}:${page}`)
    if (meta?.textBounds) {
      const [x0, y0, x1, y1] = meta.textBounds
      if (x < x0 - 1 || x > x1 + 1 || y < y0 - 1 || y > y1 + 1)
        throw new PreviewError(
          404,
          'outside-text',
          'Click is outside the text area'
        )
    }
    if (!this.rendered.has(`${state.revision}:${state.sequence}:${page}`)) {
      await this._assertPageExists(page, state)
      // typeset the page again so that the engine has its SyncTeX data (cheap: the page export is cached)
      await this._renderLoop({
        cmd: 'preview-render',
        page,
        w: RESTORE_RENDER_WIDTH,
        rev: state.revision,
        seq: state.sequence,
        internal: true,
      })
    }
    const reply = await this._request(
      'rpc',
      id =>
        this._send(
          'preview-inverse-precise',
          id,
          state.revision,
          state.sequence,
          page,
          x,
          y,
          null,
          false
        ),
      { timeoutMs: 8000 }
    )
    this._checkGeneration(null, generation)
    const location = reply[5]
    const prefix = `${MOUNT}/`
    if (
      !location ||
      typeof location.file !== 'string' ||
      !location.file.startsWith(prefix)
    )
      throw new PreviewError(
        404,
        'no-source',
        'No project source at that position'
      )
    const result = {
      file: location.file.slice(prefix.length),
      line: location.line,
      generation,
      incarnation: this.incarnation,
    }
    if (Number.isInteger(location.column) && location.column > 0)
      result.column = location.column
    if (typeof location.word === 'string' && location.word)
      result.word = location.word.slice(0, 256)
    return result
  }

  forward(request) {
    this.touch()
    return this._foreground(() => this._forward(request))
  }

  async _forward({ file, line, column, gen }) {
    this.touch()
    this._assertOpen()
    if (!this.started)
      throw new PreviewError(410, 'no-session', 'No project loaded')
    this._checkGeneration(gen)
    const generation = this.engineGeneration
    const path = normalizePath(file)
    if (!this.docs.has(path))
      throw new PreviewError(404, 'no-source', 'Unknown source file')
    if (!Number.isSafeInteger(line) || line < 1 || line > 10_000_000)
      throw new PreviewError(400, 'bad-request', 'Invalid line')
    if (column != null && (!Number.isSafeInteger(column) || column < 0))
      throw new PreviewError(400, 'bad-request', 'Invalid column')
    await this._waitState(s => s.sequence >= this.seq)
    // a newer search replaces an older one in the engine
    const reply = await this._request(
      'rpc',
      id =>
        this._send(
          'preview-search-precise',
          id,
          `${MOUNT}/${path}`,
          line,
          this.seq,
          0
        ),
      { timeoutMs: 20_000 }
    )
    this._checkGeneration(null, generation)
    const [, , , , page, x, y, rects] = reply
    if (
      !Number.isInteger(page) ||
      page < 0 ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    )
      throw new PreviewError(
        404,
        'no-position',
        'No page position for that source line'
      )
    return {
      generation,
      incarnation: this.incarnation,
      page,
      x,
      y,
      rects: (Array.isArray(rects) ? rects : [])
        .filter(
          r => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite)
        )
        .slice(0, 128),
    }
  }

  // ---------------------------------------------------------------- closing

  async dispose(reason = 'closed') {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.discoveryTimer)
    clearTimeout(this.idleDiscoveryTimer)
    clearInterval(this.pidsTimer)
    this._rejectAll(
      new PreviewError(410, 'no-session', 'Preview session closed')
    )
    this.announce('closed', { reason })
    await this._removeEngine()
    this.emit('disposed')
    this.removeAllListeners('event')
  }
}

/** Token bucket: capacity tokens, refilled at `perSecond`. */
function bucket(capacity, perSecond) {
  let tokens = capacity
  let last = Date.now()
  return () => {
    const now = Date.now()
    tokens = Math.min(capacity, tokens + ((now - last) / 1000) * perSecond)
    last = now
    if (tokens < 1) return false
    tokens -= 1
    return true
  }
}
