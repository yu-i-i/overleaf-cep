import { lazy, ReactNode, Suspense, useState } from 'react'
import { useLayoutContext } from '@/shared/context/layout-context'
import { useProjectSettingsContext } from '@/features/ide-settings/context/project-settings-context'
import { FullSizeLoadingSpinner } from '@/shared/components/loading-spinner'
import { isLivePreviewEnabled } from '../util/live-preview-enabled'
import {
  useLivePreviewRestartListener,
  useLivePreviewSwitch,
} from '../hooks/use-live-preview-switch'
import LivePreviewErrorBoundary from './live-preview-error-boundary'
import '../../stylesheets/live-preview.scss'

// Lazy, so that the heavy viewer is only downloaded once the preview is enabled and switched on.
const TeXpressoPreview = lazy(() => import('./texpress-preview'))

/**
 * `pdfPreviewViewers` slot. Replaces the PDF viewer with the live preview
 * while it is enabled and switched on, and renders the stock viewer otherwise.
 */
export default function LivePreviewViewer({
  fallback,
}: {
  fallback: ReactNode
}) {
  if (!isLivePreviewEnabled()) return <>{fallback}</>
  return <LivePreviewViewerLayout fallback={fallback} />
}

function LivePreviewViewerLayout({ fallback }: { fallback: ReactNode }) {
  const { detachRole } = useLayoutContext()
  // the detached PDF window keeps the regular viewer
  if (detachRole === 'detached') return <>{fallback}</>
  return <SwitchedLivePreviewViewer fallback={fallback} />
}

function SwitchedLivePreviewViewer({ fallback }: { fallback: ReactNode }) {
  const { rootDocId } = useProjectSettingsContext()
  const { enabled } = useLivePreviewSwitch()
  // Remounting the boundary starts a fresh session ("Restart preview").
  const [restarts, setRestarts] = useState(0)
  useLivePreviewRestartListener(() => setRestarts(value => value + 1))

  if (!enabled || !rootDocId) return <>{fallback}</>

  return (
    <LivePreviewErrorBoundary key={restarts} fallback={fallback}>
      <Suspense fallback={<FullSizeLoadingSpinner delay={500} />}>
        <TeXpressoPreview fallback={fallback} />
      </Suspense>
    </LivePreviewErrorBoundary>
  )
}
