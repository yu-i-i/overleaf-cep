import { useTranslation } from 'react-i18next'
import * as eventTracking from '@/infrastructure/event-tracking'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import { useLayoutContext } from '@/shared/context/layout-context'
import { isLivePreviewEnabled } from '../util/live-preview-enabled'
import { useLivePreviewSwitch } from '../hooks/use-live-preview-switch'
import '../../stylesheets/live-preview.scss'

/**
 * `pdfPreviewToolbarItems` slot: the live preview switch, next to the
 * Recompile button. The PDF toolbar stays above both viewers, so the switch is
 * reachable from the live view too.
 */
export default function LivePreviewToolbarToggle() {
  if (!isLivePreviewEnabled()) return null
  return <LivePreviewToolbarToggleLayout />
}

function LivePreviewToolbarToggleLayout() {
  const { detachRole } = useLayoutContext()
  if (detachRole === 'detached') return null
  return <Toggle />
}

function Toggle() {
  const { t } = useTranslation()
  const { enabled, setEnabled, available } = useLivePreviewSwitch()

  const button = (
    <OLIconButton
      icon="bolt"
      accessibilityLabel={t('live_preview')}
      variant="link"
      className="pdf-toolbar-btn toolbar-item live-preview-toggle"
      aria-pressed={enabled}
      disabled={!available}
      onClick={() => {
        eventTracking.sendMB('recompile-setting-changed', {
          setting: 'texpresso-live-preview',
          settingVal: !enabled,
        })
        setEnabled(!enabled)
      }}
    />
  )

  return (
    <OLTooltip
      id="live-preview-toggle"
      description={
        available
          ? t('live_preview_toggle_tooltip')
          : t('live_preview_requires_xelatex')
      }
      overlayProps={{ placement: 'bottom' }}
    >
      {available ? (
        button
      ) : (
        // A disabled button fires no mouse or focus events, so the tooltip
        // trigger is a focusable wrapper around it.
        <span className="d-inline-block" tabIndex={0}>
          {button}
        </span>
      )}
    </OLTooltip>
  )
}
