import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MongoClient, ObjectId } from 'mongodb'
import { SyncStore } from '../app/SyncStore.mjs'
import { WebProjectStore } from './WebProjectStore.mjs'
import { initializeIndexes } from './InitializeIndexes.mjs'

const uri = process.env.NEXTCLOUD_TEST_MONGO_URL
const server = 'https://cloud.example.org'
const config = { servers: [server], grantedServers: {}, connectionServers: [server], interval: 60000 }
test(
  'account storage, project opt-in, activity and explicit unlink',
  { skip: !uri },
  async () => {
    const client = await MongoClient.connect(uri)
    const db = client.db(
      'nextcloud_sync_test_' + randomUUID().replaceAll('-', '')
    )
    try {
      const users = db.collection('users')
      const projects = db.collection('nextcloudProjects')
      const store = new SyncStore(
        users,
        projects,
        config
      )
      const webStore = new WebProjectStore(
        users,
        projects,
        config,
        client
      )
      const owner = new ObjectId()
      const editor = new ObjectId()
      await users.insertMany([
        { _id: owner, email: 'owner@example.test' },
        { _id: editor },
      ])
      await initializeIndexes(db)
      // An existing installation can already have all of these indexes.
      await initializeIndexes(db)
      await webStore.link(owner, server, 'alice', 'encrypted fixture')
      const account = await webStore.account(owner)
      assert.deepEqual(await store.account(owner), account)
      assert.equal(account.encrypted, undefined)
      assert.equal(
        (await users.findOne({ _id: owner })).nextcloud.encrypted,
        'encrypted fixture'
      )
      await assert.rejects(webStore.link(editor, server, 'alice', 'other'), {
        code: 'already-linked',
      })
      await webStore.link(editor, server, 'bob', 'another fixture')
      const other = await store.account(editor)
      // A record from the earlier automatic-discovery implementation has no opt-in.
      await projects.insertOne({
        linkId: 'old-link',
        projectId: 'paper',
        server,
        due: new Date(0),
      })
      await webStore.opened('paper')
      await webStore.changed('paper')
      await assert.rejects(store.queue(account, 'paper', 'sync'), {
        code: 'changed',
      })
      assert.equal(await store.claim(), null)
      assert.equal(await webStore.status(account, 'paper'), null)
      await Promise.all([
        webStore.setEnabled(account, 'paper', true),
        webStore.setEnabled(account, 'paper', true),
      ])
      const [job] = (await Promise.all([store.claim(), store.claim()])).filter(
        Boolean
      )
      assert.ok(job)
      const lease = store.leaseFor(job)
      await lease.folder('Overleaf/Paper', '81', 'Paper')
      await lease.checkpoint(
        'main.tex',
        { path: 'main.tex', local: 'a', remote: 'a' },
        false
      )
      await lease.finish({
        state: 'ok',
        cleanVersion: 3,
        cleanEtag: '"x"',
        cleanMode: 'edit',
      })
      assert.equal((await webStore.status(account, 'paper')).lastResultState, 'ok')
      // The worker schedules its own next pass independently of browser timers.
      const nextCheck = (await webStore.status(account, 'paper')).due
      assert.ok(nextCheck > new Date())
      await webStore.opened('paper')
      assert.deepEqual((await webStore.status(account, 'paper')).due, nextCheck)
      assert.equal(await store.claim(), null)
      await projects.updateOne({ _id: job._id }, { $set: { due: new Date(0) } })
      const scheduled = await store.claim()
      assert.ok(scheduled)
      assert.deepEqual(scheduled.scheduledAt, new Date(0))
      const claimed = await projects.findOne({ _id: scheduled._id })
      assert.equal(claimed.lease, scheduled.lease)
      assert.equal(claimed.lastResultState, 'ok')
      assert.deepEqual(claimed.due, scheduled.due)
      assert.equal(claimed.scheduledAt, undefined)
      await store.leaseFor(scheduled).park(true)
      assert.equal((await webStore.status(account, 'paper')).lastResultState, 'ok')
      assert.equal((await webStore.status(account, 'paper')).due, undefined)
      await webStore.changed('paper')
      assert.equal(await store.claim(), null)
      await Promise.all([webStore.opened('paper'), webStore.opened('paper')])
      const active = await store.claim()
      assert.equal(active.entries, undefined)
      assert.equal(await store.claim(), null)
      const current = store.leaseFor(active)
      assert.equal(Object.values(await current.entries())[0].path, 'main.tex')
      await webStore.beginImport(active, 'main.tex')
      const importing = await webStore.status(account, 'paper')
      assert.deepEqual(importing.uncertainExports, ['main.tex'])
      assert.equal(importing.cleanVersion, undefined)
      assert.equal(importing.cleanEtag, undefined)
      assert.equal(importing.cleanMode, undefined)
      await webStore.setEnabled(account, 'paper', false)
      const stopping = await webStore.status(account, 'paper')
      assert.equal(stopping.enabled, false)
      assert.equal(stopping.folderId, '81')
      assert.ok(stopping.unlinkAfter > new Date())
      await webStore.opened('paper')
      assert.equal(await store.claim(), null)
      await assert.rejects(current.renew(), { code: 'stopped' })
      await assert.rejects(webStore.setEnabled(account, 'paper', true), {
        code: 'changed',
      })
      await current.park(false)
      await store.releaseUnlinked(active, true)
      await webStore.setEnabled(account, 'paper', false)
      const interrupted = await webStore.status(account, 'paper')
      assert.equal(interrupted.pending, 'main.tex')
      assert.equal(interrupted.folderId, '81')
      assert.deepEqual(interrupted.unlinkAfter, stopping.unlinkAfter)
      await store.releaseUnlinked(active)
      assert.equal(await webStore.status(account, 'paper'), null)
      await webStore.setEnabled(account, 'paper', true)
      const fresh = await store.claim()
      assert.notEqual(String(fresh._id), String(active._id))
      assert.equal(fresh.folderId, undefined)
      assert.equal(fresh.pending, undefined)
      assert.deepEqual(await store.leaseFor(fresh).entries(), {})
      await store.leaseFor(fresh).finish({ state: 'ok' })
      await webStore.setEnabled(other, 'paper', true)
      await webStore.setEnabled(account, 'paper', false)
      assert.equal(await webStore.status(account, 'paper'), null)
      const independent = await store.claim()
      assert.equal(independent.linkId, other.linkId)
      await webStore.setEnabled(other, 'paper', false)
      await store.leaseFor(independent).park(false)
      await store.releaseUnlinked(independent)
      assert.equal(await webStore.status(other, 'paper'), null)
      await webStore.setEnabled(account, 'paper', true)
      const parked = await store.claim()
      await store.leaseFor(parked).park(true)
      await webStore.changed('paper')
      assert.equal(await store.claim(), null)
      assert.equal((await webStore.status(account, 'paper')).folderId, undefined)
      // A new editor signal that arrives while the empty-room check is in flight must survive parking.
      await webStore.opened('paper', true)
      const closing = await store.claim()
      await webStore.opened('paper', true)
      await store.leaseFor(closing).park(true)
      const reopened = await store.claim()
      assert.equal(reopened.linkId, account.linkId)
      await store.leaseFor(reopened).renew()
      await projects.updateOne(
        { _id: reopened._id },
        { $set: { due: new Date(0) } }
      )
      const recovered = await store.claim()
      assert.notEqual(reopened.lease, recovered.lease)
      await assert.rejects(
        store.leaseFor(reopened).checkpoint('old.tex', null, false),
        { code: 'lease' }
      )
      const writable = 'a'.repeat(64)
      const linked = 'b'.repeat(64)
      await store.leaseFor(recovered).finish({
        state: 'conflict',
        paths: ['a', 'b', 'path-only'],
        oversizedPaths: ['large.tex'],
        conflicts: [
          { path: 'a', id: writable, canImport: true },
          { path: 'b', id: linked, canImport: false },
        ],
      })
      assert.deepEqual(
        (await webStore.status(account, 'paper')).oversizedPaths,
        ['large.tex']
      )
      await store.queue(account, 'paper', 'sync')
      const checking = await store.claim()
      await store.leaseFor(checking).finish({
        state: 'changed',
        paths: ['unrelated.tex'],
      })
      const failed = await webStore.status(account, 'paper')
      assert.deepEqual(failed.paths, ['unrelated.tex'])
      assert.deepEqual(failed.conflictPaths, ['a', 'b', 'path-only'])
      assert.deepEqual(failed.conflicts.map((file) => file.path), ['a', 'b'])
      assert.deepEqual(failed.oversizedPaths, ['large.tex'])
      await store.queue(account, 'paper', 'sync')
      const rechecking = await store.claim()
      assert.deepEqual(rechecking.conflictPaths, ['a', 'b', 'path-only'])
      await store.leaseFor(rechecking).finish({
        state: 'conflict',
        paths: failed.conflictPaths,
        conflicts: failed.conflicts,
        oversizedPaths: failed.oversizedPaths,
      })
      const choice = { id: writable, source: 'nextcloud' }
      for (const invalid of [
        [{ id: 'unknown', source: 'overleaf' }],
        [choice, choice],
        [{ id: linked, source: 'nextcloud' }],
      ]) {
        await assert.rejects(webStore.resolve(account, 'paper', invalid), {
          code: 'changed',
        })
      }
      await assert.rejects(webStore.resolve(other, 'paper', [choice]), {
        code: 'changed',
      })
      await webStore.resolve(account, 'paper', [choice])
      await assert.rejects(webStore.resolve(account, 'paper', [choice]), {
        code: 'changed',
      })
      const resolving = await store.claim()
      assert.deepEqual(resolving.resolutions, [choice])
      await store.leaseFor(resolving).finish({
        state: 'too-large',
        paths: ['large.tex'],
        conflicts: [],
      })
      const partial = await webStore.status(account, 'paper')
      assert.equal(partial.resolutions, undefined)
      assert.equal(partial.conflicts, undefined)
      assert.equal(partial.conflictPaths, undefined)
      assert.equal(partial.oversizedPaths, undefined)
      assert.deepEqual(partial.paths, ['large.tex'])
      await store.queue(account, 'paper', 'sync')
      const retry = await store.claim()
      assert.equal(retry.warningState, 'too-large')
      await store.leaseFor(retry).finish({ state: 'ok' })
      assert.equal(
        (await webStore.status(account, 'paper')).warningState,
        undefined
      )
      await store.queue(account, 'paper', 'sync')
      const lockedJob = await store.claim()
      await store.leaseFor(lockedJob).finish({
        state: 'locked',
        lockedPaths: ['locked.tex'],
        conflicts: [],
      })
      const locked = await webStore.status(account, 'paper')
      assert.equal(locked.state, 'locked')
      assert.deepEqual(locked.lockedPaths, ['locked.tex'])
      assert.equal(locked.warningState, 'locked')
      assert.ok(locked.due instanceof Date)
      await store.queue(account, 'paper', 'sync')
      const unlocked = await store.claim()
      await store.leaseFor(unlocked).finish({ state: 'ok' })
      assert.equal((await webStore.status(account, 'paper')).lockedPaths, undefined)
      await store.markAuthError(owner, account.linkId, account.credentialId)
      await webStore.link(owner, server, 'alice', 'rotated fixture', account.linkId)
      assert.equal(
        await store.markAuthError(owner, account.linkId, account.credentialId),
        false
      )
      assert.equal(
        (await store.account(owner, true)).encrypted,
        'rotated fixture'
      )
      await webStore.unlink(owner)
      assert.equal(
        (await users.findOne({ _id: owner })).email,
        'owner@example.test'
      )
      assert.equal(await store.account(owner), null)
      assert.equal(await webStore.status(account, 'paper'), null)
      assert.equal(await webStore.status(other, 'paper'), null)
    } finally {
      try {
        await db.dropDatabase()
      } finally {
        await client.close()
      }
    }
  }
)

