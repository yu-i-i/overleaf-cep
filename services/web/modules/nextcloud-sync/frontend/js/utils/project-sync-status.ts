export const messages = {
  account: 'nextcloud_account_needed',
  'server-unavailable': 'nextcloud_other_server',
  auth: 'nextcloud_auth',
  inactive: 'nextcloud_inactive',
  disabled: 'nextcloud_disabled',
  queued: 'nextcloud_queued',
  running: 'nextcloud_running',
  ok: 'nextcloud_synced',
  conflict: 'nextcloud_conflict',
  review: 'nextcloud_review',
  'folder-missing': 'nextcloud_folder_missing',
  'folder-exists': 'nextcloud_folder_exists',
  'folder-rename-conflict': 'nextcloud_folder_rename_conflict',
  'folder-name': 'nextcloud_folder_name',
  changed: 'nextcloud_changed',
  'too-large': 'nextcloud_too_large',
  'too-many': 'nextcloud_too_many',
  quota: 'nextcloud_quota',
  locked: 'nextcloud_locked',
  'rate-limited': 'nextcloud_sync_rate_limited',
  listing: 'nextcloud_listing',
  'listing-too-large': 'nextcloud_listing_too_large',
  folder: 'nextcloud_folder_error',
  error: 'nextcloud_sync_error',
} as const

export type Source = 'overleaf' | 'nextcloud'
export type Conflict = {
  id: string
  path: string
  hasOverleaf: boolean
  hasNextcloud: boolean
  canImport: boolean
}
export type Status = {
  state: keyof typeof messages
  enabled: boolean
  unlinking?: boolean
  disconnectedEnabled?: boolean
  hasConflicts?: boolean
  folderReview?: boolean
  warningState?: keyof typeof messages
  server?: string
  servers?: string[]
  serverNames?: Record<string, string>
  mode?: 'edit' | 'export'
  folder?: string
  folderConflictId?: string
  folderConflictReason?:
    | 'file'
    | 'linked'
    | 'changed'
    | 'inspection-timeout'
    | 'inspection-limit'
    | 'source-contained'
  folderUrl?: string
  paths?: string[]
  oversizedPaths?: string[]
  lockedPaths?: string[]
  conflicts?: Conflict[]
  lastSynced?: string
}

export function statusColor(status: Status | null, readError: boolean) {
  if (!status?.enabled && !status?.disconnectedEnabled) return
  if (
    readError ||
    status.state === 'account' ||
    status.state === 'server-unavailable' ||
    status.state === 'auth' ||
    status.state === 'error'
  )
    return 'danger'
  if (status.hasConflicts || status.warningState) return 'warning'
  if (['ok', 'queued', 'running', 'changed'].includes(status.state))
    return 'success'
  return 'warning'
}

export const actionMessages = {
  resolve: 'nextcloud_apply_choices',
  resume: 'nextcloud_resume',
  'new-folder': 'nextcloud_new_folder',
  sync: 'nextcloud_sync_now',
} as const

export type SyncAction =
  | keyof typeof actionMessages
  | 'overwrite-folder'
  | 'rename-folder'

export function folderConflictMessage(reason: Status['folderConflictReason']) {
  switch (reason) {
    case 'file':
      return 'nextcloud_folder_occupied_by_file'
    case 'linked':
      return 'nextcloud_folder_linked'
    case 'inspection-timeout':
      return 'nextcloud_folder_inspection_timeout'
    case 'inspection-limit':
      return 'nextcloud_folder_inspection_limit'
    case 'source-contained':
      return 'nextcloud_folder_contains_source'
    default:
      return 'nextcloud_folder_rename_blocked'
  }
}

export function statusBadgeMessage(
  status: Status,
  color: ReturnType<typeof statusColor>,
  readError: boolean
) {
  if (readError) return 'nextcloud_connection_error'
  if (color === 'warning' && status.hasConflicts) return 'nextcloud_conflict'
  if (status.state === 'review' && status.folderReview) {
    return 'nextcloud_folder_review'
  }
  return messages[
    color === 'warning' && status.warningState ? status.warningState : status.state
  ]
}
