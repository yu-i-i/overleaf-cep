import { beforeEach, expect, it, vi } from 'vitest'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'

const { accountId, encryptJson, decryptToJson, storeLink, revoke, warn } =
  vi.hoisted(() => ({
    accountId: vi.fn(),
    encryptJson: vi.fn(),
    decryptToJson: vi.fn(),
    storeLink: vi.fn(),
    revoke: vi.fn(),
    warn: vi.fn(),
  }))

vi.mock('@overleaf/settings', () => ({
  default: { nextcloudSync: { servers: ['https://cloud.example.org', 'https://gateway2.example.org'], grantedServers: { 'https://cloud.example.org': ['https://child.example.org'], 'https://gateway2.example.org': ['https://other.example.org'] }, connectionServers: ['https://cloud.example.org', 'https://child.example.org', 'https://gateway2.example.org', 'https://other.example.org'] } },
}))
vi.mock('@overleaf/logger', () => ({ default: { warn } }))
vi.mock('../../../app/src/NextcloudAuth.mjs', () => ({ accountId, revoke }))
vi.mock('../../../app/src/NextcloudStore.mjs', () => ({
  encryptor: { encryptJson, decryptToJson },
  store: { link: storeLink },
}))

import { link } from '../../../app/src/NextcloudAccount.mjs'

const userId = '507f1f77bcf86cd799439011'
const server = 'https://cloud.example.org'
const credentials = { loginName: 'alice', appPassword: 'new-password' }
const linkAccount = () => link(userId, server, credentials, 'previous-link')

beforeEach(() => {
  vi.resetAllMocks()
  accountId.mockResolvedValue('alice-id')
  encryptJson.mockResolvedValue('encrypted')
})

it('stores credentials without revoking a successful link', async () => {
  await linkAccount()
  expect(storeLink).toHaveBeenCalledWith(
    userId,
    server,
    'alice-id',
    'encrypted',
    'previous-link',
    server
  )
  expect(revoke).not.toHaveBeenCalled()
})

it.each([
  ['account identification', accountId],
  ['encryption', encryptJson],
])('revokes unused credentials after failed %s', async (_step, fn) => {
  const error = new Error('failed')
  fn.mockRejectedValueOnce(error)
  await expect(linkAccount()).rejects.toBe(error)
  expect(storeLink).not.toHaveBeenCalled()
  expect(revoke).toHaveBeenCalledExactlyOnceWith(server, credentials)
})

it.each(['server-unavailable', 'already-linked', 'different-account'])(
  'revokes credentials after a known %s rejection',
  async (code) => {
    const error = new SyncError(code)
    storeLink.mockRejectedValueOnce(error)
    await expect(linkAccount()).rejects.toBe(error)
    expect(revoke).toHaveBeenCalledExactlyOnceWith(server, credentials)
  }
)

it('does not revoke credentials after an uncertain database failure', async () => {
  const error = new Error('Unknown transaction commit result')
  storeLink.mockRejectedValueOnce(error)
  await expect(linkAccount()).rejects.toBe(error)
  expect(revoke).not.toHaveBeenCalled()
})

it('preserves the original error if revocation also fails', async () => {
  const error = new Error('encryption failed')
  encryptJson.mockRejectedValueOnce(error)
  revoke.mockRejectedValueOnce(new Error('revocation failed'))
  await expect(linkAccount()).rejects.toBe(error)
  expect(warn).toHaveBeenCalledOnce()
})


it('revokes only the replaced app password after a successful reconnect', async () => {
  const previous = { loginName: 'alice', appPassword: 'old-password' }
  storeLink.mockResolvedValueOnce('previous-encrypted')
  decryptToJson.mockResolvedValueOnce(previous)
  await linkAccount()
  expect(decryptToJson).toHaveBeenCalledExactlyOnceWith('previous-encrypted')
  expect(revoke).toHaveBeenCalledExactlyOnceWith(server, previous)
  expect(storeLink.mock.invocationCallOrder[0]).toBeLessThan(revoke.mock.invocationCallOrder[0])
})

it('does not revoke an app password reused by the new connection', async () => {
  storeLink.mockResolvedValueOnce('previous-encrypted')
  decryptToJson.mockResolvedValueOnce({ ...credentials, loginName: 'old-login-name' })
  await linkAccount()
  expect(revoke).not.toHaveBeenCalled()
})

it('does not fail a successful reconnect if old password revocation fails', async () => {
  storeLink.mockResolvedValueOnce('previous-encrypted')
  decryptToJson.mockResolvedValueOnce({ ...credentials, appPassword: 'old-password' })
  revoke.mockRejectedValueOnce(new Error('revocation failed'))
  await expect(linkAccount()).resolves.toBeUndefined()
  expect(warn).toHaveBeenCalledOnce()
})

it('does not fail a successful reconnect if old credentials cannot be decrypted', async () => {
  storeLink.mockResolvedValueOnce('previous-encrypted')
  decryptToJson.mockRejectedValueOnce(new Error('decryption failed'))
  await expect(linkAccount()).resolves.toBeUndefined()
  expect(revoke).not.toHaveBeenCalled()
  expect(warn).toHaveBeenCalledOnce()
})

it('never contacts an unapproved server, even to revoke credentials', async () => {
  await expect(link(userId, 'https://unapproved.example.org', credentials))
    .rejects.toMatchObject({ code: 'server-unavailable' })
  expect(accountId).not.toHaveBeenCalled()
  expect(revoke).not.toHaveBeenCalled()
  expect(storeLink).not.toHaveBeenCalled()
})

it('identifies and stores a granted account on its actual instance', async () => {
  const child = 'https://child.example.org'
  await link(userId, child, credentials, undefined, server)
  expect(accountId).toHaveBeenCalledExactlyOnceWith(child, credentials)
  expect(storeLink).toHaveBeenCalledExactlyOnceWith(
    userId, child, 'alice-id', 'encrypted', undefined, server
  )
})

it('does not contact a server allowed only for a different gateway', async () => {
  await expect(link(userId, 'https://other.example.org', credentials, undefined, server))
    .rejects.toMatchObject({ code: 'server-unavailable' })
  expect(accountId).not.toHaveBeenCalled()
  expect(revoke).not.toHaveBeenCalled()
  expect(storeLink).not.toHaveBeenCalled()
})
