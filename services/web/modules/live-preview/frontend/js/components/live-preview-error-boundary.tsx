import { ReactNode } from 'react'
import { ErrorBoundary } from 'react-error-boundary'
import { useTranslation } from 'react-i18next'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import { debugConsole } from '@/utils/debugging'

function Failed({
  fallback,
  retry,
}: {
  fallback: ReactNode
  retry: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="live-preview-failed">
        <Notification
          type="error"
          content={<p>{t('texpresso_preview_could_not_update')}</p>}
          action={
            <OLButton variant="secondary" size="sm" onClick={retry}>
              {t('texpresso_retry_preview')}
            </OLButton>
          }
        />
      </div>
      {fallback}
    </>
  )
}

/**
 * Catches failures of the live preview, including its lazy chunk. The regular
 * PDF viewer is shown right away, with a manual retry.
 */
export default function LivePreviewErrorBoundary({
  fallback,
  children,
}: {
  fallback: ReactNode
  children: ReactNode
}) {
  return (
    <ErrorBoundary
      onError={error => debugConsole.error(error)}
      fallbackRender={({ resetErrorBoundary }) => (
        <Failed fallback={fallback} retry={resetErrorBoundary} />
      )}
    >
      {children}
    </ErrorBoundary>
  )
}
