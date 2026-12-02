// Run against a disposable, open project after an initial successful two-way sync.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import Settings from '@overleaf/settings'
import { isAllowedAccount } from '@overleaf/nextcloud-sync/protocol'
import { fetchJson } from '@overleaf/fetch-utils'
import { blobHash } from '../app/BlobHash.mjs'
import { NextcloudClient } from '../app/providers/nextcloud/NextcloudClient.mjs'
import { decryptCredentials } from '../app/providers/nextcloud/Credentials.mjs'
import { readFileVersion } from '../app/overleaf/History.mjs'
import { countConnectedClients } from '../app/overleaf/Presence.mjs'

async function run(userId, projectId) {
  assert.ok(
    Settings.nextcloudSync && userId && projectId,
    'Enable Nextcloud and pass userId and projectId'
  )
  const { store } = await import('../app/Store.mjs')
  assert.ok(
    (await countConnectedClients(projectId)) > 0,
    'Keep an editor open during the test'
  )
  const account = await store.account(userId, true)
  assert.ok(isAllowedAccount(Settings.nextcloudSync, account))
  const mapping = await store.projects.findOne(
    { linkId: account.linkId, projectId },
    { projection: { entries: 0 } }
  )
  assert.ok(
    mapping?.enabled && mapping.folder && mapping.cleanMode === 'edit',
    'Wait for a successful two-way sync'
  )
  const dav = new NextcloudClient(
    account.server,
    account.uid,
    await decryptCredentials(account.encrypted),
    40 * 1024 * 1024
  )
  const name = 'worker-test-' + randomUUID() + '.bin'
  const path = mapping.folder + '/' + name
  const checkpoint =
    'entries.' + createHash('sha256').update(name).digest('hex')

  async function waitForImport(bytes) {
    const hash = blobHash(bytes)
    const deadline = Date.now() + 2 * Settings.nextcloudSync.interval + 60_000
    while (Date.now() < deadline) {
      const match = await store.projects.findOne(
        {
          _id: mapping._id,
          [checkpoint + '.local']: hash,
          [checkpoint + '.remote']: hash,
        },
        { projection: { _id: 1 } }
      )
      if (match) {
        const { version } = await fetchJson(
          `${Settings.apis.project_history.url}/project/${projectId}/version`
        )
        assert.ok(
          bytes.equals(
            await readFileVersion(projectId, name, version, hash, bytes.length)
          ),
          'Wrong Overleaf file contents'
        )
        return
      }
      await delay(500)
    }
    throw new Error('Timed out waiting for the worker to import ' + name)
  }

  const small = Buffer.from([0, 1, 255])
  let etag = await dav.upload(path, null, small)
  try {
    await waitForImport(small)
    const replacement = randomBytes(40 * 1024 * 1024)
    etag = await dav.upload(path, etag, replacement)
    await waitForImport(replacement)
    console.log(
      'The scheduled worker imported the 40 MiB replacement byte-for-byte.'
    )
  } finally {
    await dav.remove(path, etag)
  }
}

try {
  await run(...process.argv.slice(2))
  process.exit(0)
} catch (err) {
  console.error(err.message)
  process.exit(1)
}
