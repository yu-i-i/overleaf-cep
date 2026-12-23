import { useCallback, useContext, useEffect, useRef, type ContextType } from 'react'
import { EDITOR_SESSION_ID } from '@/features/pdf-preview/util/metrics'
import type { LogEntry } from '@/features/pdf-preview/util/types'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'
import { MAX_DIAGNOSTIC_BYTES, rawLogExcerpt, surroundingDiagnostics } from '../../../common/compilation-report.mjs'
// The compile request has its own timeout. Allow the subsequent PDF and log
// state updates to arrive before treating preparation as unsuccessful.
const PDF_REVIEW_OUTPUT_WAIT_MS = 15_000

type CompileState = ContextType<typeof DetachCompileContext>

function compiledBuild(state: CompileState) {
  const file = state?.pdfFile
  if (!state?.pdfUrl || !file?.build) return undefined
  return { buildId: file.build, editorId: 'editorId' in file && file.editorId ? file.editorId : EDITOR_SESSION_ID,
    clsiServerId: state.clsiServerId || undefined }
}

export function compiledPdfIdentity(state: CompileState) {
  const build = compiledBuild(state)
  return build && JSON.stringify(build)
}

export function freshCompiledPdf(state: CompileState) {
  return Boolean(compiledBuild(state) && state?.logEntries && !state.uncompiled && !state.hasChanges && !state.editedSinceCompileStarted &&
    !state.compiling && !state.error && !state.stoppedOnFirstError && !state.lastCompileOptions?.draft && !state.logEntries.all.some(entry => entry.level === 'error'))
}

// A review may be requested after an edit or Undo. Use the normal compiler
// once, or join an in-flight compile. The compile promise alone is insufficient:
// the PDF and parsed logs are published asynchronously in the compile context.
export function preparePdfReview(
  getState: () => CompileState,
  subscribe: (listener: () => void) => () => void,
  signal: AbortSignal
): Promise<boolean> {
  const initial = getState()
  if (signal.aborted || !initial) return Promise.resolve(false)
  if (freshCompiledPdf(initial)) return Promise.resolve(true)
  if (initial.isNetworkStalled) return Promise.resolve(false)
  const initialBuild = compiledPdfIdentity(initial)
  return new Promise(resolve => {
    let completed = false
    let compileFinished = false
    let sawCompile = initial.compiling
    let timeout: ReturnType<typeof setTimeout> | undefined
    let unsubscribe = () => {}
    const finish = (ready: boolean) => {
      if (completed) return
      completed = true
      clearTimeout(timeout)
      unsubscribe()
      signal.removeEventListener('abort', abort)
      resolve(ready)
    }
    const abort = () => finish(false)
    const check = () => {
      if (completed) return
      const state = getState()
      if (signal.aborted || !state || state.isNetworkStalled) return finish(false)
      if (state.compiling) {
        sawCompile = true
        clearTimeout(timeout)
        timeout = undefined
        return
      }
      if (freshCompiledPdf(state) && state.logEntries !== initial.logEntries &&
          (compiledPdfIdentity(state) !== initialBuild || state.lastCompileOptions !== initial.lastCompileOptions)) return finish(true)
      if (!sawCompile && !compileFinished) return
      // Do not mistake the previous build's error or pending logs for the
      // result of the compilation. Allow React to publish the new result.
      if ((state.error && state.error !== initial.error) ||
          (state.stoppedOnFirstError && !initial.stoppedOnFirstError) ||
          (state.logEntries !== initial.logEntries && state.logEntries?.all.some(entry => entry.level === 'error'))) return finish(false)
      timeout ??= setTimeout(() => finish(false), PDF_REVIEW_OUTPUT_WAIT_MS)
    }
    unsubscribe = subscribe(check)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) return abort()
    if (!initial.compiling) {
      // A one-off normal compile, without modifying the saved draft setting.
      Promise.resolve().then(() => {
        if (!completed) return initial.startCompile({ draft: false })
      }).then(() => {
        compileFinished = true
        check()
      }, () => finish(false))
    } else {
      check()
    }
  })
}

