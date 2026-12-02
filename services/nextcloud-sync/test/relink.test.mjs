import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { MongoClient, ObjectId } from 'mongodb'
import { blobHash } from '../app/BlobHash.mjs'
import { uncertainTransferPaths } from '@overleaf/nextcloud-sync/protocol'
import { synchronize } from '../app/Synchronize.mjs'
import { SyncStore } from '../app/SyncStore.mjs'
import { WebProjectStore } from './WebProjectStore.mjs'
import { initializeIndexes } from './InitializeIndexes.mjs'

const uri = process.env.NEXTCLOUD_TEST_MONGO_URL
const server = 'https://cloud.example.org/nextcloud'
const configFor = servers => ({ servers, grantedServers: {}, connectionServers: servers, interval: 60000 })
const owner = new ObjectId()
const colleague = new ObjectId()
const path = 'thesis/main.tex'
const entry = { path, local: 'old-local', remote: 'old-remote', etag: '"1"' }

function databaseTest(name, run) {
  test(name, { skip: !uri }, async () => {
    const client = await MongoClient.connect(uri)
    const db = client.db('nextcloud_relink_' + randomUUID().replaceAll('-', ''))
    const users = db.collection('users')
    const projects = db.collection('nextcloudProjects')
    const storeFor = (url) =>
      new WebProjectStore(users, projects, configFor([url]), client)
    const webStore = storeFor(server)
    const store = new SyncStore(users, projects, configFor([server]))
    try {
      await users.insertMany([{ _id: owner }, { _id: colleague }])
      await initializeIndexes(db)
      await run({ users, projects, store, webStore, storeFor })
    } finally {
      try {
        await db.dropDatabase()
      } finally {
        await client.close()
      }
    }
  })
}

databaseTest(
  'verified relink restores the same folder and opt-ins while invalidating old work',
  async ({ store, webStore, users, projects }) => {
    // Existing installations have no new fields in either collection.
    const original = {
      linkId: randomUUID(),
      credentialId: randomUUID(),
      server,
      uid: 'alice',
      encrypted: 'old token',
    }
    await users.updateOne({ _id: owner }, { $set: { nextcloud: original } })
    const old = await store.account(owner)
    await webStore.setEnabled(old, 'unselected', true)
    await webStore.setEnabled(old, 'unselected', false)
    await webStore.setEnabled(old, 'paper', true)
    const job = await store.claim()
    const lease = store.leaseFor(job)
    await lease.folder('Overleaf/Paper (2)', '81', 'Paper')
    await lease.checkpoint(path, entry, false)
    await lease.beginExport(path)
    await webStore.closed('paper', 'old-tab')

    assert.equal((await webStore.unlink(owner)).encrypted, 'old token')
    assert.equal(await store.account(owner), null)
    assert.equal((await users.findOne({ _id: owner })).nextcloud, undefined)
    assert.equal(await webStore.status(old, 'paper'), null)
    assert.equal(await webStore.hasDetachedEnabledProject(owner, 'paper'), true)
    assert.equal(
      await webStore.hasDetachedEnabledProject(owner, 'unselected'),
      false
    )
    assert.equal(
      await webStore.hasDetachedEnabledProject(owner, 'never-linked'),
      false
    )
    assert.equal(
      await webStore.hasDetachedEnabledProject(colleague, 'paper'),
      false
    )
    await webStore.opened('paper', true)
    await webStore.closed('paper', 'closed-while-unlinked')
    await webStore.changed('paper')
    assert.equal(await store.claim(), null)
    await assert.rejects(webStore.setEnabled(old, 'never-linked', true), {
      code: 'changed',
    })
    await assert.rejects(store.queue(old, 'paper', 'sync'), { code: 'changed' })
    await assert.rejects(lease.renew(), { code: 'stopped' })
    await assert.rejects(webStore.beginImport(job, path), { code: 'stopped' })
    await assert.rejects(lease.checkpoint(path, null, true), { code: 'lease' })

    await webStore.link(owner, server, 'alice', 'new token')
    const active = await store.account(owner)
    assert.equal(await webStore.hasDetachedEnabledProject(owner, 'paper'), false)
    assert.notEqual(active.linkId, old.linkId)
    assert.notEqual(active.credentialId, old.credentialId)
    assert.equal(
      await store.markAuthError(owner, old.linkId, old.credentialId),
      false
    )
    assert.equal(await store.claim(), null)
    assert.equal(await webStore.status(active, 'unselected'), null)
    assert.equal(await webStore.status(active, 'never-linked'), null)
    const paper = await webStore.status(active, 'paper')
    assert.equal(paper._id.toString(), job._id.toString())
    assert.equal(paper.folder, 'Overleaf/Paper (2)')
    assert.equal(paper.folderId, '81')
    assert.equal(paper.enabled, true)
    assert.equal(paper.state, 'review')
    assert.deepEqual(paper.paths, [path])
    assert.deepEqual(paper.uncertainExports, [path])
    assert.equal(paper.closeEvent, undefined)
    assert.equal(paper.finalSync, undefined)
    assert.equal(paper.lease, undefined)
    await webStore.opened('paper', true)
    assert.equal(await store.claim(), null)
    await store.queue(active, 'paper', 'resume')
    const resumed = await store.claim()
    assert.equal(resumed.pending, undefined)
    assert.deepEqual(Object.values(await store.leaseFor(resumed).entries()), [
      entry,
    ])
    assert.equal(await projects.countDocuments(), 1)
  }
)

