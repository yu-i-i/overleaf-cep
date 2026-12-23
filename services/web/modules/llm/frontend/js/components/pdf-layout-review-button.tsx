import { useTranslation } from 'react-i18next'
import getMeta from '@/utils/meta'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import { useOptionalLLMComposer } from '../context/llm-composer-context'
import { useLLMFeatures } from '../hooks/use-llm-features'

function ReviewButton({ page, review }: { page: number; review: (page: number) => void }) {
  const { t } = useTranslation()
  const { loaded, chatEnabled } = useLLMFeatures()
  if (!loaded || !chatEnabled) return null
  const label = t('llm_review_pdf_layout')
  return <OLTooltip id="llm-review-pdf-layout" description={label} overlayProps={{ placement: 'bottom' }}>
    <OLIconButton variant="ghost" icon="auto_awesome" accessibilityLabel={label} onClick={() => review(page)} />
  </OLTooltip>
}

export default function PdfLayoutReviewButton({ page }: { page: number }) {
  const composer = useOptionalLLMComposer()
  // The detached viewer does not have the editor's chat provider.
  if (!Number.isSafeInteger(page) || page < 1 || !composer || !getMeta('ol-ExposedSettings')?.llmEnabled) return null
  return <ReviewButton page={page} review={composer.requestPdfReview} />
}
