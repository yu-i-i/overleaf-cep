import type { MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'

export default function AuthorizationLink({
  url,
  onClick,
}: {
  url: string
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void
}) {
  const { t } = useTranslation()
  return (
    <p>
      {t('nextcloud_authorize')}{' '}
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onClick}
      >
        {t('nextcloud_open_login')}
      </a>
    </p>
  )
}
