import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import OLSpinner from '@/shared/components/ol/ol-spinner'
import {
  getListing,
  join,
  listingErrorKey,
  type Entry,
  type Listing,
  type SelectedZip,
} from '../utils/project-import'

type TreeProps = {
  server: string
  uid: string
  folder: string
  importing: boolean
  selectedZip: SelectedZip | null
  navigate: (folder: string) => void
  selectZip: (zip: SelectedZip) => void
  collapseFolder: (folder: string) => void
  onAuthError: () => void
}

export default function PickerEntries({
  listing,
  ...props
}: TreeProps & { listing: Listing }) {
  const { t } = useTranslation()
  const { folder, importing, selectedZip, selectZip } = props
  const entries = [...listing.entries].sort(
    (a, b) =>
      Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)
  )

  if (!entries.length) {
    return (
      <p className="nextcloud-import-empty">{t('nextcloud_import_no_entries')}</p>
    )
  }

  return (
    <>
      {entries.map((entry) => {
        const path = join(folder, entry.name)
        if (entry.directory) {
          return <PickerFolder key={path} {...props} entry={entry} />
        }
        const selected = selectedZip?.path === path
        return (
          <div className="nextcloud-import-row" key={path}>
            <span className="nextcloud-import-toggle-spacer" aria-hidden="true" />
            <button
              type="button"
              className="nextcloud-import-entry"
              disabled={importing}
              aria-pressed={selected}
              onClick={() => selectZip({ ...entry, path })}
            >
              <MaterialIcon type="description" />
              <span className="nextcloud-import-entry-name">{entry.name}</span>
              {selected && <MaterialIcon type="check" />}
            </button>
          </div>
        )
      })}
    </>
  )
}

function PickerFolder({ entry, ...props }: TreeProps & { entry: Entry }) {
  const { t } = useTranslation()
  const { server, uid, folder, importing, navigate, collapseFolder, onAuthError } =
    props
  const path = join(folder, entry.name)
  const [expanded, setExpanded] = useState(false)
  const [listing, setListing] = useState<Listing | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!expanded || listing) return
    const controller = new AbortController()
    getListing(server, uid, path, controller.signal)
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
    return () => controller.abort()
  }, [expanded, listing, server, uid, path, onAuthError])

  function toggle() {
    if (expanded) {
      collapseFolder(path)
    } else {
      setError('')
    }
    setExpanded(!expanded)
  }

  return (
    <>
      <div className="nextcloud-import-row">
        <button
          type="button"
          className="nextcloud-import-toggle"
          disabled={importing}
          aria-expanded={expanded}
          aria-label={entry.name}
          onClick={toggle}
        >
          <MaterialIcon type={expanded ? 'expand_more' : 'chevron_right'} />
        </button>
        <button
          type="button"
          className="nextcloud-import-entry"
          disabled={importing}
          onClick={() => navigate(path)}
        >
          <MaterialIcon type="folder" />
          <span className="nextcloud-import-entry-name">{entry.name}</span>
        </button>
      </div>
      <div className="nextcloud-import-children" hidden={!expanded}>
        {listing ? (
          <PickerEntries {...props} folder={path} listing={listing} />
        ) : (
          expanded && (error ? (
            <p className="nextcloud-import-branch-status" role="alert">
              {t(error)}
            </p>
          ) : (
            <div className="nextcloud-import-branch-status" role="status">
              <OLSpinner />
              <span className="visually-hidden">{t('loading')}</span>
            </div>
          ))
        )}
      </div>
    </>
  )
}
