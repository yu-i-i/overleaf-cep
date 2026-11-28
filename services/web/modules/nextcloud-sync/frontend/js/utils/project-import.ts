import { FetchError, getJSON } from '@/infrastructure/fetch-json'

export type Entry = { name: string; id: string; etag: string; directory: boolean }
export type Listing = { id: string; entries: Entry[] }
export type SelectedZip = Entry & { path: string }
export type ImportResult = { projectId: string }

const errors = {
  auth: 'nextcloud_import_auth',
  permission: 'nextcloud_import_permission',
  changed: 'nextcloud_import_changed',
  timeout: 'nextcloud_import_timeout',
  'folder-missing': 'nextcloud_import_changed',
  'invalid-path': 'nextcloud_import_invalid_path',
  'empty-folder': 'nextcloud_import_empty_folder',
  'too-large': 'nextcloud_import_too_large',
  'too-many': 'nextcloud_import_too_many',
  listing: 'nextcloud_import_failed',
  'listing-too-large': 'nextcloud_import_listing_too_large',
  locked: 'nextcloud_import_locked',
  'rate-limited': 'nextcloud_import_rate_limited',
} as const

export function errorKey(err: unknown, fallback = 'nextcloud_import_failed') {
  if (err instanceof FetchError) {
    if (err.response?.status === 429) return 'nextcloud_import_rate_limited'
    const code = err.data?.code
    if (typeof code === 'string' && Object.hasOwn(errors, code))
      return code === 'listing' ? fallback : errors[code as keyof typeof errors]
    if (err.response?.status === 413) return 'nextcloud_import_too_large'
  }
  return fallback
}

export function join(folder: string, name: string) {
  return folder ? folder + '/' + name : name
}

export function getListing(
  server: string,
  uid: string,
  folder: string,
  signal: AbortSignal
) {
  const query = new URLSearchParams({ server, uid, folder })
  return getJSON<Listing>('/user/nextcloud/files?' + query, { signal })
}

export function listingErrorKey(err: unknown) {
  const key = errorKey(err, 'nextcloud_import_listing_failed')
  return key === 'nextcloud_import_changed' ? 'nextcloud_import_listing_failed' : key
}
