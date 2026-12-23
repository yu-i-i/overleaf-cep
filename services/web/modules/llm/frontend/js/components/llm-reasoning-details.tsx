import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'

export default function LLMReasoningDetails({ label, text }: { label: string; text: string }) {
  return (
    <details className="llm-reasoning-summary reasoning">
      <summary className="reasoning-toggle reasoning-label">
        <MaterialIcon type="lightbulb_2" />
        <span className="mx-1 reasoning-label-text">{label}</span>
        <MaterialIcon type="expand_more" className="llm-reasoning-chevron" />
      </summary>
      <p className="reasoning-content">{text}</p>
    </details>
  )
}

export function useElapsedSeconds(startedAt?: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (startedAt === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startedAt])
  return Math.max(0, Math.floor((now - (startedAt ?? now)) / 1000))
}

export function LLMLiveReasoningDetails({ text, startedAt }: { text: string; startedAt: number }) {
  const { t } = useTranslation()
  const seconds = useElapsedSeconds(startedAt)
  return <LLMReasoningDetails label={t('llm_thinking_elapsed', { seconds })} text={text} />
}