databaseTest(
  'different Overleaf users, Nextcloud UIDs and server paths have independent mappings',
  async ({ store, webStore, storeFor, projects }) => {
    async function optIn(account) {
      await webStore.setEnabled(account, 'paper', true)
      const job = await store.claim()
      const lease = store.leaseFor(job)
      await lease.folder('Overleaf/Paper', '81', 'Paper')
      await lease.finish(
        {
          state: 'ok',
          cleanVersion: 1,
          cleanEtag: '"root"',
          cleanMode: 'edit',
        },
        true
      )
    }
    await webStore.link(owner, server, 'Alice', 'first')
    await optIn(await store.account(owner))
    await webStore.unlink(owner)
    await webStore.link(colleague, server, 'Alice', 'second')
    const colleagueAccount = await store.account(colleague)
    assert.equal(await webStore.status(colleagueAccount, 'paper'), null)
    await assert.rejects(webStore.link(owner, server, 'Alice', 'unavailable'), {
      code: 'already-linked',
    })
    await webStore.link(owner, server, 'alice', 'other uid')
    assert.equal(await webStore.status(await store.account(owner), 'paper'), null)
    await webStore.unlink(owner)
    const otherServer = storeFor('https://cloud.example.org/other')
    await otherServer.link(
      owner,
      'https://cloud.example.org/other',
      'Alice',
      'other server'
    )
    assert.equal(
      await otherServer.status(await otherServer.account(owner), 'paper'),
      null
    )
    await otherServer.unlink(owner)
    await webStore.unlink(colleague)
    await webStore.link(owner, server, 'Alice', 'third')
    const same = await store.account(owner)
    const prior = await webStore.status(same, 'paper')
    assert.equal(prior.folderId, '81')
    assert.equal(prior.cleanVersion, undefined)
    assert.equal(await store.claim(), null)
    await webStore.opened('paper')
    assert.equal((await store.claim())._id.toString(), prior._id.toString())
    await webStore.unlink(owner)

    // Deletion also purges the user's mappings when they are already unlinked.
    await webStore.unlink(owner, { forgetProjects: true })
    assert.equal(await projects.countDocuments({ userId: String(owner) }), 0)
    await webStore.link(owner, server, 'Alice', 'fourth')
    assert.equal(await webStore.status(await store.account(owner), 'paper'), null)
  }
)

