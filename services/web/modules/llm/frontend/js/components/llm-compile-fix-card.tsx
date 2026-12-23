import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import HumanReadableLogsHints from '@/ide/human-readable-logs/HumanReadableLogsHints'
import { postJSON } from '@/infrastructure/fetch-json'
import type { LogEntry } from '@/features/pdf-preview/util/types'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'
import { EditorOpenDocContext } from '@/features/ide-react/context/editor-open-doc-context'
import MaterialIcon from '@/shared/components/material-icon'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import { MAX_SOURCE_CHARS } from '../../../common/source-files.mjs'
import { useCompileDiagnosticContext } from '../utils/llm-compile-context'
import { useLLMTargetDocument } from '../hooks/use-llm-target-document'
import { FixHistoryContext, useFixStatus, type Fix, type FixResult } from '../context/llm-fix-history'
import { documentId } from '../extensions/llm-selection'
import { applyCompileFix, prepareCompileFix, trackCompileFix } from '../utils/llm-compile-edit'
import { ChatMediaError, type SourceProposal } from '../utils/llm-chat-media'
import LLMPopupThinking from './llm-popup-thinking'
import CompileFixDiff, { type CompileSuggestion } from './llm-compile-fix-diff'

type Props = { entry: LogEntry; projectId: string; retained?: Fix }

function RequestFailure({ code, status }: { code?: string; status?: number }) {
  const { t } = useTranslation()
  function message() {
    if (code === 'compile_fix_limit') return t('llm_fix_limit')
    if (code === 'document_tools_unsupported') return t('llm_fix_no_tools')
    if (code === 'context_limit_exceeded') return t('llm_fix_context_limit')
    if (code === 'feature_disabled') return t('llm_fix_disabled')
    if (code === 'No model is configured') return t('llm_fix_no_model')
    if (code === 'reasoning_unsupported') return t('llm_fix_effort')
    if (status === 401) return t('llm_fix_auth')
    if (status === 403) return t('llm_fix_access')
    if (status === 429) return t('llm_fix_busy')
    if (status === 413) return t('llm_fix_too_large')
    if (status === 400 || status === 422) return t('llm_fix_rejected')
    if (status === 408 || status === 504) return t('llm_fix_timeout')
    if (status && status >= 500) return t('llm_fix_service_error')
    if (status) return t('llm_fix_request_error')
    return t('llm_fix_offline')
  }
  return <p role="status">{message()}</p>
}

function Explanation({ text }: { text: string }) {
  // Render inline commands without interpreting arbitrary model HTML.
  return <p className="llm-compile-fix-explanation">
    {text.split(/(\x60[^\x60\n]+\x60)/).map((part, i) =>
      i % 2 ? <code key={i}>{part.slice(1, -1)}</code> : part)}
  </p>
}

function FixCode({ diff, grouped }: { diff: CompileSuggestion; grouped?: boolean }) {
  const { t } = useTranslation()
  const [copy, setCopy] = useState<'ready' | 'copied' | 'failed'>('ready')
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(diff.replacementLines.join('\n'))
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }

  return (
    <div className="llm-compile-fix-code">
      <div className="llm-fix-code-heading">
        <MaterialIcon type="auto_awesome" />
        <strong>{grouped ? <bdi dir="ltr">{diff.path}, {diff.startLine}</bdi> : t('suggested_code')}</strong>
        {!!diff.replacementLines.length && <OLButton variant="ghost" size="sm"
          leadingIcon={copy === 'copied' ? 'check' : 'content_copy'} onClick={() => void copyCode()}>
          {copy === 'copied' ? t('copied') : t('copy')}
        </OLButton>}
      </div>
      <CompileFixDiff suggestion={diff} />
      {copy === 'failed' && <p role="status">{t('llm_compile_copy_failed')}</p>}
    </div>
  )
}

