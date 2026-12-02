import { expect, it } from 'vitest'
import { statusBadgeMessage, statusColor, type Status } from '../../../frontend/js/utils/project-sync-status'

it.each(['queued', 'running'] as const)('does not show success before the first completed pass (%s)', state => {
  expect(statusColor({ enabled: true, state })).toBeUndefined()
})

it.each([
  ['ok', 'success'],
  ['conflict', 'warning'],
  ['changed', 'warning'],
  ['error', 'danger'],
  ['auth', 'danger'],
] as const)('keeps the previous result (%s) during another pass', (lastResultState, color) => {
  for (const state of ['queued', 'running'] as const) {
    const status: Status = { enabled: true, state, lastResultState }
    expect(statusColor(status)).toBe(color)
    expect(statusBadgeMessage(status)).not.toBe('nextcloud_' + state)
  }
})

it('hides the badge for an unlinked or disabled project', () => {
  expect(statusColor({ state: 'account', enabled: false, disconnectedEnabled: true })).toBeUndefined()
  expect(statusColor({ state: 'disabled', enabled: false, lastResultState: 'ok' })).toBeUndefined()
})

it('shows a completed initial folder collision even though opt-in was suspended', () => {
  expect(statusColor({ state: 'folder-exists', enabled: false, lastResultState: 'folder-exists' })).toBe('warning')
})
