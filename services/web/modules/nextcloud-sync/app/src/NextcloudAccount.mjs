import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { encryptor, store } from './NextcloudStore.mjs'
import { accountId, revoke } from './NextcloudAuth.mjs'
import { isAllowedAccount, isAllowedServer, SyncError } from '@overleaf/nextcloud-sync/protocol'

export async function link(
  userId, server, credentials, previousLinkId, loginServer = server
) {
  // Check before making any credential-bearing request, including revocation.
  if (!isAllowedServer(Settings.nextcloudSync, server, loginServer))
    throw new SyncError('server-unavailable')
  let storing = false
  let previousEncrypted
  try {
    const uid = await accountId(server, credentials)
    const encrypted = await encryptor.encryptJson(credentials)
    storing = true
    previousEncrypted = await store.link(
      userId, server, uid, encrypted, previousLinkId, loginServer
    )
  } catch (err) {
    // Revoke only before storage or after a known transaction rejection.
    // An unexpected database error may mean that the commit succeeded.
    if (
      !storing ||
      (err instanceof SyncError &&
        ['server-unavailable', 'already-linked', 'different-account'].includes(
          err.code
        ))
    ) {
      try {
        await revoke(server, credentials)
      } catch {
        logger.warn(
          { userId },
          'Could not revoke the unused Nextcloud app password'
        )
      }
    }
    throw err
  }
  // Best effort, strictly after a successful commit. A failed revocation or
  // decryption must not turn a successful reconnect into a failed login.
  if (previousEncrypted) {
    try {
      const previous = await encryptor.decryptToJson(previousEncrypted)
      if (previous.appPassword !== credentials.appPassword)
        await revoke(server, previous)
    } catch {
      logger.warn(
        { userId },
        'Could not revoke the replaced Nextcloud app password'
      )
    }
  }
}

export async function unlink(userId, options) {
  const account = await store.unlink(String(userId), options)
  if (isAllowedAccount(Settings.nextcloudSync, account)) {
    try {
      await revoke(
        account.server,
        await encryptor.decryptToJson(account.encrypted)
      )
    } catch {
      logger.warn(
        { userId },
        'Could not revoke the removed Nextcloud app password'
      )
    }
  }
}
