import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { postJSON } from '@/infrastructure/fetch-json'
import Notification from '@/shared/components/notification'
import OLButton from '@/shared/components/ol/ol-button'
import OLSpinner from '@/shared/components/ol/ol-spinner'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import NextcloudBreadcrumbLogo from './svgs/nextcloud-breadcrumb-logo'
import PickerEntries from './file-tree'
import type { Account } from '../utils/account'
import {
  errorKey,
  getListing,
  listingErrorKey,
  type ImportResult,
  type Listing,
  type SelectedZip,
} from '../utils/project-import'

export default function FilePicker({
  account,
  onHide,
  onAuthError,
  checkingAccount,
}: {
  account: Account & { server: string; uid: string }
  onHide: () => void
  onAuthError: () => void
  checkingAccount: boolean
}) {
  const { t } = useTranslation()
  const [folder, setFolder] = useState('')
  const [listing, setListing] = useState<Listing | null>(null)
  const [selectedZip, setSelectedZip] = useState<SelectedZip | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [loading, setLoading] = useState(true)
  const [importing, setImporting] = useState(false)
  const { server, uid } = account

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setListing(null)
    setError('')
    getListing(server, uid, folder, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setListing(result)
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          const key = listingErrorKey(err)
          setError(key)
          if (key === 'nextcloud_import_auth') onAuthError()
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [server, uid, folder, retry, onAuthError])

  function navigate(next: string) {
    if (next === folder) {
      reloadFolder()
      return
    }
    setListing(null)
    setSelectedZip(null)
    setError('')
    setLoading(true)
    setFolder(next)
  }

  function reloadFolder() {
    setSelectedZip(null)
    setListing(null)
    setError('')
    setLoading(true)
    setRetry((value) => value + 1)
  }

  const canImportFolder = Boolean(folder)
  const needsReload =
    Boolean(error) &&
    (!listing ||
      error === 'nextcloud_import_changed' ||
      error === 'nextcloud_import_auth')
  const hasSource = Boolean(selectedZip) || canImportFolder
  const importDisabled =
    importing || loading || checkingAccount || !listing || !hasSource

  function selectZip(zip: SelectedZip) {
    setSelectedZip((previous) => (previous?.path === zip.path ? null : zip))
    if (!needsReload) setError('')
  }

  function collapseFolder(path: string) {
    setSelectedZip((previous) =>
      previous?.path.startsWith(path + '/') ? null : previous
    )
  }

  async function handleImport() {
    if (!listing || importing || checkingAccount || needsReload || !hasSource) return
    setImporting(true)
    setError('')
    const zip = selectedZip
    try {
      const result = await postJSON<ImportResult>('/project/new/nextcloud', {
        body: {
          server,
          uid,
          source: zip ? zip.path : folder,
          id: zip ? zip.id : listing.id,
          kind: zip ? 'zip' : 'folder',
          etag: zip?.etag,
        },
      })
      window.location.href = '/project/' + result.projectId
    } catch (err) {
      const key = errorKey(err)
      setError(key)
      if (key === 'nextcloud_import_auth') onAuthError()
    } finally {
      setImporting(false)
    }
  }

  return (
    <OLModal
      id="nextcloud-import-modal"
      show
      themed
      backdrop="static"
      keyboard={!importing}
      onHide={() => {
        if (!importing) onHide()
      }}
    >
      <OLModalHeader closeButton={!importing}>
        <OLModalTitle>{t('nextcloud_import_title')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        <p>
          {t('nextcloud_import_linked_as', { uid })}{' '}
          <a href={server} target="_blank" rel="noopener noreferrer">
            {server}
          </a>
        </p>
        <p>{t('nextcloud_import_description')}</p>
        <div className="nextcloud-import-navigation">
          <button
            type="button"
            className="nextcloud-import-breadcrumb nextcloud-import-root"
            disabled={importing}
            aria-label="Nextcloud root"
            aria-current={!folder ? 'location' : undefined}
            onClick={() => navigate('')}
          >
            <NextcloudBreadcrumbLogo />
          </button>
          {folder &&
            folder.split('/').map((part, index, parts) => {
              const path = parts.slice(0, index + 1).join('/')
              return (
                <span className="nextcloud-import-breadcrumb-part" key={path}>
                  <span aria-hidden="true">/</span>
                  <button
                    type="button"
                    className="nextcloud-import-breadcrumb"
                    disabled={importing}
                    aria-current={path === folder ? 'location' : undefined}
                    data-selected={Boolean(
                      listing && !selectedZip && path === folder
                    )}
                    title={'/' + path}
                    onClick={() => navigate(path)}
                  >
                    {part}
                  </button>
                </span>
              )
            })}
        </div>
        <div className="nextcloud-import-files" aria-busy={loading}>
          {loading ? (
            <div className="nextcloud-import-placeholder" role="status">
              <OLSpinner />
              <span className="visually-hidden">{t('loading')}</span>
            </div>
          ) : listing ? (
            <PickerEntries
              server={server}
              uid={uid}
              folder={folder}
              listing={listing}
              importing={importing}
              selectedZip={selectedZip}
              navigate={navigate}
              selectZip={selectZip}
              collapseFolder={collapseFolder}
              onAuthError={onAuthError}
            />
          ) : null}
        </div>
        {listing && (
          <p className="nextcloud-import-source mt-2 mb-0" aria-live="polite">
            {selectedZip || canImportFolder ? (
              <>
                {t('nextcloud_import_copy_description')}{' '}
                <code>/{selectedZip?.path ?? folder}</code>
              </>
            ) : (
              t('nextcloud_import_select_source')
            )}
          </p>
        )}
        {error && (
          <Notification className="mt-2" type="error" content={t(error)} />
        )}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={onHide} disabled={importing}>
          {t('cancel')}
        </OLButton>
        {needsReload ? (
          <OLButton
            onClick={reloadFolder}
            disabled={loading || importing || checkingAccount}
          >
            {t('nextcloud_import_reload_folder')}
          </OLButton>
        ) : (
          <OLButton
            variant="primary"
            isLoading={importing}
            disabled={importDisabled}
            onClick={handleImport}
          >
            {selectedZip ? t('import') : t('nextcloud_import_folder')}
          </OLButton>
        )}
      </OLModalFooter>
    </OLModal>
  )
}