databaseTest(
  'user deletion retains folder ownership until an active worker stops',
  async ({ store, webStore, projects }) => {
    await webStore.link(owner, server, 'alice', 'old')
    const account = await store.account(owner)
    await webStore.setEnabled(account, 'paper', true)
    const job = await store.claim()
    const lease = store.leaseFor(job)
    await lease.folder('Overleaf/Paper', '81', 'Paper')
    await lease.beginExport(path)
    await webStore.setEnabled(account, 'idle', true)

    await webStore.unlink(owner, { forgetProjects: true })
    assert.equal(await store.account(owner), null)
    assert.equal(await webStore.status(account, 'idle'), null)
    const stopping = await projects.findOne({ _id: job._id })
    assert.equal(stopping.enabled, false)
    assert.equal(stopping.stopRequested, true)
    assert.equal(stopping.lease, job.lease)
    assert.equal(stopping.folderId, '81')
    assert.equal(stopping.pending, path)
    assert.ok(stopping.unlinkAfter > new Date())
    assert.equal(await store.claim(), null)
    await assert.rejects(lease.renew(), { code: 'stopped' })

    // Another mapping cannot claim the folder while the old request may finish.
    const other = { _id: new ObjectId(), server, folderId: '81', linkId: 'other-link', projectId: 'other' }
    assert.equal(await store.isLinkedFolder(other, '81'), true)
    await assert.rejects(projects.insertOne({ ...other }), { code: 11000 })
    await lease.park(false)
    await store.releaseUnlinked(job)
    assert.equal(await projects.countDocuments({ userId: String(owner) }), 0)
    await projects.insertOne({ ...other })
  }
)

databaseTest(
  'a failed detach or restore rolls back both collections and can be retried',
  async ({ store, webStore, users, projects }) => {
    await webStore.link(owner, server, 'alice', 'old')
    const old = await store.account(owner)
    await webStore.setEnabled(old, 'paper', true)
    const updateMany = projects.updateMany.bind(projects)
    function failAfterUpdate() {
      projects.updateMany = async (...args) => {
        await updateMany(...args)
        throw new Error('injected failure')
      }
    }
    failAfterUpdate()
    await assert.rejects(webStore.unlink(owner), /injected failure/)
    assert.equal((await store.account(owner, true)).encrypted, 'old')
    assert.equal((await webStore.status(old, 'paper')).enabled, true)
    projects.updateMany = updateMany
    await webStore.unlink(owner)
    failAfterUpdate()
    await assert.rejects(
      webStore.link(owner, server, 'alice', 'new'),
      /injected failure/
    )
    assert.equal(await store.account(owner), null)
    assert.equal((await users.findOne({ _id: owner })).nextcloud, undefined)
    projects.updateMany = updateMany
    await webStore.link(owner, server, 'alice', 'new')
    assert.equal(
      (await webStore.status(await store.account(owner), 'paper')).enabled,
      true
    )
  }
)

databaseTest(
  'concurrent unlink and first opt-in cannot leave an active orphan',
  async ({ store, webStore, projects }) => {
    await webStore.link(owner, server, 'alice', 'current')
    const old = await store.account(owner)
    const [toggle] = await Promise.all([
      webStore.setEnabled(old, 'paper', true).then(
        () => true,
        (err) => {
          assert.equal(err.code, 'changed')
          return false
        }
      ),
      webStore.unlink(owner),
    ])
    assert.equal(await projects.countDocuments({ linkId: old.linkId }), 0)
    assert.equal(await store.claim(), null)
    await webStore.link(owner, server, 'alice', 'fresh')
    const active = await store.account(owner)
    assert.equal(
      (await webStore.status(active, 'paper'))?.enabled === true,
      toggle
    )
  }
)

