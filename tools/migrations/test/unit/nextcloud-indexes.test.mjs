import assert from 'node:assert/strict'
import { test } from 'node:test'
import migration from '../../20261127060000_create_nextcloud_indexes.mjs'

function fixture() {
  const created = new Map()
  const dropped = []
  const db = Object.fromEntries(
    ['users', 'nextcloudProjects'].map(
      collection => [collection, {
        async createIndex(key, options) {
          created.set(`${collection}.${options.name}`, { key, ...options })
        },
        async dropIndex(name) {
          dropped.push(`${collection}.${name}`)
        },
      }]
    )
  )
  return { db, created, dropped }
}

test('Nextcloud migration creates all six indexes with their original options', async () => {
  const { db, created } = fixture()
  assert.deepEqual(migration.tags, ['server-ce'])
  await migration.migrate({ db })
  assert.equal(created.size, 6)
  assert.deepEqual(created.get('users.nextcloud.server_1_nextcloud.uid_1'), {
    key: { 'nextcloud.server': 1, 'nextcloud.uid': 1 },
    name: 'nextcloud.server_1_nextcloud.uid_1',
    unique: true,
    partialFilterExpression: {
      'nextcloud.server': { $type: 'string' },
      'nextcloud.uid': { $type: 'string' },
    },
  })
  assert.deepEqual(created.get('nextcloudProjects.linkId_1_projectId_1'), {
    key: { linkId: 1, projectId: 1 },
    name: 'linkId_1_projectId_1',
    unique: true,
  })
  assert.deepEqual(created.get('nextcloudProjects.nextcloud_enabled_due'), {
    key: { server: 1, due: 1 },
    name: 'nextcloud_enabled_due',
    partialFilterExpression: { enabled: true, due: { $exists: true } },
  })
  assert.deepEqual(created.get('nextcloudProjects.projectId_1'), {
    key: { projectId: 1 },
    name: 'projectId_1',
  })
  assert.deepEqual(created.get('nextcloudProjects.unlinkAfter_1'), {
    key: { unlinkAfter: 1 },
    name: 'unlinkAfter_1',
    expireAfterSeconds: 0,
  })
  assert.deepEqual(created.get('nextcloudProjects.server_1_folderId_1'), {
    key: { server: 1, folderId: 1 },
    name: 'server_1_folderId_1',
    unique: true,
    partialFilterExpression: { folderId: { $type: 'string' } },
  })
})

test('Nextcloud migration rolls back only its own indexes', async () => {
  const { db, created, dropped } = fixture()
  await migration.migrate({ db })
  await migration.rollback({ db })
  assert.deepEqual(dropped.sort(), [...created.keys()].sort())
})

test('Nextcloud migration does not ignore a failed unique index creation', async () => {
  const { db } = fixture()
  const error = Object.assign(new Error('duplicate key'), { code: 11000 })
  db.users.createIndex = async () => { throw error }
  await assert.rejects(migration.migrate({ db }), err => err === error)
})