test(
  'the last disconnect queues one final pass and preserves later session events',
  { skip: !uri },
  async () => {
    const client = await MongoClient.connect(uri)
    const db = client.db(
      'nextcloud_close_test_' + randomUUID().replaceAll('-', '')
    )
    try {
      const store = new SyncStore(
        db.collection('users'),
        db.collection('nextcloudProjects'),
        config
      )
      const webStore = new WebProjectStore(
        db.collection('users'),
        db.collection('nextcloudProjects'),
        config,
        client
      )
      const owner = new ObjectId()
      await db.collection('users').insertOne({ _id: owner })
      await initializeIndexes(db)
      await webStore.link(owner, server, 'alice', 'fixture')
      const account = await store.account(owner)
      const project = 'paper'
      const close = (id) => webStore.closed(project, id)
      const join = () => webStore.opened(project, true)
      const status = () => webStore.status(account, project)
      const ok = { state: 'ok' }

      await close('never-enabled')
      assert.equal(await status(), null)
      await webStore.setEnabled(account, project, true)
      const ordinary = await store.claim()
      await close('first')
      await store.leaseFor(ordinary).park(true)
      const final = await store.claim()
      assert.equal(final.closeEvent, 'first')
      assert.equal(final.finalSync, true)
      await close('first')
      await store.leaseFor(final).finish(ok, true)
      await close('first')
      assert.equal(await store.claim(), null)
      assert.equal((await status()).due, undefined)
      assert.equal((await status()).finalSync, undefined)

      // A normal pass completing just after a disconnect cannot consume the final pass.
      await join()
      const normal = await store.claim()
      await close('second')
      await store.leaseFor(normal).finish(ok)
      const second = await store.claim()
      assert.equal(second.finalSync, true)
      await join()
      await store.leaseFor(second).finish(ok, true)
      const reopen = await store.claim()
      assert.equal(reopen.finalSync, undefined)
      await store.leaseFor(reopen).finish(ok)
      assert.ok((await status()).due > new Date())

      await close('third')
      const third = await store.claim()
      await join()
      await close('fourth')
      await store.leaseFor(third).finish(ok, true)
      const fourth = await store.claim()
      assert.equal(fourth.closeEvent, 'fourth')
      assert.equal(fourth.finalSync, true)
      // A worker restart leaves the final pass available for another worker.
      await store.leaseFor(fourth).park(false)
      const retried = await store.claim()
      assert.equal(retried.finalSync, true)
      await close('fifth')
      await store.leaseFor(retried).finish({ state: 'review' }, true)
      await close('review')
      assert.equal((await status()).finalSync, undefined)
      assert.equal(await store.claim(), null)

      await store.queue(account, project, 'resume')
      await store.leaseFor(await store.claim()).finish(ok)
      await close('sixth')
      await webStore.setEnabled(account, project, false)
      await close('disabled')
      assert.equal(await status(), null)
      assert.equal(await store.claim(), null)
      await webStore.setEnabled(account, project, true)
      assert.equal((await store.claim()).finalSync, undefined)
    } finally {
      try {
        await db.dropDatabase()
      } finally {
        await client.close()
      }
    }
  }
)

