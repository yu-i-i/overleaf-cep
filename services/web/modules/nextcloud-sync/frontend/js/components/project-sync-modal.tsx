import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, postJSON } from '@/infrastructure/fetch-json'
import LoadingSpinner from '@/shared/components/loading-spinner'
import useNextcloudLogin from '../hooks/use-nextcloud-login'
import Notification from '@/shared/components/notification'
import OLFormSwitch from '@/shared/components/ol/ol-form-switch'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import {
  OLModal,
  OLModalHeader,
  OLModalTitle,
  OLModalBody,
  OLModalFooter,
} from '@/shared/components/ol/ol-modal'

import type useProjectSyncStatus from '../hooks/use-project-sync-status'
import {
  actionMessages,
  folderConflictMessage,
  messages,
  type Source,
  type Status,
  type SyncAction,
} from '../utils/project-sync-status'
import ConflictFile from './conflict-file'
import ServerSelector from './server-selector'
import AuthorizationLink from './authorization-link'

export default function ProjectSyncModal({
  hide,
  url,
  syncStatus,
  server,
  setSelectedServer,
}: {
  hide: () => void
  url: string
  syncStatus: ReturnType<typeof useProjectSyncStatus>
  server?: string
  setSelectedServer: (server: string) => void
}) {
  const { t, i18n } = useTranslation()
  const { status, setStatus, readError, refreshStatus } = syncStatus
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const login = useNextcloudLogin(refreshStatus)
  const [choices, setChoices] = useState(new Map<string, Source>())
  const conflictsByPath = new Map(
    status?.conflicts?.map((file) => [file.path, file])
  )
  const selected = (status?.conflicts || []).flatMap(({ id, canImport }) => {
    const source = choices.get(id)
    return source === 'overleaf' || (source === 'nextcloud' && canImport)
      ? [{ id, source }]
      : []
  })

  async function run(action: SyncAction) {
    setBusy(true)
    setError('')
    try {
      if (action === 'resolve') {
        await postJSON(url + '/resolve', { body: { choices: selected } })
        setChoices(new Map())
      } else {
        await postJSON(url + '/sync-now', {
          body: {
            action,
            ...((action === 'overwrite-folder' || action === 'rename-folder') && {
              folderConflictId: status?.folderConflictId,
            }),
          },
        })
      }
      setStatus(
        (previous) =>
          previous && {
            ...previous,
            state: 'queued',
            enabled: true,
            paths: previous.hasConflicts ? previous.paths : [],
          }
      )
      refreshStatus()
    } catch (err) {
      if (err instanceof FetchError && err.response?.status === 429) {
        setError(t('nextcloud_rate_limited'))
      } else if (
        err instanceof FetchError &&
        err.response?.status === 409 &&
        (action === 'resolve' ||
          action === 'overwrite-folder' ||
          action === 'rename-folder')
      ) {
        setError(
          t(
            action === 'resolve'
              ? 'nextcloud_choices_changed'
              : 'nextcloud_folder_confirmation_changed'
          )
        )
      } else {
        setError(t('nextcloud_sync_error'))
      }
      refreshStatus()
    } finally {
      setBusy(false)
    }
  }

  async function toggle(enabled: boolean, close = false) {
    setBusy(true)
    setError('')
    try {
      await postJSON(url + '/settings', { body: { enabled } })
      setChoices(new Map())
      // Refresh the link status after changing the project setting.
      setStatus(null)
      refreshStatus()
      if (close) hide()
    } catch {
      setError(t('nextcloud_connection_error'))
    } finally {
      setBusy(false)
    }
  }

  const state = status?.state
  const initialCollision = state === 'folder-exists'
  const folderCollision = initialCollision || state === 'folder-rename-conflict'
  const hasFolderConfirmation = folderCollision && status?.folderConflictId
  const syncPending = state === 'queued' || state === 'running'
  const rateLimited = state === 'rate-limited'
  const showConflicts =
    state === 'conflict' ||
    ((syncPending || rateLimited) && status?.hasConflicts === true)
  const account =
    state === 'account' || state === 'auth' || state === 'server-unavailable'
  const canLink = state === 'account' || state === 'auth'
  const actionable =
    status?.enabled &&
    state &&
    !account &&
    state !== 'inactive' &&
    (!syncPending || showConflicts)
  const action =
    showConflicts && conflictsByPath.size
      ? 'resolve'
      : state === 'review'
        ? 'resume'
        : state === 'folder-missing'
          ? 'new-folder'
          : 'sync'
  const onlyLockedConflicts =
    state === 'conflict' &&
    Boolean(status?.lockedPaths?.length) &&
    !status?.paths?.length &&
    !status?.oversizedPaths?.length
  const warning =
    showConflicts ||
    rateLimited ||
    state === 'review' ||
    state === 'folder-missing' ||
    state === 'folder-exists' ||
    state === 'folder-rename-conflict' ||
    state === 'folder-name' ||
    state === 'too-large' ||
    state === 'listing-too-large' ||
    state === 'locked'

  function warningMessage(status: Status) {
    if (rateLimited) return messages['rate-limited']
    if (onlyLockedConflicts) return 'nextcloud_locked'
    if (showConflicts) {
      return syncPending ? 'nextcloud_conflicts_pending' : 'nextcloud_conflict'
    }
    if (state === 'review' && status.folderReview) {
      return 'nextcloud_folder_review'
    }
    if (folderCollision && !status.folderConflictId) {
      return folderConflictMessage(status.folderConflictReason)
    }
    return messages[status.state]
  }

  return (
    <OLModal
      show
      onHide={() => {
        if (initialCollision) {
          if (!busy) void toggle(false, true)
        } else hide()
      }}
      backdrop="static"
      id="nextcloud-sync-modal"
      themed
      scrollable={
        showConflicts || state === 'too-large' || Boolean(status?.lockedPaths?.length)
      }
    >
      <OLModalHeader closeButton>
        <OLModalTitle>{t('nextcloud_sync_title')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {readError ? (
          <Notification
            type="error"
            content={t('nextcloud_connection_error')}
          />
        ) : !status ? (
          <LoadingSpinner loadingText={t('loading')} />
        ) : (
          <>
            {(status.enabled || status.state === 'disabled') && (
              <OLFormGroup className="d-flex align-items-center justify-content-between gap-3 mb-3">
                <OLFormLabel htmlFor="nextcloud-project-enabled" className="mb-0">
                  {t('nextcloud_enable_project')}
                </OLFormLabel>
                <OLFormSwitch
                  id="nextcloud-project-enabled"
                  label={t('nextcloud_enable_project')}
                  checked={status.enabled}
                  disabled={busy || status.unlinking}
                  onChange={(event) => toggle(event.target.checked)}
                />
              </OLFormGroup>
            )}
            {status.folder && (
              <p>
                <a
                  href={status.folderUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {status.folder}
                </a>
              </p>
            )}
            {status.mode === 'export' && <p>{t('nextcloud_export_only')}</p>}
            {warning ? (
              <Notification
                className="mb-3"
                type="warning"
                content={t(warningMessage(status))}
              />
            ) : (
              <p>
                {t(
                  status.unlinking && state === 'disabled'
                    ? 'nextcloud_disabling'
                    : messages[status.state] || 'nextcloud_sync_error'
                )}
              </p>
            )}
            {state === 'account' && (status.servers?.length || 0) > 1 && (
              <ServerSelector
                id="nextcloud-project-server"
                servers={status.servers}
                serverNames={status.serverNames}
                server={server}
                disabled={login.busy || Boolean(login.flow)}
                onSelect={setSelectedServer}
                className="mb-2"
              />
            )}
            {canLink && server &&
              (state !== 'account' || (status.servers?.length || 0) <= 1) && (
                <p>
                  {t('nextcloud_card', {
                    server: status.serverNames?.[server] || server,
                  })}
                </p>
              )}
            {login.flow && (
              <AuthorizationLink
                url={login.flow.url}
                onClick={login.openAuthorization}
              />
            )}
            {login.error && (
              <Notification type="error" content={login.error} />
            )}
            {!account && Boolean(status.paths?.length) && (
              <ul>
                {status.paths?.map((path) => {
                  const file = conflictsByPath.get(path)
                  if (!file)
                    return (
                      <li key={path}>
                        <code>{path}</code>
                        {showConflicts && status.conflicts && (
                          <p>{t('nextcloud_path_conflict')}</p>
                        )}
                      </li>
                    )
                  return (
                    <li key={path} className="mb-2">
                      <ConflictFile
                        file={file}
                        choice={choices.get(file.id)}
                        disabled={busy || syncPending || rateLimited}
                        onSelect={(source) =>
                          setChoices((previous) => {
                            const next = new Map(previous)
                            if (source === 'skip') next.delete(file.id)
                            else next.set(file.id, source)
                            return next
                          })
                        }
                      />
                    </li>
                  )
                })}
              </ul>
            )}
            {!account && Boolean(status.oversizedPaths?.length) && (
              <>
                <Notification
                  type="warning"
                  content={t('nextcloud_too_large')}
                />
                <ul>
                  {status.oversizedPaths?.map((path) => (
                    <li key={path}>
                      <code>{path}</code>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!account && Boolean(status.lockedPaths?.length) && (
              <>
                {state !== 'locked' && !onlyLockedConflicts && (
                  <Notification type="warning" content={t('nextcloud_locked')} />
                )}
                <ul>
                  {status.lockedPaths?.map((path) => (
                    <li key={path}>
                      <code>{path}</code>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {status.lastSynced && (
              <p className="small">
                {t('nextcloud_last_synced', {
                  time: new Date(status.lastSynced).toLocaleString(
                    i18n.language
                  ),
                })}
              </p>
            )}
          </>
        )}
        {error && <Notification type="error" content={error} />}
      </OLModalBody>
      <OLModalFooter>
        <OLButton
          variant="secondary"
          disabled={initialCollision && busy}
          onClick={() => (initialCollision ? toggle(false, true) : hide())}
        >
          {t(initialCollision ? 'cancel' : 'close')}
        </OLButton>
        {canLink && !readError ? (
          <OLButton
            onClick={() => login.login(server, true)}
            isLoading={login.busy}
            disabled={login.busy || Boolean(login.flow) || !server}
          >
            {state === 'auth' ? t('nextcloud_reconnect') : t('link')}
          </OLButton>
        ) : null}
        {state === 'server-unavailable' && (
          <OLButton
            href="/user/settings#project-sync"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('nextcloud_account_settings')}
          </OLButton>
        )}
        {hasFolderConfirmation && !readError && (
          <>
            <OLButton
              variant="danger"
              disabled={busy}
              onClick={() => run('overwrite-folder')}
            >
              {t('overwrite')}
            </OLButton>
            <OLButton
              disabled={busy}
              onClick={() => run('rename-folder')}
            >
              {t('rename')}
            </OLButton>
          </>
        )}
        {actionable &&
          !hasFolderConfirmation &&
          !readError &&
          !login.flow &&
          !login.busy && (
            <OLButton
              onClick={() => run(action)}
              isLoading={busy}
              disabled={
                rateLimited ||
                syncPending ||
                (action === 'resolve' && !selected.length)
              }
            >
              {t(actionMessages[action])}
            </OLButton>
          )}
      </OLModalFooter>
    </OLModal>
  )
}
