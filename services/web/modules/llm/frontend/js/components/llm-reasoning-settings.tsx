import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import OLButton from '@/shared/components/ol/ol-button'
import {
  OLDropdown,
  OLDropdownItem,
  OLDropdownMenu,
  OLDropdownToggle,
} from '@/shared/components/ol/ol-dropdown-menu'
import { reasoningChoices } from '../../../common/reasoning-settings.mjs'
import type { ReasoningActivity, ReasoningEffort, ReasoningSettings } from '../types/settings'

type Props = {
  personal: boolean
  activities: ReasoningActivity[]
  values: ReasoningSettings
  defaults: ReasoningSettings
  onChange: (settings: ReasoningSettings) => void
}

export default function LLMReasoningSettings({ personal, activities, values, defaults, onChange }: Props) {
  const { t } = useTranslation()
  const labels: Record<ReasoningActivity, string> = {
    proofread: t('llm_reasoning_proofread'),
    paraphrase: t('llm_reasoning_paraphrase'),
    concise: t('llm_reasoning_concise'),
    academic: t('llm_reasoning_academic'),
    summarize: t('llm_reasoning_summarize'),
    pdf_conversion: t('llm_reasoning_recognition'),
    explain: t('llm_reasoning_explain'),
    compile_fix: t('llm_reasoning_error_assistant'),
    pdf_review: t('llm_reasoning_pdf_review'),
    compliance: t('llm_reasoning_compliance'),
    compliance_verify: t('llm_reasoning_verify'),
    compliance_summary: t('llm_reasoning_summary'),
  }
  const efforts: Record<ReasoningEffort, string> = {
    default: t('llm_reasoning_default'),
    none: t('llm_reasoning_none'),
    low: t('llm_reasoning_low'),
    adaptive: t('llm_reasoning_adaptive'),
  }
  const groups = [
    { title: t('llm_reasoning_writing'), keys: ['proofread', 'paraphrase', 'concise', 'academic', 'summarize', 'pdf_conversion', 'explain'] },
    { title: t('llm_document_assistance'), keys: ['compile_fix', 'pdf_review'] },
    { title: t('llm_compliance_review'), keys: ['compliance', 'compliance_verify', 'compliance_summary'] },
  ] satisfies { title: string; keys: ReasoningActivity[] }[]

  function restoreDefaults() {
    const restored = { ...values }
    for (const key of activities) restored[key] = defaults[key]
    onChange(restored)
  }

  return (
    <>
      <div className="llm-settings-section-header flex-wrap">
        <MaterialIcon type="psychology" />
        {t('llm_reasoning')}
        <OLButton
          className="ms-auto"
          type="button"
          variant="secondary"
          size="sm"
          disabled={!activities.some(key => values[key] !== defaults[key])}
          onClick={restoreDefaults}
        >
          {t('llm_restore_defaults')}
        </OLButton>
      </div>
      <p className="llm-settings-section-desc">
        {t('llm_reasoning_help')}
      </p>
      {groups.map(group => {
        const keys = group.keys.filter(key => activities.includes(key))
        if (!keys.length) return null
        return (
          <fieldset className="llm-reasoning-group" key={group.title}>
            <legend>{group.title}</legend>
            {keys.map(key => {
              const id = 'llm-reasoning-' + key
              return (
                <div className="llm-reasoning-row" key={key}>
                  <label htmlFor={id}>{labels[key]}</label>
                  <OLDropdown>
                    <OLDropdownToggle id={id} className="btn-secondary">
                      {efforts[values[key]]}
                    </OLDropdownToggle>
                    <OLDropdownMenu>
                      {reasoningChoices(key).map(effort => (
                        <OLDropdownItem
                          key={effort}
                          active={values[key] === effort}
                          onClick={() => onChange({ ...values, [key]: effort })}
                        >
                          {efforts[effort]}
                        </OLDropdownItem>
                      ))}
                    </OLDropdownMenu>
                  </OLDropdown>
                </div>
              )
            })}
            {keys.includes('pdf_review') && (
              <p className="llm-settings-section-desc mb-0">
                {t('llm_reasoning_pdf_help')}
              </p>
            )}
          </fieldset>
        )
      })}
      <p className="llm-settings-section-desc mt-3 mb-0">
        {personal
          ? t('llm_reasoning_restore_personal')
          : t('llm_reasoning_restore_admin')}
      </p>
    </>
  )
}
