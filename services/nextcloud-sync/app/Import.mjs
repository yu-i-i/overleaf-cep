import { NextcloudClient } from './providers/nextcloud/NextcloudClient.mjs'
import { decryptCredentials } from './providers/nextcloud/Credentials.mjs'
import { readTree } from './Tree.mjs'
import { isAllowedAccount, safeSegment, SyncError } from '@overleaf/nextcloud-sync/protocol'
import { DavError, isImportTimeout, remainingImportTime, signalWithTimeout } from '@overleaf/nextcloud-sync/http'

const validPath = (path) =>
  typeof path === 'string' && (path === '' || path.split('/').every(safeSegment))

// Read-only access to Nextcloud on behalf of the authenticated Overleaf user.
export async function importRequest(store, operation, body, res, shutdown) {
  const { userId, linkId, credentialId, path, maxBytes, maxEntries, timeout, entry } = body ?? {}
  if (
    !/^[a-f0-9]{24}$/i.test(userId) ||
    typeof linkId !== 'string' || typeof credentialId !== 'string' ||
    !validPath(path) ||
    !Number.isSafeInteger(maxBytes) || maxBytes <= 0 ||
    !Number.isSafeInteger(maxEntries) || maxEntries <= 0 ||
    !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647
  ) return res.sendStatus(400)

  const deadline = Date.now() + timeout
  async function account() {
    shutdown?.throwIfAborted()
    remainingImportTime(deadline)
    const current = await store.account(userId, true)
    remainingImportTime(deadline)
    if (!current || current.suspended ||
        !isAllowedAccount(store.config, current) ||
        current.linkId !== linkId || current.credentialId !== credentialId)
      throw new SyncError('changed')
    if (current.authError) throw new SyncError('auth')
    return current
  }

  try {
    const current = await account()
    const credentials = await decryptCredentials(current.encrypted)
    const dav = new NextcloudClient(
      current.server, current.uid, credentials, maxBytes,
      signalWithTimeout(shutdown, remainingImportTime(deadline))
    )
    if (operation === 'stat') {
      const result = await dav.stat(path)
      await account()
      return res.json(result)
    }
    if (operation === 'listing') {
      const listing = await dav.listing(path, 1)
      await account()
      return res.json(listing ? [...listing] : null)
    }
    if (operation === 'tree') {
      if (!path) return res.sendStatus(400)
      const root = await dav.stat(path)
      if (!root?.directory || root.id !== entry?.id || root.etag !== entry?.etag)
        throw new SyncError('changed')
      // Import may discard ignored files and empty directories. Keep a separate
      // traversal safety ceiling; the web importer checks the retained entities.
      const maxTraversalEntries = Math.max(20_000, maxEntries * 10)
      const { files, dirs } = await readTree(dav, { path, ...root }, maxTraversalEntries, account)
      await account()
      return res.json({ files: [...files], dirs: [...dirs] })
    }
    if (operation === 'download') {
      if (!path || !entry || entry.directory !== false ||
          !Number.isSafeInteger(entry.size) || entry.size < 0 ||
          typeof entry.etag !== 'string' || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(entry.etag))
        return res.sendStatus(400)
      const bytes = await dav.download(path, entry)
      await account()
      return res.type('application/octet-stream').send(bytes)
    }
    return res.sendStatus(404)
  } catch (err) {
    if (shutdown?.aborted) return res.set('Connection', 'close').sendStatus(503)
    if (isImportTimeout(err)) return res.status(409).json({ code: 'timeout' })
    if (err instanceof SyncError) return res.status(409).json({ code: err.code })
    if (err instanceof DavError) {
      if (err.status === 401) {
        // Only invalidate the credentials used by this request, not a new
        // password saved by a concurrent reconnect.
        const invalidated = await store.markAuthError(userId, linkId, credentialId)
        return res.status(409).json({ code: invalidated ? 'auth' : 'changed' })
      }
      return res.status(502).json({ davStatus: err.status })
    }
    throw err
  }
}