test(
  'export intent, review, and file checkpoint are durable under a lease',
  { skip: !uri },
  async () => {
    const client = await MongoClient.connect(uri)
    const db = client.db(
      'nextcloud_export_test_' + randomUUID().replaceAll('-', '')
    )
    try {
      const projects = db.collection('nextcloudProjects')
      const store = new SyncStore(
        db.collection('users'),
        projects,
        config
      )
      const webStore = new WebProjectStore(
        db.collection('users'),
        projects,
        config,
        client
      )
      const owner = new ObjectId()
      await db.collection('users').insertOne({ _id: owner })
      await initializeIndexes(db)
      await webStore.link(owner, server, 'alice', 'fixture')
      const account = await store.account(owner)
      const projectId = new ObjectId().toString()
      const path = 'main.tex'
      await webStore.setEnabled(account, projectId, true)
      const job = await store.claim()
      const lease = store.leaseFor(job)
      await lease.checkpoint(path, { path, local: 'a', remote: 'a' }, false)
      await projects.updateOne(
        { _id: job._id },
        {
          $set: { cleanVersion: 1, cleanEtag: 'old', cleanMode: 'edit' },
        }
      )
      await lease.beginExport(path)
      let current = await webStore.status(account, projectId)
      assert.equal(current.pending, path)
      assert.deepEqual(current.uncertainExports, [path])
      assert.equal(current.cleanVersion, undefined)
      assert.equal(current.cleanEtag, undefined)
      assert.equal(current.cleanMode, undefined)
      await assert.rejects(lease.beginExport('other.tex'), { code: 'stopped' })
      await assert.rejects(webStore.beginImport(job, 'other.tex'), {
        code: 'stopped',
      })
      await projects.updateOne({ _id: job._id }, { $set: { due: new Date(0) } })
      const recovered = await store.claim()
      assert.equal(recovered.pending, path)
      assert.deepEqual(recovered.uncertainExports, [path])
      await assert.rejects(lease.checkpoint(path, null, true), {
        code: 'lease',
      })
      await assert.rejects(lease.beginExport(path), { code: 'stopped' })
      const recoveryLease = store.leaseFor(recovered)
      assert.equal(Object.values(await recoveryLease.entries())[0].local, 'a')
      await recoveryLease.finish({ state: 'review', paths: [path] })
      await store.queue(account, projectId, 'resume')
      const resumed = await store.claim()
      assert.equal(resumed.pending, undefined)
      assert.deepEqual(resumed.uncertainExports, [path])
      const active = store.leaseFor(resumed)
      await active.beginExport(path)
      await assert.rejects(active.rejectExport('other.tex', false), {
        code: 'lease',
      })
      await active.rejectExport(path, true)
      current = await webStore.status(account, projectId)
      assert.equal(current.pending, undefined)
      assert.deepEqual(current.uncertainExports, [path])
      await active.beginExport(path)
      await active.checkpoint(path, { path, local: 'b', remote: 'b' }, true)
      current = await webStore.status(account, projectId)
      assert.equal(current.pending, undefined)
      assert.deepEqual(current.uncertainExports, [])
      assert.equal(Object.values(await active.entries())[0].local, 'b')
      await active.beginExport(path)
      await active.checkpoint(path, null, true)
      assert.deepEqual(await active.entries(), {})
      current = await webStore.status(account, projectId)
      assert.equal(current.pending, undefined)
      assert.deepEqual(current.uncertainExports, [])
      await active.beginExport(path)
      await active.rejectExport(path, false)
      current = await webStore.status(account, projectId)
      assert.equal(current.pending, undefined)
      assert.deepEqual(current.uncertainExports, [])
      await active.beginExport(path)
      await active.finish({ state: 'review', paths: [path] })
      await store.queue(account, projectId, 'resume')
      const missingFolder = await store.claim()
      await store.leaseFor(missingFolder).finish({ state: 'folder-missing' })
      await store.queue(account, projectId, 'new-folder')
      const rebuilding = await store.claim()
      assert.equal(rebuilding.warningState, 'folder-missing')
      await store.leaseFor(rebuilding).park(false)
      const rebuildingAgain = await store.claim()
      assert.equal(rebuildingAgain.warningState, 'folder-missing')
      await store.leaseFor(rebuildingAgain).finish({ state: 'changed' })
      assert.equal(
        (await webStore.status(account, projectId)).warningState,
        'folder-missing'
      )
      await store.queue(account, projectId, 'sync')
      const rebuilt = await store.claim()
      assert.equal(rebuilt.warningState, 'folder-missing')
      const folderConflictId = 'a'.repeat(64)
      await store.leaseFor(rebuilt).finish({
        state: 'folder-exists', paths: ['Overleaf/Paper'], folderConflictId,
      })
      let collision = await webStore.status(account, projectId)
      assert.equal(collision.enabled, false)
      assert.equal(collision.due, undefined)
      assert.equal(collision.folder, undefined)
      assert.equal(collision.folderConflictId, folderConflictId)
      await assert.rejects(store.queue(account, projectId, 'sync'), { code: 'changed' })
      await assert.rejects(
        store.queue(account, projectId, 'overwrite-folder', 'b'.repeat(64)),
        { code: 'changed' }
      )
      await webStore.setEnabled(account, projectId, false)
      collision = await webStore.status(account, projectId)
      assert.equal(collision, null)
      await assert.rejects(store.queue(account, projectId, 'rename-folder', folderConflictId), { code: 'changed' })
      await webStore.setEnabled(account, projectId, true)
      await store.leaseFor(await store.claim()).finish({ state: 'folder-exists', folderConflictId })
      await store.queue(account, projectId, 'rename-folder', folderConflictId)
      const approved = await store.claim()
      assert.deepEqual(approved.folderResolution, { action: 'rename-folder', id: folderConflictId })
      assert.equal((await webStore.status(account, projectId)).folderResolution, undefined)
      const approvedLease = store.leaseFor(approved)
      await approvedLease.folder('Overleaf/Paper', '123', 'Paper')
      await approvedLease.finish({ state: 'folder-rename-conflict', folderConflictId })
      collision = await webStore.status(account, projectId)
      assert.equal(collision.enabled, true)
      assert.equal(collision.due, undefined)
      assert.equal(collision.warningState, 'folder-rename-conflict')
      await store.queue(account, projectId, 'overwrite-folder', folderConflictId)
      const renamed = await store.claim()
      assert.deepEqual(renamed.folderResolution, { action: 'overwrite-folder', id: folderConflictId })
      const renamedLease = store.leaseFor(renamed)
      await renamedLease.checkpoint('old.tex', { path: 'old.tex', local: 'a', remote: 'a' }, false)
      await projects.updateOne(
        { _id: renamed._id },
        { $set: { uncertainExports: ['old.tex'], cleanVersion: 1 } }
      )
      const entries = { verified: { path: 'main.tex', local: 'b', remote: 'b', etag: '"new"' } }
      await renamedLease.adoptFolder('Overleaf/New', '456', 'New', entries)
      assert.deepEqual(await renamedLease.entries(), entries)
      collision = await webStore.status(account, projectId)
      assert.equal(collision.folderId, '456')
      assert.equal(collision.folder, 'Overleaf/New')
      assert.equal(collision.uncertainExports, undefined)
      assert.equal(collision.cleanVersion, undefined)
      await assert.rejects(
        projects.insertOne({ server, folderId: '456', linkId: 'another-link', projectId: 'other' }),
        { code: 11000 }
      )
      await renamedLease.finish({ state: 'ok' })
      assert.equal(
        (await webStore.status(account, projectId)).warningState,
        undefined
      )
      assert.equal(
        (await webStore.status(account, projectId)).uncertainExports,
        undefined
      )
    } finally {
      try {
        await db.dropDatabase()
      } finally {
        await client.close()
      }
    }
  }
)