databaseTest(
  'relink follows the original DAV folder ID and imports edits made while disconnected',
  async ({ store, webStore }) => {
    const original = 'Overleaf/Paper'
    const renamed = 'Overleaf/Thesis'
    const root = { directory: true, id: '81', etag: '"changed-root"' }
    const replacement = { directory: true, id: '90', etag: '"unrelated"' }
    const bytes = Buffer.from('edited while disconnected')
    const remote = { id: '82', etag: '"changed-file"', size: bytes.length }
    const before = blobHash('original')
    let local = before
    await webStore.link(owner, server, 'alice', 'first')
    await webStore.setEnabled(await store.account(owner), 'paper', true)
    const prior = store.leaseFor(await store.claim())
    await prior.folder(original, root.id, 'Paper')
    await prior.checkpoint(
      'main.tex',
      { path: 'main.tex', local: before, remote: before, etag: '"old"' },
      false
    )
    await prior.finish({ state: 'ok' }, true)
    await webStore.unlink(owner)
    await webStore.link(owner, server, 'alice', 'second')
    await webStore.opened('paper', true)
    const job = await store.claim()
    const lease = store.leaseFor(job)
    const dav = {
      async stat(name) {
        if (name === original) return replacement
        if (name === renamed) return root
        assert.equal(name, renamed + '/main.tex')
        return remote
      },
      async listing(name) {
        if (name === 'Overleaf')
          return new Map([
            ['Paper', replacement],
            ['Thesis', root],
          ])
        assert.equal(name, renamed)
        return new Map([
          ['', root],
          ['main.tex', remote],
        ])
      },
      async download(name) {
        assert.equal(name, renamed + '/main.tex')
        return bytes
      },
      mkdir: () => assert.fail('a mapped project must reuse its folder'),
    }
    const project = {
      name: 'Thesis',
      version: async () => 1,
      snapshot: async () => ({
        dirs: new Set(),
        files: new Map([['main.tex', { hash: local, id: 'doc' }]]),
      }),
      validPath: () => true,
      ignore: () => false,
      async apply(path, expected, content, guard) {
        await guard()
        await webStore.beginImport(job, path)
        assert.equal(expected, local)
        local = blobHash(content)
        return local
      },
    }
    const result = await synchronize({
      dav,
      job,
      project,
      mode: 'edit',
      store: lease,
      guard: lease.renew,
      maxEntries: 10,
    })
    assert.equal(result.state, 'ok')
    assert.equal(local, blobHash(bytes))
    const current = await webStore.status(await store.account(owner), 'paper')
    assert.equal(current.folderId, root.id)
    assert.equal(current.folder, renamed)
    assert.equal(current.pending, undefined)
  }
)

databaseTest(
  'interrupted imports retain uncertainty across unlink, relink and Resume',
  async ({ store, webStore, projects }) => {
    await webStore.link(owner, server, 'alice', 'first')
    const account = await store.account(owner)
    await webStore.setEnabled(account, 'paper', true)
    const job = await store.claim()
    const lease = store.leaseFor(job)
    await lease.folder('Overleaf/Paper', '81', 'Paper')
    await lease.checkpoint(path, entry, false)
    await webStore.beginImport(job, path)
    await webStore.unlink(owner)
    await webStore.link(owner, server, 'alice', 'second')
    const active = await store.account(owner)
    const paper = await webStore.status(active, 'paper')
    assert.equal(paper.state, 'review')
    assert.equal(paper.pending, path)
    assert.deepEqual(paper.uncertainExports, [path])
    await assert.rejects(lease.checkpoint(path, null, true), { code: 'lease' })
    await store.queue(active, 'paper', 'resume')
    const resumed = await store.claim()
    assert.equal(resumed.pending, undefined)
    assert.deepEqual(resumed.uncertainExports, [path])
    const current = store.leaseFor(resumed)
    await current.beginExport(path)
    await current.rejectExport(path, true)
    assert.deepEqual((await webStore.status(active, 'paper')).uncertainExports, [
      path,
    ])
    await webStore.beginImport(resumed, path)
    await current.checkpoint(path, entry, true)
    assert.deepEqual((await webStore.status(active, 'paper')).uncertainExports, [])
    assert.equal((await webStore.status(active, 'paper')).pending, undefined)

    // A pending import written by the previous version has no uncertainty array.
    await projects.updateOne(
      { _id: resumed._id },
      { $set: { pending: path }, $unset: { uncertainExports: '' } }
    )
    await current.finish({ state: 'review', paths: [path] })
    await store.queue(active, 'paper', 'resume')
    const recovered = await store.claim()
    assert.equal(recovered.pending, undefined)
    assert.deepEqual(recovered.uncertainExports, [path])
    await store.leaseFor(recovered).finish({ state: 'folder-missing' })
    await store.queue(active, 'paper', 'new-folder')
    assert.equal(
      (await webStore.status(active, 'paper')).uncertainExports,
      undefined
    )
  }
)

