import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJSON, postJSON } from '@/infrastructure/fetch-json'
import useAsync from '@/shared/hooks/use-async'
import NextcloudLogo from './svgs/nextcloud-logo'
import ServerSelector from './server-selector'
import AuthorizationLink from './authorization-link'
import type { Account } from '../utils/account'
import useNextcloudLogin from '../hooks/use-nextcloud-login'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import '../../stylesheets/nextcloud-dropdown.css'
import {
  OLModal,
  OLModalHeader,
  OLModalTitle,
  OLModalBody,
  OLModalFooter,
} from '@/shared/components/ol/ol-modal'

export function NextcloudSyncWidget() {
  const { t } = useTranslation()
  const { data, runAsync, isError, setData } = useAsync<Account>()
  const [selectedServer, setSelectedServer] = useState('')
  const [unlinking, setUnlinking] = useState(false)
  const [error, setError] = useState('')
  const [confirmUnlink, setConfirmUnlink] = useState(false)

  const refresh = useCallback(
    () => runAsync(getJSON<Account>('/user/nextcloud/status')).catch(() => {}),
    [runAsync]
  )
  useEffect(() => {
    refresh()
  }, [refresh])

  const {
    flow,
    busy: linking,
    error: loginError,
    login,
    cancel,
    openAuthorization,
  } = useNextcloudLogin(refresh)
  const busy = linking || unlinking

  const server = data?.linked
    ? data.server
    : data?.servers.includes(selectedServer)
      ? selectedServer
      : data?.servers[0]

  async function unlink() {
    setUnlinking(true)
    setError('')
    try {
      await postJSON('/user/nextcloud/unlink')
      cancel()
      setSelectedServer('')
      setData({
        linked: false,
        needsAuth: false,
        serverUnavailable: false,
        servers: data?.servers || [],
        serverNames: data?.serverNames,
      })
      await refresh()
    } catch {
      setError(t('nextcloud_connection_error'))
    } finally {
      setUnlinking(false)
      setConfirmUnlink(false)
    }
  }

  return (
    <>
      <div className="settings-widget-container">
        <div>
          <NextcloudLogo size={40} />
        </div>
        <div className="description-container" id="nextcloud-sync">
          <div className="title-row">
            <h4>Nextcloud</h4>
          </div>
          <p className="small">
            {!data && !isError ? (
              <span>{t('loading')}…</span>
            ) : (
              t('nextcloud_description')
            )}
          </p>
          {data?.linked && (
            <p className="small">
              {t('nextcloud_linked_as', {
                uid: data.uid,
                server: data.server,
              })}
            </p>
          )}
          {data?.serverUnavailable && (
            <Notification
              type="warning"
              content={t('nextcloud_other_server')}
            />
          )}
          {data?.needsAuth && !data.serverUnavailable && (
            <Notification type="warning" content={t('nextcloud_auth')} />
          )}
          {data && !data.linked && data.servers.length === 1 && server && (
            <p className="small">
              {t('nextcloud_card', {
                server: data.serverNames?.[server] || server,
              })}
            </p>
          )}
          {data && !data.linked && data.servers.length > 1 && (
            <ServerSelector
              id="nextcloud-server"
              servers={data.servers}
              serverNames={data.serverNames}
              server={server}
              disabled={busy || Boolean(flow)}
              onSelect={setSelectedServer}
              className="mb-2"
            />
          )}
          {flow && (
            <AuthorizationLink
              url={flow.url}
              onClick={openAuthorization}
            />
          )}
          {(error || loginError || isError) && (
            <Notification
              type="error"
              content={error || loginError || t('nextcloud_connection_error')}
            />
          )}
        </div>
        <div>
          {data ? (
            <>
              {(!data.linked || (data.needsAuth && !data.serverUnavailable)) && (
                <OLButton
                  variant="secondary"
                  isLoading={linking}
                  disabled={busy || Boolean(flow) || !server}
                  onClick={() => {
                    setError('')
                    login(server)
                  }}
                >
                  {data.linked ? t('nextcloud_reconnect') : t('link')}
                </OLButton>
              )}
              {data.linked && !flow && (
                <OLButton
                  variant="danger-ghost"
                  onClick={() => setConfirmUnlink(true)}
                  disabled={busy}
                >
                  {unlinking ? t('unlinking') : t('unlink')}
                </OLButton>
              )}
            </>
          ) : isError ? (
            <OLButton variant="secondary" onClick={refresh}>
              {t('try_again')}
            </OLButton>
          ) : null}
        </div>
      </div>
      <OLModal
        show={confirmUnlink}
        onHide={() => setConfirmUnlink(false)}
        backdrop="static"
        id="nextcloud-unlink-modal"
        themed
      >
        <OLModalHeader>
          <OLModalTitle>
            {t('unlink_provider_account_title', { provider: 'Nextcloud' })}
          </OLModalTitle>
        </OLModalHeader>
        <OLModalBody>
          <p>{t('nextcloud_unlink_warning')}</p>
        </OLModalBody>
        <OLModalFooter>
          <OLButton
            variant="secondary"
            onClick={() => setConfirmUnlink(false)}
            disabled={busy}
          >
            {t('cancel')}
          </OLButton>
          <OLButton variant="danger-ghost" onClick={unlink} disabled={busy}>
            {unlinking ? t('unlinking') : t('unlink')}
          </OLButton>
        </OLModalFooter>
      </OLModal>
    </>
  )
}