test('deleted mappings are released on demand, but live projects are preserved', { skip: !uri }, async () => {
  const client = await MongoClient.connect(uri)
  const db = client.db('nextcloud_delete_' + randomUUID().replaceAll('-', ''))
  try {
    const projects = db.collection('nextcloudProjects')
    const users = db.collection('users')
    const liveProjects = db.collection('projects')
    const store = new SyncStore(users, projects, config, liveProjects)
    await initializeIndexes(db)
    const deleted = String(new ObjectId())
    const trashed = new ObjectId()
    const archived = new ObjectId()
    await liveProjects.insertMany([
      { _id: new ObjectId(deleted) },
      { _id: trashed, trashed: [new ObjectId()] },
      { _id: archived, archived: [new ObjectId()] },
    ])
    await projects.insertMany([
      { projectId: deleted, linkId: 'idle', server, folderId: '1', enabled: true },
      { projectId: deleted, linkId: 'detached', server, folderId: '2', enabled: false, resumeEnabled: true },
      { projectId: deleted, linkId: 'active', server, folderId: '3', enabled: true, due: new Date(0) },
      { projectId: String(trashed), linkId: 'idle', server, folderId: '4', enabled: true },
      { projectId: String(archived), linkId: 'idle', server, folderId: '5', enabled: true },
    ])
    const job = await store.claim()
    const lease = store.leaseFor(job)
    const other = { _id: new ObjectId(), server }
    assert.equal(await store.isLinkedFolder(other, '1'), true)
    assert.deepEqual(
      await store.linkedFolderIds(other, ['1', '2', '3', '4', '5', 'missing']),
      new Set(['1', '2', '3', '4', '5'])
    )
    await liveProjects.deleteOne({ _id: new ObjectId(deleted) })
    assert.equal(await store.isLinkedFolder(other, '1'), false)
    assert.equal(await store.isLinkedFolder(other, '4'), true)
    assert.equal(await store.isLinkedFolder(other, '5'), true)
    assert.equal(await store.isLinkedFolder(other, '3'), true)
    // Unrelated mappings are left alone until needed or projectExpired runs.
    assert.equal(await projects.countDocuments({ projectId: deleted }), 2)
    assert.equal(await store.isLinkedFolder(other, '2'), false)
    assert.equal(await projects.countDocuments({ projectId: deleted }), 1)
    assert.equal(await projects.countDocuments({ projectId: { $ne: deleted } }), 2)
    assert.equal(await store.claim(), null)
    await assert.rejects(lease.renew(), { code: 'stopped' })
    await lease.park(false)
    await store.releaseUnlinked(job)
    assert.equal(await projects.countDocuments({ projectId: deleted }), 0)
    assert.equal(await store.isLinkedFolder(other, '3'), false)
  } finally {
    try {
      await db.dropDatabase()
    } finally {
      await client.close()
    }
  }
})

