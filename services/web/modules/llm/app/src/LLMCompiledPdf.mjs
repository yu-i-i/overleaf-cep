import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { projectSourcePath } from './LLMProjectFiles.mjs'
import { maxMediaBytes } from '../../common/chat-media.mjs'
import { MAX_DIAGNOSTIC_BYTES, rawLogExcerpt } from '../../common/compilation-report.mjs'

const exec = promisify(execFile)
const MAX_PAGE_BYTES = 512 * 1024
const PDF_TIMEOUT_MS = 15_000
const PDF_MAX_DIMENSION = 1024

const MAX_DIAGNOSTIC_LOCATIONS = 8

function isTypesettingDiagnostic(entry) {
  return entry.severity === 'typesetting' || /\b(?:Overfull|Underfull)\s+\\[hv]box\b/i.test(entry.message)
}

function diagnosticLocation(entry) {
  let file
  try { file = projectSourcePath(entry.file?.replace(/^\/compile\//, '').replace(/^\/(?=[^/]+$)/, '').replace(/\/\.\//g, '/')) } catch { return null }
  const reported = `${entry.message}\n${entry.raw || ''}`.match(/(?:at|in) lines? (\d+)(?:\s*--\s*(\d+))?/i)
  const line = Number(reported?.[1] ?? entry.line)
  const endLine = Number(reported?.[2] ?? entry.endLine ?? line)
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(endLine) || endLine < line) return null
  return { file, line, endLine }
}

function readReport(result) {
  if (!result || typeof result !== 'object' || typeof result.error === 'string') return null
  const { compiling, stale, logsReady, diagnostics, truncated, compileError } = result
  if (![compiling, stale, logsReady].every(value => typeof value === 'boolean') || !Array.isArray(diagnostics)) return null
  const report = { compiling, stale, logsReady, diagnostics: [], truncated: truncated === true,
    ...(typeof compileError === 'string' && { compileError: compileError.slice(0, 500) }) }
  let bytes = 0
  if (report.compileError && !diagnostics.some(entry => entry?.severity === 'error')) {
    report.rawLogAvailable = typeof result.rawLog === 'string' && Boolean(result.rawLog.trim())
    if (report.rawLogAvailable) {
      const excerpt = rawLogExcerpt(result.rawLog)
      Object.assign(report, excerpt, { rawLogTruncated: excerpt.rawLogTruncated || result.rawLogTruncated === true })
      bytes += Buffer.byteLength(report.rawLog || '')
    }
  }
  for (const entry of diagnostics) {
    if (!entry || typeof entry.message !== 'string') return null
    const item = {
      file: typeof entry.file === 'string' ? entry.file.slice(0, 1024) : null,
      line: Number.isSafeInteger(entry.line) && entry.line > 0 ? entry.line : null,
      ...(Number.isSafeInteger(entry.endLine) && entry.endLine > 0 && { endLine: entry.endLine }),
      severity: typeof entry.severity === 'string' ? entry.severity.slice(0, 32) : 'unknown',
      message: entry.message.slice(0, 2000),
      ...(typeof entry.raw === 'string' && { raw: entry.raw.slice(0, 1500) }),
    }
    bytes += Buffer.byteLength(JSON.stringify(item))
    if (bytes > MAX_DIAGNOSTIC_BYTES || report.diagnostics.length >= 100) { report.truncated = true; break }
    report.diagnostics.push(item)
  }
  return report
}

// The build is a reference to existing compiled output, not a URL or a
// model-supplied path. Project and user IDs always come from the HTTP request.
export function readCompiledContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const report = readReport(value.report)
  if (!report) return null
  const build = value.build
  let compiled
  if (build && typeof build === 'object' &&
      typeof build.buildId === 'string' && /^[a-f0-9]+-[a-f0-9]+$/i.test(build.buildId) && build.buildId.length <= 128 &&
      typeof build.editorId === 'string' && /^[a-f0-9-]{1,128}$/i.test(build.editorId) &&
      (build.clsiServerId == null || typeof build.clsiServerId === 'string' && build.clsiServerId.length <= 256)) {
    compiled = { buildId: build.buildId, editorId: build.editorId, clsiServerId: build.clsiServerId || undefined }
  }
  return { report, build: compiled, fresh: Boolean(compiled && value.fresh === true && !report.stale && !report.compiling &&
    report.logsReady && !report.compileError && !report.diagnostics.some(entry => entry.severity === 'error')) }
}

// Poppler is already installed in the Overleaf CE base image. Use only a
// server-created temporary file, fixed executable names and numeric arguments.
async function pdfCommand(command, args, signal, maxBuffer, encoding = 'utf8') {
  const { stdout } = await exec(command, args, {
    signal, timeout: PDF_TIMEOUT_MS, maxBuffer, encoding,
    env: { ...process.env, LC_ALL: 'C' },
  })
  return stdout
}

export function pdfPoint(info, page, x, y) {
  if (![x, y].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100)) return null
  const crop = info.match(new RegExp(`^Page\\s+${page}\\s+CropBox:\\s+([^\\n]+)`, 'm'))?.[1]
  const rotation = Number(info.match(new RegExp(`^Page\\s+${page}\\s+rot:\\s+(\\d+)`, 'm'))?.[1])
  const box = crop?.trim().split(/\s+/).map(Number)
  if (box?.length !== 4 || !box.every(Number.isFinite) || box[2] <= box[0] || box[3] <= box[1]) return null
  const [left, bottom, right, top] = box
  const w = right - left, h = top - bottom
  const u = x / 100, v = y / 100
  // Match PDF.js' conversion to PDF coordinates and the existing SyncTeX
  // viewer convention v = cropBox.top - pdfY, including rotated pages.
  const point = { 0: [left + w*u, h*v], 90: [left + w*v, h*(1-u)],
    180: [left + w*(1-u), h*(1-v)], 270: [left + w*(1-v), h*u] }[rotation]
  return point && { h: point[0].toFixed(2), v: point[1].toFixed(2) }
}

