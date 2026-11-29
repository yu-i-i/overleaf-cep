import Settings from '@overleaf/settings'
import { signalWithTimeout } from '@overleaf/nextcloud-sync/http'
import { readFileVersion } from './History.mjs'
import { blobHash } from '../BlobHash.mjs'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'

export class OverleafProject {
  constructor(job, credentialId, signal) {
    this.job = job
    this.credentialId = credentialId
    this.signal = signal
    this.policy = new Map()
  }

  async request(operation, data, upload) {
    const api = Settings.apis.web
    const url = new URL(
      `project/${this.job.projectId}/nextcloud/worker/${operation}`,
      api.url.replace(/\/?$/, '/')
    )
    const headers = {
      Authorization:
        'Basic ' + Buffer.from(api.user + ':' + api.pass).toString('base64'),
      'X-Nextcloud-Link': this.job.linkId,
      'X-Nextcloud-Lease': this.job.lease,
      'X-Nextcloud-Credential': this.credentialId,
    }
    const binary = upload !== undefined
    headers['Content-Type'] = binary
      ? 'application/octet-stream'
      : 'application/json'
    if (binary)
      headers['X-Nextcloud-Change'] = Buffer.from(
        JSON.stringify(data)
      ).toString('base64url')
    const res = await fetch(url, {
      method: binary ? 'PUT' : 'POST',
      headers,
      body: binary ? upload : JSON.stringify(data ?? {}),
      redirect: 'error',
      signal: signalWithTimeout(this.signal, binary ? 300_000 : 60_000),
    })
    if (res.status === 409) {
      const { code, path } = await res.json()
      throw new SyncError(code, path)
    }
    if (!res.ok) {
      await res.body?.cancel()
      if (res.status === 413) {
        // An arbitrary 413 (e.g. from a proxy) does not prove that no write occurred.
        const rejectedBeforeWrite =
          operation === 'apply' &&
          binary &&
          res.headers.get('X-Nextcloud-Import-Rejected') === 'too-large'
        throw new SyncError(
          rejectedBeforeWrite ? 'import-too-large' : 'too-large',
          data?.path
        )
      }
      throw new Error('Overleaf project API returned HTTP ' + res.status)
    }
    return res.json()
  }

  member() {
    return this.request('member')
  }

  version() {
    return this.request('version')
  }

  async snapshot(version) {
    const { files, dirs } = await this.request('snapshot', { version })
    return { files: new Map(files), dirs: new Set(dirs) }
  }

  async preparePaths(paths) {
    const names = Array.from(paths)
    for (let i = 0; i < names.length; i += 32) {
      const batch = names.slice(i, i + 32)
      const rules = await this.request('paths', { paths: batch })
      batch.forEach((name, index) => this.policy.set(name, rules[index]))
    }
  }

  validPath(path) {
    return this.policy.get(path).valid
  }

  ignore(path) {
    return this.policy.get(path).ignored
  }

  read(path, version, hash) {
    return readFileVersion(
      this.job.projectId,
      path,
      version,
      hash,
      this.maxBytes,
      this.signal
    )
  }

  confirmFile(path, file) {
    return this.request('confirm', { path, file })
  }

  async apply(path, expected, bytes, guard, expectedId) {
    let hashes = null
    if (bytes !== null) {
      const binary = blobHash(bytes)
      // FileTypeManager stores files above its text limit as binary.
      const doc =
        bytes.length <= this.maxTextBytes && bytes.includes(13)
          ? blobHash(bytes.toString('utf8').replace(/\r\n|\r/g, '\n'))
          : binary
      hashes = { binary, doc }
    }
    await guard()
    return this.request(
      'apply',
      { path, expected, expectedId, hashes },
      bytes ?? Buffer.alloc(0)
    )
  }
}