databaseTest(
  'Resume preserves all outstanding paths, including earlier-format records',
  async ({ store, webStore, projects }) => {
    await webStore.link(owner, server, 'alice', 'fixture')
    const active = await store.account(owner)
    await webStore.setEnabled(active, 'paper', true)
    const job = await store.claim()
    const lease = store.leaseFor(job)
    const other = '$later.tex'
    await projects.updateOne(
      { _id: job._id },
      {
        $set: {
          pending: other,
          uncertainImports: [path],
          uncertainExports: ['before.tex', path],
        },
      }
    )
    await lease.finish({ state: 'review', paths: [other] })
    await store.queue(active, 'paper', 'resume')
    const resumed = await store.claim()
    assert.deepEqual(
      new Set(resumed.uncertainExports),
      new Set([path, other, 'before.tex'])
    )
    assert.equal(resumed.pending, undefined)
    assert.equal(resumed.uncertainImports, undefined)
    const next = store.leaseFor(resumed)
    await webStore.beginImport(resumed, path)
    await assert.rejects(next.checkpoint(other, null, true), { code: 'lease' })
    await assert.rejects(next.checkpoint(other, null, false), { code: 'lease' })
    assert.equal((await webStore.status(active, 'paper')).pending, path)
    await next.checkpoint(path, entry, true)
    assert.deepEqual(
      new Set((await webStore.status(active, 'paper')).uncertainExports),
      new Set([other, 'before.tex'])
    )
  }
)

databaseTest(
  'an older worker can acknowledge an import begun by the upgraded web service',
  async ({ store, webStore, projects }) => {
    await webStore.link(owner, server, 'alice', 'fixture')
    const account = await store.account(owner)
    await webStore.setEnabled(account, 'paper', true)
    const job = await store.claim()
    await webStore.beginImport(job, path)
    // This is the checkpoint update used by the preceding release.
    const key = 'entries.' + createHash('sha256').update(path).digest('hex')
    await projects.updateOne(
      { _id: job._id, lease: job.lease },
      {
        $set: { [key]: entry },
        $pull: { uncertainExports: path },
        $unset: { pending: '' },
      }
    )
    const current = await webStore.status(account, 'paper')
    assert.equal(current.pending, undefined)
    assert.equal(uncertainTransferPaths(current).size, 0)
    assert.deepEqual(Object.values(await store.leaseFor(job).entries()), [
      entry,
    ])
  }
)

databaseTest(
  'accounts on different servers sync independently and removed servers remain suspended',
  async ({ store, webStore, users, projects }) => {
    const other = 'https://other.example.org/nextcloud'
    const servers = [server, other]
    const multiWeb = new WebProjectStore(
      users, projects, configFor(servers), webStore.client
    )
    const multiWorker = new SyncStore(users, projects, configFor(servers))
    await assert.rejects(
      multiWeb.link(owner, 'https://unlisted.example.org', 'alice', 'token'),
      { code: 'server-unavailable' }
    )
    await multiWeb.link(owner, server, 'alice', 'first')
    await multiWeb.link(colleague, other, 'alice', 'second')
    const first = await multiWeb.account(owner)
    const second = await multiWeb.account(colleague)
    await multiWeb.setEnabled(first, 'paper', true)
    await multiWeb.setEnabled(second, 'paper', true)
    const claimed = []
    for (let i = 0; i < 2; i++) {
      const job = await multiWorker.claim()
      assert.ok(job)
      claimed.push(job.server)
      await multiWorker.leaseFor(job).folder(
        'Overleaf/Paper', job.server === other ? '22' : '11', 'Paper'
      )
      await multiWorker.leaseFor(job).finish({ state: 'ok' }, true)
    }
    assert.deepEqual(new Set(claimed), new Set(servers))
    await multiWeb.opened('paper', true)
    const preserved = await multiWeb.status(second, 'paper')
    // The original stores only allow the first server, simulating removal.
    await webStore.opened('paper', true)
    await webStore.changed('paper')
    await webStore.closed('paper', 'last-editor')
    await assert.rejects(store.queue(second, 'paper', 'sync'), { code: 'changed' })
    await assert.rejects(webStore.setEnabled(second, 'paper', true), {
      code: 'server-unavailable',
    })
    const firstJob = await store.claim()
    assert.equal(firstJob.server, server)
    assert.equal(await store.claim(), null)
    assert.deepEqual(await webStore.status(second, 'paper'), preserved)
    // Restoring the server permits its original mapping to be claimed again.
    const restored = await multiWorker.claim()
    assert.equal(restored.server, other)
    assert.equal(restored.folderId, '22')
    await multiWorker.leaseFor(restored).finish({ state: 'ok' }, true)
    await multiWeb.unlink(colleague)
    await multiWeb.link(colleague, other, 'alice', 'third')
    const reconnected = await multiWeb.account(colleague)
    assert.notEqual(reconnected.linkId, second.linkId)
    assert.equal((await multiWeb.status(reconnected, 'paper')).folderId, '22')
  }
)

