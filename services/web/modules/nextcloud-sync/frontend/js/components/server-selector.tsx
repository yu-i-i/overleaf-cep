import { useTranslation } from 'react-i18next'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import {
  OLDropdown,
  OLDropdownItem,
  OLDropdownMenu,
  OLDropdownToggle,
} from '@/shared/components/ol/ol-dropdown-menu'

export default function ServerSelector({
  id,
  servers,
  serverNames,
  server,
  disabled,
  onSelect,
  className,
}: {
  id: string
  servers?: string[]
  serverNames?: Record<string, string>
  server?: string
  disabled: boolean
  onSelect: (server: string) => void
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <OLFormGroup className={className}>
      <OLFormLabel htmlFor={id}>{t('nextcloud_server')}</OLFormLabel>
      <OLDropdown className="nextcloud-server-dropdown">
        <OLDropdownToggle
          id={id}
          variant="secondary"
          className="form-control text-start d-flex justify-content-between align-items-center w-100"
          disabled={disabled}
        >
          {server && (serverNames?.[server] || server)}
        </OLDropdownToggle>
        <OLDropdownMenu className="w-100">
          {servers?.map((url) => (
            <OLDropdownItem
              as="button"
              key={url}
              active={url === server}
              onClick={() => onSelect(url)}
            >
              {serverNames?.[url] || url}
            </OLDropdownItem>
          ))}
        </OLDropdownMenu>
      </OLDropdown>
    </OLFormGroup>
  )
}
