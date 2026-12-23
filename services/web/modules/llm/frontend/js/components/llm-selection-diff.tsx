import DiffViewer from '@/features/ide-react/components/modals/diff-viewer'
import { useTranslation } from 'react-i18next'
import '../../stylesheets/llm-selection-diff.scss'

// Very large selections would run a quadratic word diff on the UI thread.
function hasDetailedDiff(original: string, replacement: string) {
  return original.length + replacement.length <= 20000
}

export default function LLMSelectionDiff({
  original,
  replacement,
}: {
  original: string
  replacement: string
}) {
  const { t } = useTranslation()
  return (
    <div className="llm-selection-diff">
      {original === replacement ? (
        <>
          <p role="status">{t('llm_no_changes')}</p>
          <div className="diff-container">{original}</div>
        </>
      ) : hasDetailedDiff(original, replacement) ? (
        <DiffViewer baseContent={original} targetContent={replacement} />
      ) : (
        <div className="diff-container">
          <del>{original}</del>
          {'\n'}
          <ins>{replacement}</ins>
        </div>
      )}
    </div>
  )
}