databaseTest('ambiguous folder MOVE is parked until explicit review resume', async ({ store, webStore, projects }) => {
  await webStore.link(owner, server, 'alice', 'fixture')
  const account = await store.account(owner)
  await webStore.setEnabled(account, 'paper', true)
  const job = await store.claim()
  const lease = store.leaseFor(job)
  const operation = {
    kind: 'move-target', from: 'Overleaf/Paper', to: 'Overleaf/Paper (old)',
    id: '81', etag: '"old"',
  }
  await lease.folderOperations.begin(operation)
  await lease.finish({ state: 'review', paths: [operation.from] })
  const parked = await projects.findOne({ _id: job._id })
  assert.deepEqual(parked.folderOperation, operation)
  assert.equal(parked.due, undefined)
  await webStore.opened('paper', true)
  assert.equal(await store.claim(), null)
  await assert.rejects(store.queue(account, 'paper', 'sync'), { code: 'changed' })
  await store.queue(account, 'paper', 'resume')
  const resumed = await store.claim()
  assert.equal(resumed.folderOperation, undefined)
  assert.equal(resumed.folderResolution, undefined)
})


databaseTest('relink queues an obsolete rename conflict without restoring its confirmation', async ({ store, webStore, projects }) => {
  await webStore.link(owner, server, 'alice', 'fixture')
  const old = await store.account(owner)
  await webStore.setEnabled(old, 'paper', true)
  const job = await store.claim()
  const lease = store.leaseFor(job)
  await lease.folder('Overleaf/Old', '81', 'Old')
  await lease.finish({ state: 'folder-rename-conflict', folderConflictId: 'a'.repeat(64) })
  await webStore.unlink(owner)
  await webStore.link(owner, server, 'alice', 'new')
  const active = await store.account(owner)
  const paper = await webStore.status(active, 'paper')
  assert.equal(paper.state, 'queued')
  assert.equal(paper.enabled, true)
  assert.equal(paper.folderId, '81')
  assert.equal(paper.folderConflictId, undefined)
  assert.equal(paper.folderResolution, undefined)
  assert.equal((await store.claim())._id.toString(), job._id.toString())
})


databaseTest('credential replacement returns only the old committed credentials', async ({ store, webStore }) => {
  assert.equal(await webStore.link(owner, server, 'alice', 'old'), undefined)
  const old = await store.account(owner)
  await store.markAuthError(owner, old.linkId, old.credentialId)
  const previous = await webStore.link(owner, server, 'alice', 'new', old.linkId)
  assert.equal(previous, 'old')
  const active = await store.account(owner, true)
  assert.equal(active.encrypted, 'new')
  assert.notEqual(active.credentialId, old.credentialId)
  await assert.rejects(webStore.link(owner, server, 'alice', 'rejected', old.linkId), { code: 'different-account' })
  assert.equal((await store.account(owner, true)).encrypted, 'new')
})
