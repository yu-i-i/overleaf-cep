import React from 'react'
import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import OLButton from '@/shared/components/ol/ol-button'
import { MIN_REVIEW_ANSWER_TOKENS, MAX_REVIEW_ANSWER_TOKENS } from '../../../common/review-limits.mjs'
import { countReviewStatuses, useLLMCompliance } from '../hooks/use-llm-compliance'
import type {
  ComplianceItem,
  ComplianceStatus,
} from '../hooks/use-llm-compliance'

// overleaf-lab: visual mapping for each requirement status. Colours reuse the
// app's design tokens with hard-coded fallbacks so the pane still reads well if
// a token is missing.
const STATUS_STYLE: Record<
  ComplianceStatus,
  { icon: string; color: string }
> = {
  ok: { icon: 'check_circle', color: 'var(--green-60, #198754)' },
  partial: { icon: 'warning', color: 'var(--yellow-60, #f59e0b)' },
  missing: { icon: 'cancel', color: 'var(--red-60, #dc3545)' },
  failed: { icon: 'error', color: 'var(--red-70, #b02a37)' },
  na: { icon: 'remove', color: 'var(--content-secondary, #6c757d)' },
}

// overleaf-lab: a muted-but-readable text color that adapts to the theme. It is a
// slightly faded version of the ADAPTIVE primary token (--content-primary-themed,
// the one that actually flips on dark), so grey text stays legible on the dark
// theme. If color-mix is unsupported the value is ignored and the text falls back
// to the inherited (readable) color.
const MUTED =
  'color-mix(in srgb, var(--content-primary-themed) 72%, transparent)'

