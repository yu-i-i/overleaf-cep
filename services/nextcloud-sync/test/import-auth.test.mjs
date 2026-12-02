import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import AccessTokenEncryptor from '@overleaf/access-token-encryptor'
import { importRequest } from '../app/Import.mjs'
import { NextcloudClient } from '../app/providers/nextcloud/NextcloudClient.mjs'

const server = 'https://cloud.example.org'
const userId = '507f1f77bcf86cd799439011'
const linkId = 'link'
const credentialId = 'credential'
const body = {
  userId, linkId, credentialId,
  path: 'Paper/file.zip',
  entry: { directory: false, id: 'file', size: 3, etag: '"file"' },
  maxBytes: 1024, maxEntries: 20, timeout: 10_000,
}

test('import authentication failures invalidate only the rejected credentials', async t => {
  const password = randomBytes(32).toString('base64')
  const label = 'nextcloud-v3'
  const previousPassword = process.env.NEXTCLOUD_TOKEN_CIPHER_PASSWORD
  const previousLabel = process.env.NEXTCLOUD_TOKEN_CIPHER_LABEL
  process.env.NEXTCLOUD_TOKEN_CIPHER_PASSWORD = password
  process.env.NEXTCLOUD_TOKEN_CIPHER_LABEL = label
  t.after(() => {
    if (previousPassword === undefined) delete process.env.NEXTCLOUD_TOKEN_CIPHER_PASSWORD
    else process.env.NEXTCLOUD_TOKEN_CIPHER_PASSWORD = previousPassword
    if (previousLabel === undefined) delete process.env.NEXTCLOUD_TOKEN_CIPHER_LABEL
    else process.env.NEXTCLOUD_TOKEN_CIPHER_LABEL = previousLabel
  })
  const encryptor = new AccessTokenEncryptor({
    cipherLabel: label, cipherPasswords: { [label]: password },
  })
  const encrypted = await encryptor.promises.encryptJson({
    loginName: 'alice', appPassword: 'test-password',
  })
  const account = { server, uid: 'alice', userId, linkId, credentialId, encrypted }

  async function run(t, { operation = 'listing', status = 401, current = account, invalidated = true, fetchError, listing, requestBody = body }) {
    const invalidations = []
    let requests = 0
    const store = {
      config: { servers: [server], grantedServers: {}, connectionServers: [server] },
      account: async () => current,
      markAuthError: async (...args) => {
        invalidations.push(args)
        return invalidated
      },
    }
    t.mock.method(globalThis, 'fetch', async () => {
      requests++
      if (fetchError) throw fetchError
      return new Response(null, { status })
    })
    if (listing) t.mock.method(NextcloudClient.prototype, 'listing', async () => listing)
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(data) { this.data = data; return this },
    }
    await importRequest(store, operation, requestBody, res)
    return { status: res.statusCode, data: res.data, invalidations, requests }
  }

  for (const operation of ['stat', 'listing', 'tree', 'download']) {
    await t.test(`HTTP 401 during ${operation}`, async t => {
      assert.deepEqual(await run(t, { operation }), {
        status: 409, data: { code: 'auth' },
        invalidations: [[userId, linkId, credentialId]], requests: 1,
      })
    })
  }
  await t.test('HTTP 403 leaves the credentials valid', async t => {
    assert.deepEqual(await run(t, { status: 403 }), {
      status: 502, data: { davStatus: 403 }, invalidations: [], requests: 1,
    })
  })
  await t.test('HTTP 423 preserves the lock error without invalidating credentials', async t => {
    assert.deepEqual(await run(t, { operation: 'download', status: 423 }), {
      status: 502, data: { davStatus: 423 }, invalidations: [], requests: 1,
    })
  })
  await t.test('a concurrent reconnect is not invalidated', async t => {
    assert.deepEqual(await run(t, { invalidated: false }), {
      status: 409, data: { code: 'changed' },
      invalidations: [[userId, linkId, credentialId]], requests: 1,
    })
  })
  await t.test('an already rejected credential returns auth without contacting Nextcloud', async t => {
    assert.deepEqual(await run(t, { current: { ...account, authError: true } }), {
      status: 409, data: { code: 'auth' }, invalidations: [], requests: 0,
    })
  })
  await t.test('a stale credential returns changed without contacting Nextcloud', async t => {
    assert.deepEqual(await run(t, { current: { ...account, credentialId: 'new' } }), {
      status: 409, data: { code: 'changed' }, invalidations: [], requests: 0,
    })
  })
  for (const name of ['TimeoutError', 'AbortError']) {
    await t.test(`${name} from WebDAV is reported as an import timeout`, async t => {
      assert.deepEqual(await run(t, { fetchError: new DOMException('Timed out', name) }), {
        status: 409, data: { code: 'timeout' }, invalidations: [], requests: 1,
      })
    })
  }

  await t.test('folder browsing is not limited by the Overleaf project entity count', async t => {
    const folder = { directory: true, id: 'root', etag: '"root"', size: 0 }
    const file = { directory: false, id: 'file', etag: '"file"', size: 3 }
    const listing = new Map([['', folder], ['Paper', folder]])
    for (let i = 0; i < 3000; i++) listing.set(`image-${i}.png`, file)
    assert.deepEqual(await run(t, { listing }), {
      status: 200, data: [...listing], invalidations: [], requests: 0,
    })
  })

  await t.test('import traversal allows more entries than the retained project limit', async t => {
    const folder = { directory: true, id: 'root', etag: '"root"', size: 0 }
    const file = { directory: false, id: 'file', etag: '"file"', size: 3 }
    const listing = new Map([['', folder], ['main.tex', file]])
    for (let i = 0; i < 100; i++) listing.set(`ignored-${i}.aux`, file)
    const requestBody = { ...body, path: 'Paper', entry: folder }
    assert.deepEqual(await run(t, { operation: 'tree', listing, requestBody }), {
      status: 200, data: { files: [...listing].slice(1), dirs: [] }, invalidations: [], requests: 0,
    })
  })

  await t.test('import traversal retains a raw safety ceiling', async t => {
    const folder = { directory: true, id: 'root', etag: '"root"', size: 0 }
    const file = { directory: false, id: 'file', etag: '"file"', size: 3 }
    const listing = new Map([['', folder]])
    for (let i = 0; i < 20_001; i++) listing.set(`ignored-${i}.aux`, file)
    const requestBody = { ...body, path: 'Paper', entry: folder }
    assert.deepEqual(await run(t, { operation: 'tree', listing, requestBody }), {
      status: 409, data: { code: 'too-many' }, invalidations: [], requests: 0,
    })
  })

})
