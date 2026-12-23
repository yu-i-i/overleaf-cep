import type { ChangeEvent } from 'react'
import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import { LIMIT_KEYS, LIMITS, pdfInspectionBudget, type DEFAULT_LIMITS } from '../../../common/advanced-limits.mjs'
import type { LimitKey, LimitValues } from '../types/settings'

type Props = {
  personal: boolean
  values: LimitValues
  defaults: typeof DEFAULT_LIMITS
  onChange: (limits: LimitValues) => void
}

export default function LLMAdvancedLimits({ personal, values, defaults, onChange }: Props) {
  const { t } = useTranslation()
  const groups = [
    {
      title: t('llm_limits_chat'),
      fields: [
        ['chatMaxTokens', t('llm_limits_chat_tokens'),
          t('llm_limits_chat_tokens_help')],
        ['chatMaxRequests', t('llm_limits_chat_requests'),
          t('llm_limits_chat_requests_help')],
        ['documentContextBytes', t('llm_limits_document_bytes'),
          t('llm_limits_document_bytes_help')],
        ['chatHistoryChars', t('llm_limits_history'),
          t('llm_limits_history_help')],
      ],
    },
    {
      title: t('llm_limits_documents'),
      fields: [
        ['pdfReviewMaxTokens', t('llm_limits_pdf_tokens'),
          t('llm_limits_pdf_tokens_help')],
        ['pdfReviewMaxRequests', t('llm_limits_pdf_requests'),
          t('llm_limits_pdf_requests_help')],
        ['pdfReviewContextBytes', t('llm_limits_pdf_bytes'),
          t('llm_limits_pdf_bytes_help')],
        ['conversionMaxTokens', t('llm_limits_conversion'),
          t('llm_limits_conversion_help')],
      ],
    },
    {
      title: t('llm_limits_thinking'),
      fields: [
        ['thinkingTokens', t('llm_limits_thinking_tokens'),
          t('llm_limits_thinking_help')],
        ['escalatedThinkingTokens', t('llm_limits_extra_tokens'),
          t('llm_limits_extra_help')],
      ],
    },
    {
      title: t('llm_reasoning_error_assistant'),
      fields: [
        ['errorAssistantMaxTokens', t('llm_limits_error_tokens'),
          t('llm_limits_error_tokens_help')],
        ['errorAssistantMaxRequests', t('llm_limits_error_requests'),
          t('llm_limits_error_requests_help')],
      ],
    },
    {
      title: t('llm_feature_completion'),
      fields: [
        ['completionDelayMs', t('llm_limits_delay'),
          t('llm_limits_delay_help')],
        ['completionMaxTokens', t('llm_limits_completion_tokens'),
          t('llm_limits_completion_tokens_help')],
        ['completionRetryMaxTokens', t('llm_limits_retry_tokens'),
          t('llm_limits_retry_help')],
      ],
    },
    {
      title: t('llm_compliance_review'),
      fields: [
        ['maxContextTokens', t('llm_limits_context'),
          t('llm_limits_context_help')],
        ['reviewMaxTokens', t('llm_limits_review_tokens'),
          t('llm_limits_review_tokens_help')],
        ['reviewMaxVerifications', t('llm_limits_verifications'),
          t('llm_limits_verifications_help')],
        ['reviewSummaryMaxTokens', t('llm_limits_summary_tokens'),
          t('llm_limits_summary_help')],
      ],
    },
  ] satisfies { title: string; fields: [LimitKey, string, string][] }[]

  const pdfBudget = values.documentContextBytes && values.pdfReviewContextBytes
    ? pdfInspectionBudget(values.documentContextBytes, values.pdfReviewContextBytes)
    : undefined

  return (
    <>
      <div className="llm-settings-section-header flex-wrap">
        <MaterialIcon type="tune" />
        {t('llm_advanced_limits')}
        <OLButton
          className="ms-auto"
          type="button"
          variant="secondary"
          size="sm"
          disabled={!LIMIT_KEYS.some(key => values[key] !== defaults[key])}
          onClick={() => onChange({ ...defaults })}
        >
          {t('llm_restore_defaults')}
        </OLButton>
      </div>
      <p className="llm-settings-section-desc">
        {personal
          ? t('llm_limits_personal')
          : t('llm_limits_site')}
      </p>
      <div className="alert alert-warning">
        {t('llm_limits_warning')}
      </div>
      <p className="llm-settings-section-desc">
        {t('llm_limits_requests')}
      </p>
      {groups.map(group => (
        <fieldset className="llm-limit-group" key={group.title}>
          <legend>{group.title}</legend>
          {group.fields.map(([key, label, help]) => {
            const id = 'llm-limit-' + key
            const { min, max } = LIMITS[key]
            return (
              <div className="llm-limit-row" key={key}>
                <div>
                  <label htmlFor={id}>{label}</label>
                  <small id={id + '-help'} className="llm-settings-section-desc">
                    {help}
                    {key === 'pdfReviewContextBytes' && pdfBudget !== undefined && pdfBudget !== values[key] && (
                      <> {t('llm_limits_effective_bytes')} {pdfBudget}</>
                    )}
                    {(key === 'thinkingTokens' || key === 'escalatedThinkingTokens') &&
                      values.pdfReviewMaxTokens !== '' && Number(values[key]) >= values.pdfReviewMaxTokens && (
                        <span className="d-block fw-bold">
                          {t('llm_limits_room_for_answer')}
                        </span>
                      )}
                  </small>
                </div>
                <div>
                  <OLFormControl
                    type="number"
                    id={id}
                    aria-describedby={id + '-help ' + id + '-default'}
                    required
                    min={min}
                    max={max}
                    step={1}
                    value={values[key]}
                    onChange={(event: ChangeEvent<HTMLInputElement>) => {
                      const input = event.target
                      onChange({ ...values, [key]: input.value === '' ? '' : input.valueAsNumber })
                    }}
                  />
                  <small id={id + '-default'} className="llm-settings-section-desc">
                    {t('llm_default')} {defaults[key]}
                  </small>
                </div>
              </div>
            )
          })}
        </fieldset>
      ))}
    </>
  )
}