// The compiled PDF is fetched at most once per turn, lazily. No process-wide
// cache, Redis data, browser callback, or session is needed.
export function createCompiledPdfInspection(context, { fetchPdf, sync, signal, debug = () => {} }) {
  let directory, loaded
  const pages = new Map()
  const mappedLocations = new Map()
  const trace = (stage, details = {}) => debug({ stage, at: Date.now(), ...details })
  const load = () => loaded ??= (async () => {
    signal.throwIfAborted()
    if (!context.build) throw new Error('No compiled PDF build is available.')
    const started = Date.now()
    directory = await mkdtemp(join(tmpdir(), 'llm-compiled-pdf-'))
    const filename = join(directory, 'output.pdf')
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(PDF_TIMEOUT_MS)])
    trace('pdf_fetch_started', { buildId: context.build.buildId })
    const stream = await fetchPdf(context.build, downloadSignal)
    let bytes = 0
    await pipeline(stream, async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length
        if (bytes > maxMediaBytes) throw new Error('Compiled PDF exceeds the inspection size limit.')
        yield chunk
      }
    }, createWriteStream(filename, { mode: 0o600 }), { signal: downloadSignal })
    const info = await pdfCommand('pdfinfo', [filename], signal, 128 * 1024)
    const pageCount = Number(info.match(/^Pages:\s+(\d+)/m)?.[1])
    if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new Error('Invalid compiled PDF.')
    trace('pdf_loaded', { bytes, pageCount, durationMs: Date.now() - started })
    return { filename, pageCount }
  })()

  async function render(page) {
    if (!Number.isSafeInteger(page) || page < 1) return { error: 'Specify a positive PDF page number.' }
    const { filename, pageCount } = await load()
    if (page > pageCount) return { error: `The compiled PDF contains ${pageCount} pages.` }
    if (!pages.has(page)) {
      trace('pdf_render_started', { page })
      const image = await pdfCommand('pdftoppm', ['-f', String(page), '-l', String(page), '-scale-to', String(PDF_MAX_DIMENSION), '-cropbox', '-singlefile', '-jpeg', '-jpegopt', 'quality=80', filename], signal, MAX_PAGE_BYTES, 'buffer')
      // Poppler returns a local buffer. Check it before encoding the page once.
      if (image.length > MAX_PAGE_BYTES || image[0] !== 255 || image[1] !== 216 || image[2] !== 255) {
        return { error: 'The rendered PDF page is invalid or too large.' }
      }
      pages.set(page, { image: image.toString('base64'), page, pageCount, stale: !context.fresh })
    }
    return pages.get(page)
  }

  async function locate({ page, x, y }) {
    if (!context.fresh || !pages.has(page)) return { error: 'Inspect the current, successfully compiled page before locating its source.' }
    const { filename } = await load()
    const info = await pdfCommand('pdfinfo', ['-f', String(page), '-l', String(page), '-box', filename], signal, 128 * 1024)
    const point = pdfPoint(info, page, x, y)
    if (!point) return { error: 'PDF coordinates are unavailable.' }
    const response = await sync(context.build, 'pdf', { page: String(page), ...point })
    for (const item of response?.code || []) {
      if (!Number.isSafeInteger(item.line) || item.line < 1 || typeof item.file !== 'string') continue
      const file = item.file.replace(/^\/compile\//, '').replace(/^(?:\.\/)+/, '').replace(/\/\.\//g, '/')
      if (file && file.length <= 1024 && !file.startsWith('/') && !file.split('/').includes('..') &&
          !/[\\\u0000-\u001f]/.test(file)) return { file, line: item.line, page }
    }
    return { error: 'No project source location found.' }
  }

  async function inspect(operation, args = {}) {
    signal.throwIfAborted()
    const started = Date.now()
    trace('inspection_started', { operation, args })
    try {
      const result = operation === 'get_problems' ? context.report
        : operation === 'render_pdf_page' ? await render(args.page)
        : operation === 'locate_pdf_source' ? await locate(args)
        : { error: 'Unknown inspection operation.' }
      signal.throwIfAborted()
      trace('inspection_completed', { operation, durationMs: Date.now() - started, error: result.error,
        page: result.page, pageCount: result.pageCount, imageBytes: result.image && Buffer.byteLength(result.image, 'base64'), diagnosticCount: result.diagnostics?.length })
      return result
    } catch (error) {
      signal.throwIfAborted()
      trace('inspection_failed', { operation, durationMs: Date.now() - started, errorType: error.name, code: error.code })
      return { error: 'The selected compiled PDF or its SyncTeX data could not be inspected. Recompile if necessary.' }
    }
  }

  // Map warning locations without fetching or rendering another page.
  // Reuse exact build and existing SyncTeX service, and cap extra calls even
  // for documents with many warnings. Ranges that span pages or have ambiguous
  // mappings are not automatically attributed to either page.
  async function sourcePages(file, line) {
    const key = JSON.stringify([file, line])
    if (!mappedLocations.has(key)) {
      mappedLocations.set(key, (async () => {
        try {
          const result = await sync(context.build, 'code', { file, line: String(line), column: '0' })
          signal.throwIfAborted()
          return [...new Set((result?.pdf || []).map(item => item.page).filter(page => Number.isSafeInteger(page) && page > 0))]
        } catch { signal.throwIfAborted(); return [] }
      })())
    }
    return mappedLocations.get(key)
  }

  async function pageDiagnostics(page) {
    if (!context.fresh || !pages.has(page)) return undefined
    const started = Date.now()
    const pageCount = pages.get(page).pageCount
    let incomplete = context.report.truncated
    const candidates = []
    for (const entry of context.report.diagnostics) {
      if (!isTypesettingDiagnostic(entry)) continue
      const location = diagnosticLocation(entry)
      if (location) candidates.push({ entry, location })
      else incomplete = true
    }
    // Overfull boxes are particularly useful for identifying clipped objects.
    candidates.sort((a, b) => Number(/Overfull/i.test(b.entry.message)) - Number(/Overfull/i.test(a.entry.message)))
    const selected = []
    const keys = new Map()
    for (const { entry, location } of candidates) {
      const lines = [...new Set([location.line, location.endLine])]
      const locations = lines.map(line => [location.file, line])
      const missing = locations.filter(args => !keys.has(JSON.stringify(args)))
      if (keys.size + missing.length > MAX_DIAGNOSTIC_LOCATIONS) { incomplete = true; continue }
      for (const args of missing) keys.set(JSON.stringify(args), args)
      selected.push({ entry, location, locations })
    }
    // Run a small batch in parallel rather than adding serial latency per
    // warning. The global location cap bounds all requests for this review.
    const entries = [...keys.values()]
    if (entries.length) trace('inspection_started', { operation: 'get_problems', args: { page } })
    for (let i = 0; i < entries.length; i += 4) {
      await Promise.all(entries.slice(i, i + 4).map(args => sourcePages(...args)))
    }
    const diagnostics = []
    for (const { entry, location, locations } of selected) {
      const matches = await Promise.all(locations.map(args => sourcePages(...args)))
      if (matches.some(found => found.length !== 1 || found[0] > pageCount) || matches.some(found => found[0] !== matches[0][0])) { incomplete = true; continue }
      if (matches[0][0] === page) diagnostics.push({ ...location, severity: entry.severity, message: entry.message })
    }
    trace('page_diagnostics', { page, diagnosticCount: diagnostics.length, mappedLocations: keys.size, incomplete: Boolean(incomplete), durationMs: Date.now() - started })
    if (entries.length) trace('inspection_completed', { operation: 'get_problems', page, durationMs: Date.now() - started, diagnosticCount: diagnostics.length })
    return { page, diagnostics, incomplete: Boolean(incomplete), mapping: 'approximate' }
  }

  // Compilation diagnostics use the same PDF renderer and exact build, with
  // forward SyncTeX instead of reverse SyncTeX.
  async function diagnosticPage(file, line) {
    if (!context.fresh || !file || !Number.isSafeInteger(line) || line < 1) return null
    try {
      const [page] = await sourcePages(file, line)
      if (!page) return null
      const rendered = await inspect('render_pdf_page', { page })
      return rendered.error || rendered.stale ? null : rendered
    } catch {
      signal.throwIfAborted()
      return null
    }
  }

  return { inspect, diagnosticPage, pageDiagnostics, async close() {
    // Operations are awaited before the request exits, including cancellation.
    if (directory) await rm(directory, { recursive: true, force: true })
  } }
}
