import { useTranslation } from 'react-i18next'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import OLFormText from '@/shared/components/ol/ol-form-text'
import {
  OLDropdown,
  OLDropdownItem,
  OLDropdownMenu,
  OLDropdownToggle,
} from '@/shared/components/ol/ol-dropdown-menu'
import type { ProviderId } from '../types/settings'
import type { ScanState } from '../hooks/use-llm-model-catalog'

import { providers, providerIds } from '../../../common/providers.mjs'

export function LLMProviderSelect({
  value,
  onChange,
}: {
  value: ProviderId
  onChange: (type: ProviderId) => void
}) {
  const { t } = useTranslation()
  const id = 'llm-provider'
  return (
    <OLFormGroup controlId={id}>
      <OLFormLabel>{t('llm_provider')}</OLFormLabel>
      <OLDropdown>
        <OLDropdownToggle id={id} className="btn-secondary">
          {value ? providers[value] : t('llm_select_provider')}
        </OLDropdownToggle>
        <OLDropdownMenu flip={false}>
          {providerIds.map((type) => (
            <OLDropdownItem
              key={type}
              active={value === type}
              onClick={() => onChange(type)}
            >
              {providers[type]}
            </OLDropdownItem>
          ))}
        </OLDropdownMenu>
      </OLDropdown>
    </OLFormGroup>
  )
}

export function LLMModelSelect({
  id,
  label,
  value,
  models,
  disabled,
  onChange,
  help,
}: {
  id: string
  label: string
  value: string
  models: string[]
  disabled: boolean
  onChange: (value: string) => void
  help?: string
}) {
  const { t } = useTranslation()
  return (
    <OLFormGroup controlId={`${id}-dropdown`} className="mt-3">
      <OLFormLabel>{label}</OLFormLabel>
      <OLDropdown>
        <OLDropdownToggle
          id={`${id}-dropdown`}
          className="btn-secondary"
          aria-label={label}
          disabled={disabled || !models.length}
        >
          <span className="text-truncate" aria-hidden>
            {value || t('llm_no_models_available')}
          </span>
        </OLDropdownToggle>
        <OLDropdownMenu flip={false}>
          {models.map(model => (
            <OLDropdownItem
              key={model}
              active={model === value}
              disabled={disabled}
              onClick={() => onChange(model)}
            >
              {model}
            </OLDropdownItem>
          ))}
        </OLDropdownMenu>
      </OLDropdown>
      {help && <OLFormText>{help}</OLFormText>}
    </OLFormGroup>
  )
}

export function LLMModelScan({
  state,
  disabled,
  onClick,
}: {
  state: ScanState
  disabled: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="d-flex align-items-center gap-2 flex-wrap mb-3">
      <OLButton
        type="button"
        size="sm"
        variant="secondary"
        onClick={onClick}
        isLoading={state.kind === 'scanning'}
        disabled={disabled || state.kind === 'scanning'}
        loadingLabel={t('llm_scanning')}
      >
        {t('llm_scan_for_models')}
      </OLButton>
      <span role="status" aria-live="polite">
        {state.kind === 'success' &&
          t('llm_model_scan_result', { apiType: providers[state.provider], total: state.total })}
        {state.kind === 'error' && (
          <>
            {t('llm_model_scan_failed')}
            {state.status && ` (HTTP ${state.status})`}
          </>
        )}
      </span>
    </div>
  )
}

export function LLMModelChecklist({ models, selected, onChange }: {
  models: string[]
  selected: string[]
  onChange: (models: string[]) => void
}) {
  const { t } = useTranslation()
  if (!models.length) return null
  return (
    <>
      <div className="llm-model-checklist">
        {models.map(model => (
          <label key={model}>
            <input type="checkbox" checked={selected.includes(model)}
              onChange={() => onChange(selected.includes(model)
                ? selected.filter(id => id !== model) : [...selected, model])} />
            <span>{model}</span>
          </label>
        ))}
      </div>
      <div className="d-flex gap-2 mt-2">
        <OLButton variant="link" size="sm" type="button" onClick={() => onChange([...models])}>
          {t('select_all')}
        </OLButton>
        <OLButton variant="link" size="sm" type="button" onClick={() => onChange([])}>
          {t('llm_unselect_all')}
        </OLButton>
      </div>
    </>
  )
}
