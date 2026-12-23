import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import LLMReasoningDetails from './llm-reasoning-details'
import { type DocumentActivity, isVisibleActivity } from '../utils/llm-chat-media'

export default function LLMDocumentActivity({ activity, inspectedPage }: { activity: DocumentActivity[]; inspectedPage?: number }) {
  const { t } = useTranslation()
  const thoughtLabel = (step: DocumentActivity) => {
    if (step.reasoningKind === 'summary' || step.durationMs === undefined) {
      return t('llm_chat_reasoning_summary')
    }
    const seconds = Math.max(1, Math.round(step.durationMs / 1000))
    return step.interrupted
      ? t('llm_reasoning_interrupted', { seconds })
      : t('llm_thought_for', { seconds })
  }
  const visible = activity.filter(step => isVisibleActivity(step) &&
    !(step.operation === 'pdf_page' && inspectedPage && step.start === inspectedPage))
  if (inspectedPage) {
    const page = activity.find(step => step.operation === 'pdf_page' && step.start === inspectedPage)
    visible.unshift({ operation: 'pdf_page', start: inspectedPage, end: page?.end })
  }
  if (!visible.length) return null
  return <div className="llm-document-activity">
    {visible.map((step, index) => <div key={index}>
      {step.summary && <LLMReasoningDetails label={thoughtLabel(step)} text={step.summary} />}
      {step.operation !== 'reasoning' && <div className="llm-insertion-step tool-use tool-header">
        {step.operation === 'pdf_page' ? <MaterialIcon type="picture_as_pdf" unfilled /> : <svg className="llm-activity-icon text-success" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 3 3 5-6" />
        </svg>}
        <span>{step.operation === 'pdf_page' ? <>{t('llm_inspect_pdf_page')} {step.start}{step.end ? '/' + step.end : ''}</>
          : step.operation === 'pdf_source' ? <>{t('llm_locate_pdf_source')} {step.path}:{step.start}</>
          : step.operation === 'problems' ? t('llm_read_compile_problems')
          : step.operation === 'web_search' ? t('llm_provider_web_search')
          : step.operation === 'external_web_search' ? <>{t('llm_external_web_search')}: <code>{step.query}</code></>
          : step.operation === 'web_fetch' ? <>{t('llm_web_fetch')}: {step.path}</>
          : step.operation === 'list_files' ? t('llm_list_project_files')
          : step.operation === 'open' ? <>{t('llm_open_file')} {step.path}</>
          : step.operation === 'read' ? <>{t('llm_read_lines')} {step.start}–{step.end}{step.path && ` (${step.path})`}</>
          : step.operation === 'search' ? <>{t('llm_search_preamble')} <code>{step.query}</code>{step.path && ` (${step.path})`}</>
          : step.operation === 'search_source' ? <>{t('search')} {step.path}: <code>{step.query}</code></>
          : step.operation === 'preamble' ? <>{t('llm_read_preamble')}: {step.start}–{step.end}{step.path && ` (${step.path})`}</>
          : step.path ? <>{t('llm_no_preamble_in_file')} {step.path}</> : t('llm_no_preamble')}</span>
      </div>}
    </div>)}
  </div>
}