test('rate limiting delays claims despite activity or manual queueing', { skip: !uri }, async () => {
  const client = await MongoClient.connect(uri)
  const db = client.db('nextcloud_sync_test_' + randomUUID().replaceAll('-', ''))
  try {
    const users = db.collection('users')
    const projects = db.collection('nextcloudProjects')
    const store = new SyncStore(users, projects, { ...config, interval: 1000 })
    const account = { linkId: 'link' }
    await projects.insertOne({
      linkId: account.linkId, projectId: 'paper', server, enabled: true,
      due: new Date(0), finalSync: true, state: 'conflict',
      conflicts: [{ path: 'main.tex', id: 'conflict' }], paths: ['main.tex'],
    })
    const job = await store.claim()
    const retryAt = new Date(Date.now() + 120_000)
    await store.leaseFor(job).finish({ state: 'rate-limited', retryAt }, true)
    let current = await projects.findOne({ _id: job._id })
    assert.deepEqual(current.due, retryAt)
    assert.equal(current.lastResultState, 'rate-limited')
    assert.equal(current.finalSync, true)
    assert.deepEqual(current.conflictPaths, ['main.tex'])
    await store.queue(account, 'paper', 'sync')
    assert.equal((await projects.findOne({ _id: job._id })).lastResultState, 'rate-limited')
    assert.equal(await store.claim(), null)
    await projects.updateOne({ _id: job._id }, { $set: { retryAt: new Date(0) } })
    const retried = await store.claim()
    assert.equal(retried.finalSync, true)
    await store.leaseFor(retried).finish({ state: 'ok' }, true)
    current = await projects.findOne({ _id: job._id })
    assert.equal(current.lastResultState, 'ok')
    assert.equal(current.retryAt, undefined)
    assert.equal(current.due, undefined)
  } finally {
    await db.dropDatabase()
    await client.close()
  }
})