export default function CompileFixCard({ entry, projectId, retained }: Props) {
  const { t } = useTranslation()
  const id = useId()
  const hintRef = useRef<HTMLDivElement>(null)
  const history = useContext(FixHistoryContext)
  const editor = history?.editor
  const active = useContext(EditorOpenDocContext)
  const openTarget = useLLMTargetDocument(editor, active?.currentDocumentId)
  const compile = useContext(DetachCompileContext)
  const inspectDiagnostic = useCompileDiagnosticContext()
  const remember = history?.setLast
  const reviewFor = history?.reviewFor
  const [attempt, setAttempt] = useState(retained ? 0 : 1)
  const [answer, setAnswer] = useState<Fix>()
  const [loading, setLoading] = useState(!retained)
  const [problem, setProblem] = useState('')
  const [failure, setFailure] = useState<{ code?: string; status?: number }>()
  const fix = retained || answer
  const result = fix?.result
  const suggestion = result?.suggestion
  const review = fix?.review
  const status = useFixStatus(review)
  const applied = status?.applied
  const [stale, setStale] = useState(false)

  // Reopening the retained review never makes an inference request.
  // Use the visible chat selection even while its preference write is pending.
  const model = history?.chatModel
  const current = useRef({ active, editor, model })
  current.current = { active, editor, model }
  const isRetained = !!retained
  useEffect(() => {
    if (!attempt) return
    const controller = new AbortController()
    const { signal } = controller
    const { level, message, file, line, content, raw } = entry
    const { showHint, ...diagnostics } = inspectDiagnostic(entry)
    const { editor: view, active: open } = current.current
    const docId = view?.state.facet(documentId)
    const activeDocument = view && docId && docId === open?.currentDocumentId && view.state.doc.length <= MAX_SOURCE_CHARS
      ? { docId, source: view.state.doc.toString() } : undefined
    const body = {
      ...diagnostics, model: current.current.model, activePath: open?.openDocName, activeDocument,
      diagnostic: {
        level, file, line, message: message?.slice(0, 2000),
        content: content?.slice(0, 4000), raw: raw?.slice(0, 4000),
        hint: hintRef.current?.textContent?.trim().slice(0, 2000) || undefined,
      },
    }
    setLoading(true)
    setStale(false)
    setProblem('')
    setFailure(undefined)
    async function run() {
      if (signal.aborted) return
      try {
        const data = await postJSON<Omit<FixResult, 'suggestion'> & { suggestion: SourceProposal[] | null }>('/project/' + projectId + '/llm/compile-fix', { signal, body })
        if (signal.aborted) return
        const response = { ...data, suggestion: data.suggestion == null ? null : prepareCompileFix(data.suggestion) }
        const next = {
          result: response, projectId, entry, hint: showHint && !response.isolated,
          review: response.suggestion && response.canApply ? reviewFor?.(response.suggestion) : undefined,
        }
        if (response.suggestion) remember?.(next)
        if (isRetained && !response.suggestion) setProblem(response.explanation)
        else setAnswer(next)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ChatMediaError) {
          setFailure({ status: 422 })
          return
        }
        const { response, data } = error as { response?: Response; data?: { error?: string } }
        const code = data?.error ? data : await response?.json?.().catch(() => undefined)
        if (signal.aborted) return
        setFailure({ code: code?.error, status: response?.status })
      } finally {
        if (!signal.aborted) {
          setLoading(false)
          if (isRetained) setAttempt(0)
        }
      }
    }
    queueMicrotask(() => void run())
    return () => controller.abort()
  }, [attempt, entry, projectId, inspectDiagnostic, remember, reviewFor, isRetained])

  useLayoutEffect(() => {
    if (!review || applied || status?.busy || !editor || review.suggestion.length !== 1) return
    const doc = review.suggestion[0]
    if (doc.changes[0].target || active?.currentDocumentId !== doc.docId || editor.state.facet(documentId) !== doc.docId) return
    setStale(!trackCompileFix(editor, doc))
  }, [review, applied, status?.busy, editor, active?.currentDocumentId])

  async function apply() {
    if (!remember || !fix || !review || !result?.canApply || review.getStatus().busy) return
    const { update, appliedIds, suggestion: documents } = review
    const undo = appliedIds.size > 0
    update({ busy: true, error: undefined })
    try {
      await applyCompileFix(documents, appliedIds, active?.currentDocumentId ?? undefined, openTarget)
      remember(fix)
    } catch (error) {
      if (appliedIds.size && appliedIds.size < documents.length) {
        remember(fix)
        const paths = documents.filter(doc => appliedIds.has(doc.docId)).map(doc => doc.path).join(', ')
        update({ error: t('llm_fix_partial') + ' ' + paths })
      } else if (error instanceof ChatMediaError && error.code === 'target_open_failed') {
        update({ error: t('llm_target_open_failed') })
      } else if (error instanceof ChatMediaError && error.code === 'source_changed') {
        update({ error: undo
          ? t('llm_insertion_undo_failed')
          : t('llm_compile_source_changed') })
      } else {
        update({ error: t('llm_compile_apply_failed') })
      }
    } finally {
      update({ busy: false, applied: appliedIds.size > 0 })
    }
  }

  async function requestCompile() {
    if (!compile || compile.compiling || compile.isNetworkStalled || !review ||
        !review.getStatus().applied || review.getStatus().busy) return
    review.update({ busy: true, error: undefined })
    try {
      await compile.startCompile()
    } catch {
      review.update({ error: t('llm_fix_compile_failed') })
    } finally {
      review.update({ busy: false })
    }
  }

  const file = suggestion?.length === 1 ? suggestion[0].path : undefined
  const grouped = !!suggestion && (suggestion.length > 1 || suggestion[0].changes.length > 1)
  const title = file && entry.level === 'error'
    ? t('suggested_fix_for_error_in_path', { path: file })
    : t('llm_suggested_fix') + (file ? ' · ' + file : '')
  const retryLabel = t('llm_suggest_again')
  if (loading) {
    // The log viewer formats its hint separately from the compiler text.
    // Render just the selected hint in the same locale and send plain text.
    const hint = entry.ruleId && HumanReadableLogsHints[entry.ruleId]
    return (
      <section className="llm-compile-fix" aria-busy="true">
        <LLMPopupThinking />
        {hint && <div hidden ref={hintRef}>{hint.formattedContent(entry.contentDetails)}</div>}
      </section>
    )
  }
  if (!retained && history?.expanded && history.last === fix) return null
  return (
    <section className="llm-compile-fix" aria-label={suggestion ? title : undefined}>
      {suggestion && <div className="llm-fix-heading">
        <span>{title}</span>
        {applied && <strong role="status">{review && review.appliedIds.size < suggestion.length
          ? t('llm_partially_applied')
          : t('suggestion_applied')}</strong>}
      </div>}
      {fix?.hint && !applied && <div className="llm-fix-hint">
        <MaterialIcon type="lightbulb" />
        <span>{t('start_by_fixing_the_first_error_in_your_document')}</span>
      </div>}
      {failure && <RequestFailure {...failure} />}
      {problem && <p role="status">{problem}</p>}
      {result && <Explanation text={result.explanation} />}
      {suggestion?.map(doc => doc.changes.map(change => (
        <FixCode key={doc.docId + '-' + change.from} diff={change.diff} grouped={grouped} />
      )))}
      {result?.inspectedPage && <p className="llm-compile-fix-note">
        {t('llm_compile_pdf_page_used', { page: result.inspectedPage })}
      </p>}
      {suggestion && result?.canApply && (!history || !active) && <p role="status">{t('llm_fix_no_editor')}</p>}
      {suggestion && !result?.canApply && <p role="status">{t('llm_compile_write_required')}</p>}
      {stale && !status?.error && <p role="status">{t('llm_compile_source_changed')}</p>}
      {status?.error && <p role="status">{status.error}</p>}
      <div className="llm-compile-fix-actions">
        {!applied && <OLTooltip id={id} description={retryLabel} overlayProps={{ placement: 'bottom' }}>
          <OLIconButton className="llm-fix-refresh" variant="ghost" icon="refresh" accessibilityLabel={retryLabel}
            disabled={status?.busy} onClick={() => {
              setLoading(true)
              setAttempt(n => n + 1)
            }} />
        </OLTooltip>}
        {applied && <OLButton variant="ghost" size="sm" leadingIcon="play_arrow"
          disabled={!compile || compile.isNetworkStalled || compile.compiling || status?.busy}
          onClick={() => void requestCompile()}>
          {compile?.compiling ? t('compiling') : t('hotkey_compile')}
        </OLButton>}
        {suggestion && result?.canApply && <OLButton
          variant={applied ? 'ghost' : 'secondary'} size="sm" leadingIcon={applied ? 'undo' : undefined}
          disabled={status?.busy || compile?.compiling || stale || !history || !active} onClick={() => void apply()}>
          {applied ? t('undo') : t('apply_suggestion')}
        </OLButton>}
      </div>
    </section>
  )
}
