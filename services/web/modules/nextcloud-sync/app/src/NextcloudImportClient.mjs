import Settings from '@overleaf/settings'
import { DavError, isImportTimeout, remainingImportTime } from '@overleaf/nextcloud-sync/http'
import { readBytes, SyncError } from '@overleaf/nextcloud-sync/protocol'

// The service owns WebDAV access and credentials.
export class NextcloudImportClient {
  constructor(account, deadline = Date.now() + (Settings.projectUploadTimeout ?? 120_000)) {
    this.account = account
    this.deadline = deadline
  }

  async request(operation, path, entry, read = res => res.json()) {
    const url = new URL(
      `import/${operation}`,
      Settings.apis.nextcloudSync.url.replace(/\/?$/, '/')
    )
    const { user, pass } = Settings.apis.web
    const { userId, linkId, credentialId } = this.account
    const timeout = remainingImportTime(this.deadline)
    const signal = AbortSignal.timeout(timeout)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64'),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          userId, linkId, credentialId, path, entry,
          maxBytes: Settings.maxUploadSize,
          maxEntries: Settings.maxEntitiesPerProject,
          timeout,
        }),
        redirect: 'error',
        signal,
      })
      if (res.status === 409) {
        const { code } = await res.json()
        throw new SyncError(code, path)
      }
      if (res.status === 502) {
        const { davStatus } = await res.json()
        throw new DavError(davStatus, 'import')
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new Error('Nextcloud import service returned HTTP ' + res.status)
      }
      // Keep timeout handling active until the entire response has been read.
      const result = await read(res)
      remainingImportTime(this.deadline)
      return result
    } catch (err) {
      if (signal.aborted || isImportTimeout(err)) throw new SyncError('timeout', path)
      throw err
    }
  }

  async stat(path) {
    return this.request('stat', path)
  }

  async listing(path) {
    const entries = await this.request('listing', path)
    return entries && new Map(entries)
  }

  async tree(root) {
    const { files, dirs } = await this.request('tree', root.path, root)
    return { files: new Map(files), dirs: new Set(dirs) }
  }

  async download(path, entry) {
    const bytes = await this.request('download', path, entry, res =>
      readBytes(res.body, Settings.maxUploadSize)
    )
    if (bytes.length !== entry.size) throw new SyncError('changed', path)
    return bytes
  }
}