test('folder operation markers survive a failed pass and clear with the mapping', { skip: !uri }, async () => {
  const client = await MongoClient.connect(uri)
  const db = client.db('nextcloud_sync_test_' + randomUUID().replaceAll('-', ''))
  try {
    const projects = db.collection('nextcloudProjects')
    const store = new SyncStore(db.collection('users'), projects, { ...config, interval: 1000 })
    await projects.insertOne({
      projectId: 'paper', linkId: 'link', server, enabled: true,
      folder: 'Overleaf/Old', folderId: '123', due: new Date(0),
      cleanVersion: 1, cleanEtag: 'old', cleanMode: 'edit',
    })
    const job = await store.claim()
    const lease = store.leaseFor(job)
    const operation = { kind: 'move-source', from: 'Overleaf/Old',
      to: 'Overleaf/New', id: '123', etag: 'old', title: 'New' }
    await lease.folderOperations.begin(operation)
    await lease.finish({ state: 'error' })
    const current = await projects.findOne({ _id: job._id })
    assert.deepEqual(current.folderOperation, operation)
    assert.equal(current.cleanVersion, undefined)
    await projects.updateOne({ _id: job._id }, { $set: { due: new Date(0) } })
    const next = await store.claim()
    assert.deepEqual(next.folderOperation, operation)
    await assert.rejects(lease.folderOperations.clear(), { code: 'lease' })
    await store.leaseFor(next).folder('Overleaf/New', '123', 'New')
    const saved = await projects.findOne({ _id: job._id })
    assert.equal(saved.folderOperation, undefined)
    assert.equal(saved.folder, 'Overleaf/New')
    assert.equal(saved.folderId, '123')
  } finally {
    await db.dropDatabase()
    await client.close()
  }
})