// overleaf-lab: mm:ss for the progress readout.
function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function ComplianceReportItem({ item }: { item: ComplianceItem }) {
  const { t } = useTranslation()
  const statusStyle = STATUS_STYLE[item.status] || STATUS_STYLE.na

  return (
    <div
      style={{
        display: 'flex',
        gap: 8,
        padding: '8px 0',
        borderTop: '1px solid var(--border-divider, rgba(125,125,125,0.2))',
        minWidth: 0,
      }}
    >
      <MaterialIcon
        type={statusStyle.icon}
        style={{ color: statusStyle.color, flexShrink: 0, marginTop: 2 }}
      />
      <div style={{ minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>
        <div style={{ fontWeight: 'bold' }}>
          {item.status === 'failed' && <span style={{ color: statusStyle.color }}>{t('failed')} · </span>}
          {item.requirement}
        </div>
        {item.evidence && (
          <div style={{ color: MUTED, fontSize: '0.85em', marginTop: 2 }}>
            {t('llm_evidence')}: {item.evidence}
          </div>
        )}
        {item.suggestion && (
          <div style={{ fontStyle: 'italic', fontSize: '0.9em', marginTop: 2 }}>
            {t('suggestion')}: {item.suggestion}
          </div>
        )}
      </div>
    </div>
  )
}

function LLMCompliancePane({ model }: { model?: string }) {
  const { t } = useTranslation()
  const {
    rubrics,
    rubricsLoaded,
    selectedRubricId,
    setSelectedRubricId,
    phase,
    position,
    progress,
    result,
    errorInfo,
    runReview,
    cancelReview,
    downloadReport,
    hasRubrics,
  } = useLLMCompliance(model)

  if (!rubricsLoaded) {
    return (
      <div style={{ padding: 12, color: MUTED }}>
        {t('loading')}...
      </div>
    )
  }

  if (!hasRubrics) {
    return (
      <div style={{ padding: 12, color: MUTED }}>
        {t('llm_compliance_no_rubrics')}
      </div>
    )
  }

  // overleaf-lab: a job is active (in queue or running) while we poll it.
  const isActive = phase === 'queued' || phase === 'running'
  const currentPass = progress && progress.passesTotal > 0
    ? `${Math.min(progress.passesDone + 1, progress.passesTotal)}/${progress.passesTotal}`
    : ''

  // overleaf-lab: map the fixed backend error codes to friendly copy. The code
  // now lives in errorInfo.errorCode.
  const renderError = (): React.ReactNode => {
    if (!errorInfo) return null

    let message: string
    switch (errorInfo.errorCode) {
      case 'invalid_review_budget': {
        const min = MIN_REVIEW_ANSWER_TOKENS.toLocaleString()
        const max = MAX_REVIEW_ANSWER_TOKENS.toLocaleString()
        message = t('llm_review_output_range', { min, max })
        break
      }
      case 'too_long':
        message = t('llm_review_too_long')
        break
      case 'model_unavailable':
        message = t('llm_review_model_unavailable')
        break
      case 'not_configured':
        message = t('llm_review_not_configured')
        break
      case 'empty_document':
        message = t('llm_review_empty')
        break
      case 'disabled':
        message = t('llm_review_disabled')
        break
      case 'not_found':
        message = t('llm_review_not_found')
        break
      default:
        message =
          errorInfo.message ||
          t('llm_review_failed')
    }

    const showTokens =
      errorInfo.errorCode === 'too_long' &&
      errorInfo.documentTokensEstimate != null &&
      errorInfo.maxContextTokens != null

    // overleaf-lab: show the WHOLE equation. The refusal is caused by
    // prompt + reserved answer room exceeding the limit, so printing only
    // "prompt / limit" showed numbers that looked like they fitted.
    const promptTokens = errorInfo.documentTokensEstimate || 0
    const answerTokens = errorInfo.reviewMaxTokens || 0
    const totalTokens = promptTokens + answerTokens

    return (
      <div
        style={{
          marginTop: 12,
          padding: 10,
          borderRadius: 6,
          color: 'var(--red-60, #dc3545)',
          border: '1px solid var(--red-60, #dc3545)',
          background: 'rgba(220,53,69,0.08)',
          overflowWrap: 'anywhere',
        }}
      >
        <div>{message}</div>
        {showTokens && (
          <div style={{ color: MUTED, fontSize: '0.85em', marginTop: 4 }}>
            {answerTokens > 0 ? (
              <>
                {t('inspection_type_document')}:{' '}
                {promptTokens.toLocaleString()} +{' '}
                {t('llm_review_tokens_answer')}:{' '}
                {answerTokens.toLocaleString()} ={' '}
                {totalTokens.toLocaleString()}, {t('llm_review_tokens_limit')}:{' '}
                {(errorInfo.maxContextTokens || 0).toLocaleString()}{' '}
                {t('llm_tokens')}
              </>
            ) : (
              <>
                {promptTokens.toLocaleString()} /{' '}
                {(errorInfo.maxContextTokens || 0).toLocaleString()}{' '}
                {t('llm_tokens')}
              </>
            )}
          </div>
        )}
      </div>
    )
  }

  const renderResult = (): React.ReactNode => {
    if (!result) return null

    const counts = countReviewStatuses(result.items)

    return (
      <div
        style={{
          marginTop: 12,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          flex: 1,
        }}
      >
        {/* overleaf-lab: download the report as HTML */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            marginBottom: 8,
          }}
        >
          <OLButton
            variant="secondary"
            type="button"
            onClick={downloadReport}
          >
            <MaterialIcon type="download" />{' '}
            {t('llm_download_report')}
          </OLButton>
        </div>

        {/* overleaf-lab: nudge users to keep the report; a new review is a
                    heavy, minutes-long operation for the server. */}
        <div
          style={{
            fontSize: '0.8em',
            color: MUTED,
            marginBottom: 8,
            overflowWrap: 'anywhere',
          }}
        >
          {t('llm_review_download_hint')}
        </div>

        {/* overleaf-lab: compact counts summary */}
        <div
          style={{
            display: 'flex',
            gap: 12,
            flexWrap: 'wrap',
            fontSize: '0.85em',
            marginBottom: 8,
          }}
        >
          <span style={{ color: STATUS_STYLE.ok.color }}>
            {t('ok')}: {counts.ok}
          </span>
          <span style={{ color: STATUS_STYLE.partial.color }}>
            {t('llm_status_partial')}: {counts.partial}
          </span>
          <span style={{ color: STATUS_STYLE.missing.color }}>
            {t('inspection_missing')}: {counts.missing}
          </span>
          <span style={{ color: MUTED }}>
            {t('llm_status_na')}: {counts.na}
          </span>
          {counts.failed > 0 && (
            <span style={{ color: STATUS_STYLE.failed.color }}>
              {t('failed')}: {counts.failed}
            </span>
          )}
        </div>

        {counts.failed > 0 ? (
          <div role="status">
            {t('llm_review_incomplete')}
          </div>
        ) : result.summary && (
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              // overleaf-lab: translucent grey (works on light and dark)
              // instead of the fixed light --bg-light-secondary, which was
              // a white box on the dark theme, and an adaptive text color.
              background: 'rgba(125,125,125,0.14)',
              color: 'var(--content-primary-themed)',
              overflowWrap: 'anywhere',
            }}
          >
            {result.summary}
          </div>
        )}

        <div style={{ color: MUTED, fontSize: '0.85em', marginTop: 6 }}>
          {t('model')}: {result.model} - ~
          {result.documentTokensEstimate} {t('llm_tokens')}
        </div>

        {/* Scrollable requirements list */}
        <div
          style={{
            marginTop: 8,
            overflowY: 'auto',
            overflowX: 'hidden',
            minHeight: 0,
            flex: 1,
          }}
        >
          {result.items.map((item, idx) => (
            <ComplianceReportItem key={idx} item={item} />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        flex: 1,
        padding: 12,
        overflow: 'hidden',
      }}
    >
      {/* Header row: rubric selector + run button */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <select
          className="form-select"
          value={selectedRubricId}
          onChange={e => setSelectedRubricId(e.target.value)}
          disabled={isActive}
          aria-label={t('llm_review_rubric')}
          style={{ flex: 1, minWidth: 0 }}
        >
          {rubrics.map(rubric => (
            <option key={rubric.id} value={rubric.id}>
              {rubric.name}
            </option>
          ))}
        </select>
        {!isActive && (
          <OLButton
            variant="primary"
            type="button"
            onClick={runReview}
            disabled={!selectedRubricId}
          >
            <MaterialIcon type="fact_check" />{' '}
            {t('llm_run_review')}
          </OLButton>
        )}
      </div>

      {/* overleaf-lab: queued state - position note */}
      {phase === 'queued' && (
        <div style={{ marginTop: 12, color: MUTED }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <MaterialIcon type="schedule" />
            <span>{t('llm_review_queued')}</span>
          </div>
          {position > 0 && (
            <div style={{ marginTop: 4, fontSize: '0.85em' }}>
              {t('llm_review_queue_position')}{' '}
              {position}
            </div>
          )}
        </div>
      )}

      {/* overleaf-lab: running state - real pass-based progress.
                The review runs one model call per rubric requirement, so the bar
                moves on actual completions, not on a time estimate. */}
      {phase === 'running' && (
        <div style={{ marginTop: 12 }}>
          <div
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              color: MUTED,
            }}
          >
            <MaterialIcon
              type={
                progress?.phase === 'summarizing'
                  ? 'edit_note'
                  : progress?.phase === 'checking'
                    ? 'rule'
                    : 'hourglass_empty'
              }
            />
            <span>
              {progress?.phase === 'summarizing'
                ? t('llm_review_summarizing')
                : progress?.phase === 'checking'
                  ? t('llm_review_checking') +
                  ' ' + currentPass
                  : t('llm_review_preparing')}
            </span>
          </div>

          {/* overleaf-lab: the requirement being checked right now */}
          {progress?.phase === 'checking' && progress.currentRequirement && (
            <div
              style={{
                marginTop: 4,
                fontSize: '0.8em',
                color: MUTED,
                overflowWrap: 'anywhere',
              }}
            >
              {progress.currentRequirement}
            </div>
          )}

          {progress && progress.passesTotal > 0 && (
            <>
              <div
                style={{
                  marginTop: 8,
                  height: 8,
                  borderRadius: 4,
                  background: 'rgba(125,125,125,0.2)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    height: '100%',
                    width: `${Math.round(
                      (progress.phase === 'summarizing'
                        ? 0.97
                        : progress.passesDone /
                        progress.passesTotal) * 100
                    )}%`,
                    background: 'var(--green-60, #198754)',
                    transition: 'width 0.5s ease',
                  }}
                />
              </div>
              <div
                style={{
                  marginTop: 4,
                  fontSize: '0.8em',
                  color: MUTED,
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span>{formatDuration(progress.elapsedMs)}</span>
                <span>{currentPass}</span>
              </div>
            </>
          )}
        </div>
      )}

      {isActive && (
        <div style={{ marginTop: 8 }}>
          <OLButton variant="secondary" type="button" onClick={cancelReview}>
            <MaterialIcon type="close" /> {t('cancel')}
          </OLButton>
        </div>
      )}
      {phase === 'error' && renderError()}
      {phase === 'done' && renderResult()}
    </div>
  )
}

export default LLMCompliancePane
