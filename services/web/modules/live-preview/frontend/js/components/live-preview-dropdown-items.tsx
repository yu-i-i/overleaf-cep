import { useTranslation } from 'react-i18next'
import * as eventTracking from '@/infrastructure/event-tracking'
import {
  OLDropdownDivider,
  OLDropdownHeader,
  OLDropdownItem,
} from '@/shared/components/ol/ol-dropdown-menu'
import { useLayoutContext } from '@/shared/context/layout-context'
import { isLivePreviewEnabled } from '../util/live-preview-enabled'
import {
  restartLivePreview,
  useLivePreviewFollowCursor,
  useLivePreviewSwitch,
} from '../hooks/use-live-preview-switch'

/**
 * `pdfCompileButtonDropdownItems` slot: the live preview switch and the
 * restart item, inside the stock Recompile dropdown.
 */
export default function LivePreviewDropdownItems() {
  if (!isLivePreviewEnabled()) return null
  return <LivePreviewDropdownItemsLayout />
}

function LivePreviewDropdownItemsLayout() {
  const { detachRole } = useLayoutContext()
  if (detachRole === 'detached') return null
  return <Items />
}

function Items() {
  const { t } = useTranslation()
  const { enabled, setEnabled, available } = useLivePreviewSwitch()
  const { follow, setFollow } = useLivePreviewFollowCursor()

  return (
    <>
      <OLDropdownDivider />
      <OLDropdownHeader>{t('live_preview')}</OLDropdownHeader>
      <li role="none">
        <OLDropdownItem
          as="button"
          onClick={() => {
            eventTracking.sendMB('recompile-setting-changed', {
              setting: 'texpresso-live-preview',
              settingVal: !enabled,
            })
            setEnabled(!enabled)
          }}
          disabled={!available}
          aria-disabled={!available}
          description={
            available ? undefined : t('live_preview_requires_xelatex')
          }
          trailingIcon={enabled ? 'check' : null}
        >
          {t('live_preview_texpresso')}
        </OLDropdownItem>
      </li>
      {enabled && (
        <>
          <li role="none">
            <OLDropdownItem
              as="button"
              onClick={() => setFollow(!follow)}
              trailingIcon={follow ? 'check' : null}
            >
              {t('live_preview_follow_cursor')}
            </OLDropdownItem>
          </li>
          <li role="none">
            <OLDropdownItem as="button" onClick={restartLivePreview}>
              {t('live_preview_restart')}
            </OLDropdownItem>
          </li>
        </>
      )}
    </>
  )
}
