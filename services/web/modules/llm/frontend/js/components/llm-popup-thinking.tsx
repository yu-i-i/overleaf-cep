import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'

export default function LLMPopupThinking() {
  const { t } = useTranslation()
  return (
    <p role="status" className="d-flex align-items-center gap-2 text-muted">
      <MaterialIcon type="lightbulb_2" />
      <span>{t('llm_thinking')}</span>
    </p>
  )
}
