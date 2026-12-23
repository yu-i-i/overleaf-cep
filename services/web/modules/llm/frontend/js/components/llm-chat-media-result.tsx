import { useTranslation } from 'react-i18next'
import type { ChatMediaError } from '../utils/llm-chat-media'

export function ChatFailure({ error }: { error: ChatMediaError }) {
  const { t } = useTranslation()
  switch (error.code) {
    case 'media_too_large':
      return <>{t('file_too_large')}</>
    case 'media_invalid':
      return (
        <>
          {t('llm_media_invalid')}
        </>
      )
    case 'media_missing':
      return (
        <>{t('llm_media_missing')}</>
      )
    case 'pdf_too_many_pages':
      return (
        <>
          {t('llm_pdf_too_many_pages')}
        </>
      )
    case 'pdf_review_vision_required':
      return <>{t('llm_pdf_review_vision_required')}</>
    case 'pdf_review_unavailable':
      return <>{t('llm_pdf_review_unavailable')}</>
    case 'pdf_unreadable':
      return (
        <>
          {t('llm_pdf_unreadable')}
        </>
      )
    case 'vision_required':
      return (
        <>
          {t('llm_vision_required')}
        </>
      )
    case 'source_write_required':
      return <>{t('llm_source_write_required')}</>
    case 'file_removal_invalid':
      return <>{t('llm_file_removal_invalid')}</>
    case 'file_removal_stale':
      return <>{t('llm_file_removal_stale')}</>
    case 'source_file_invalid':
      return <>{t('llm_source_file_invalid')}</>
    case 'source_name_conflict':
      return <>{t('llm_source_name_conflict', { filename: error.filename || '' })}</>
    case 'external_web_access_unavailable':
      return <>{t('llm_external_web_access_unavailable')}</>
    case 'web_search_unsupported':
      return <>{t('llm_web_search_unsupported')}</>
    case 'reasoning_unsupported':
      return <>{t('llm_reasoning_unsupported')}</>
    case 'document_tools_unsupported':
      return <>{t('llm_document_tools_unsupported')}</>
    case 'insertion_plan_incomplete':
      return <>{t('llm_insertion_plan_incomplete')}</>
    case 'source_batch_partial':
      return <>{t('llm_source_batch_partial')}</>
    case 'target_open_failed':
      return <>{t('llm_target_open_failed')}</>
    case 'range_edit_invalid':
    case 'range_edit_failed':
      return <>{t('llm_range_edit_failed')}</>
    case 'conversion_mismatch':
      return <>{t('llm_conversion_mismatch')}</>
    case 'conversion_too_large':
      return <>{t('llm_conversion_too_large')}</>
    case 'media_incomplete':
      return (
        <>
          {t('llm_media_incomplete')}
        </>
      )
    case 'context_limit_exceeded':
      return <>{t('llm_context_limit_exceeded')}</>
    case 'provider_error':
      return <>{t('llm_provider_error')}</>
    default:
      return (
        <>
          {t('llm_chat_request_failed')}{' '}
          {error.status && '(' + error.status + ')'}
        </>
      )
  }
}