// Snapshot the initiating editor once; the server does not ask a different
// browser for state or a PDF image while its model loop is running.
export function compiledContext(state: CompileState) {
  if (!state) return undefined
  const stale = Boolean(state.uncompiled || state.editedSinceCompileStarted || state.compiling || state.hasChanges)
  const diagnostics = []
  let bytes = 0
  let truncated = false
  const entries = [...(state.logEntries?.all ?? [])]
  const compileError = state.error || (state.stoppedOnFirstError ? 'stopped-on-first-error' : undefined)
  // The compiler loads raw logs independently of output.pdf. If its parser
  // found no errors, retain the available log rather than reporting success.
  const needsRawLog = Boolean(compileError && !entries.some(entry => entry.level === 'error'))
  const rawLog = needsRawLog && typeof state.rawLog === 'string' && state.rawLog.trim()
    ? rawLogExcerpt(state.rawLog) : undefined
  if (rawLog?.rawLog) bytes += new TextEncoder().encode(rawLog.rawLog).length
  // Preserve actual compilation errors before less important warnings.
  entries.sort((a, b) => Number(b.level === 'error') - Number(a.level === 'error'))
  for (const entry of entries) {
    const range = entry.level === 'typesetting' ? [entry.message, entry.content, entry.raw].join('\n').match(/(?:at|in) lines? (\d+)(?:\s*--\s*(\d+))?/i) : null
    const item = {
      file: entry.file ?? null,
      line: range ? Number(range[1]) : entry.line ?? null,
      ...(range?.[2] && { endLine: Number(range[2]) }),
      severity: entry.level,
      message: String(entry.message || '').slice(0, 2000),
      ...(typeof entry.raw === 'string' && { raw: entry.raw.slice(0, 1500) }),
    }
    bytes += new TextEncoder().encode(JSON.stringify(item)).length
    if (bytes > MAX_DIAGNOSTIC_BYTES || diagnostics.length >= 100) { truncated = true; break }
    diagnostics.push(item)
  }
  const report = { compiling: Boolean(state.compiling), stale, logsReady: Boolean(state.logEntries),
    diagnostics, truncated, ...(typeof compileError === 'string' && { compileError }),
    ...(needsRawLog && { rawLogAvailable: Boolean(rawLog), ...rawLog }) }
  return { report, build: compiledBuild(state), fresh: freshCompiledPdf(state) }
}

export function useLLMCompileContext() {
  const compile = useContext(DetachCompileContext)
  const current = useRef(compile)
  current.current = compile
  const listeners = useRef(new Set<() => void>())
  useEffect(() => {
    for (const listener of listeners.current) listener()
  }, [compile])
  const prepareReview = useCallback((signal: AbortSignal) => preparePdfReview(() => current.current, listener => {
    listeners.current.add(listener)
    return () => { listeners.current.delete(listener) }
  }, signal), [])
  return { current, prepareReview }
}

export function useCompileDiagnosticContext() {
  const { current } = useLLMCompileContext()
  return useCallback((entry: LogEntry) => {
    const state = current.current
    const entries = state?.logEntries?.all ?? []
    const index = entries.findIndex(item => item === entry || (
      entry.key && item.key === entry.key && item.message === entry.message &&
      item.file === entry.file && item.line === entry.line && item.level === entry.level
    ))
    // The full bounded report is available to get_problems on demand.
    // Never associate a retained, vanished row with a different build.
    const rootPath = state?.lastCompileOptions?.rootResourcePath
    if (index < 0) return { rootPath, relatedDiagnostics: [], showHint: false, stale: true }
    return {
      ...surroundingDiagnostics(entries, index),
      compileContext: compiledContext(state), rootPath,
    }
  }, [current])
}
