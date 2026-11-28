import type { MouseEvent } from 'react'
import getMeta from '@/utils/meta'
import { useTranslation } from 'react-i18next'
import { OLDropdownItem } from '@/shared/components/ol/ol-dropdown-menu'

export default function ImportFromNextcloudMenu({
  onClick,
}: {
  onClick: (event: MouseEvent) => void
}) {
  const { t } = useTranslation()
  if (!getMeta('ol-ExposedSettings').nextcloudSyncEnabled) return null
  return (
    <OLDropdownItem onClick={onClick}>
      {t('nextcloud_import_title')}
    </OLDropdownItem>
  )
}
