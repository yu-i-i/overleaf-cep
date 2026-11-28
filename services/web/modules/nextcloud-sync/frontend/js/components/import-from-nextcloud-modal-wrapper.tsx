import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJSON } from '@/infrastructure/fetch-json'
import useAsync from '@/shared/hooks/use-async'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import useNextcloudLogin from '../hooks/use-nextcloud-login'
import ServerSelector from './server-selector'
import AuthorizationLink from './authorization-link'
import type { Account } from '../utils/account'
import FilePicker from './file-picker'
import '../../stylesheets/nextcloud-dropdown.css'
import '../../stylesheets/nextcloud-import.css'

export default function ImportFromNextcloudModal({
  onHide,
}: {
  onHide: () => void
}) {
  const { t } = useTranslation()
  const { data, runAsync, error: connectionError, isLoading } =
    useAsync<Account>()
  const [selectedServer, setSelectedServer] = useState('')
  const refresh = useCallback(
    () => runAsync(getJSON<Account>('/user/nextcloud/status')).catch(() => {}),
    [runAsync]
  )
  useEffect(() => {
    refresh()
  }, [refresh])
  const login = useNextcloudLogin(refresh)

  if (!data && !connectionError) return null

  const server = data?.linked
    ? data.server
    : data?.servers.includes(selectedServer)
      ? selectedServer
      : data?.servers[0]

  if (
    !connectionError &&
    data?.linked &&
    !data.needsAuth &&
    !data.serverUnavailable &&
    data.server &&
    data.uid
  ) {
    return (
      <FilePicker
        key={JSON.stringify([data.server, data.uid])}
        account={{ ...data, server: data.server, uid: data.uid }}
        onHide={onHide}
        onAuthError={refresh}
        checkingAccount={isLoading}
      />
    )
  }

  return (
    <OLModal
      id="nextcloud-import-modal"
      show
      themed
      backdrop="static"
      onHide={onHide}
    >
      <OLModalHeader closeButton>
        <OLModalTitle>{t('nextcloud_import_title')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {connectionError && (
          <Notification type="error" content={t('nextcloud_connection_error')} />
        )}
        {!connectionError && data && (
          <>
            <p>
              {t(
                data.serverUnavailable
                  ? 'nextcloud_other_server'
                  : data.needsAuth
                    ? 'nextcloud_import_auth'
                    : 'nextcloud_account_needed'
              )}
            </p>
            {!data.linked && data.servers.length > 1 ? (
              <ServerSelector
                id="nextcloud-import-server"
                servers={data.servers}
                serverNames={data.serverNames}
                server={server}
                disabled={login.busy || Boolean(login.flow)}
                onSelect={setSelectedServer}
              />
            ) : (
              server && <p>{data.serverNames?.[server] || server}</p>
            )}
            {login.flow && (
              <AuthorizationLink
                url={login.flow.url}
                onClick={login.openAuthorization}
              />
            )}
            {login.error && <Notification type="error" content={login.error} />}
          </>
        )}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={onHide}>
          {t('cancel')}
        </OLButton>
        {connectionError ? (
          <OLButton onClick={refresh} isLoading={isLoading}>
            {t('nextcloud_import_check_connection')}
          </OLButton>
        ) : data?.serverUnavailable ? (
          <OLButton href="/user/settings#project-sync">
            {t('nextcloud_account_settings')}
          </OLButton>
        ) : (
          data && (
            <OLButton
              onClick={() => login.login(server, true)}
              isLoading={login.busy}
              disabled={!server || login.busy || Boolean(login.flow)}
            >
              {data.needsAuth ? t('nextcloud_reconnect') : t('link')}
            </OLButton>
          )
        )}
      </OLModalFooter>
    </OLModal>
  )
}
