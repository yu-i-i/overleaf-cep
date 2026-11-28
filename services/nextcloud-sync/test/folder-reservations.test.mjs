import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFolderLocker, FolderReservations } from '../app/FolderReservations.mjs'
import { projectFolder } from '../app/Synchronize.mjs'

const server = 'https://cloud.example.org'
// Use the real RedisLocker with a simulated Redis server. Each command is
// atomic, and lock expiration/ownership are checked inside the Lua operation.
function redisFixture() {
  const keys = new Map()
  return {
    keys,
    extensions: 0,
    set(key, token, ex, ttl, nx, callback) {
      assert.equal(ex, 'EX')
      assert.equal(ttl, 300)
      assert.equal(nx, 'NX')
      if (keys.has(key)) return callback(null, null)
      keys.set(key, token)
      callback(null, 'OK')
    },
    eval(script, count, key, token, ...args) {
      assert.equal(count, 1)
      const callback = args.pop()
      if (keys.get(key) !== token) return callback(null, 0)
      if (script.includes('redis.call("expire"')) {
        assert.deepEqual(args, [300])
        this.extensions++
      } else {
        assert.ok(script.includes('redis.call("del"'))
        keys.delete(key)
      }
      callback(null, 1)
    },
  }
}

function workers() {
  const redis = redisFixture()
  const locker = createFolderLocker(redis)
  const first = new FolderReservations(locker, { server })
  const second = new FolderReservations(createFolderLocker(redis), { server })
  return { redis, locker, first, second }
}

test('only one worker can reserve a destination; other paths remain available', async () => {
  const { first, second } = workers()
  await first.reserve('path', 'parent', 'paper')
  await assert.rejects(second.reserve('path', 'parent', 'paper'), { code: 'changed' })
  await second.reserve('path', 'parent', 'other')
  await first.release()
  await second.reserve('path', 'parent', 'paper')
})

test('an expired reservation can be acquired and cannot be renewed or released by its old owner', async () => {
  const { redis, first, second } = workers()
  await first.reserve('id', '123')
  redis.keys.clear() // Simulate expiration by Redis.
  await second.reserve('id', '123')
  await assert.rejects(first.renew(), { code: 'changed' })
  await first.release()
  assert.equal(redis.keys.size, 1)
  await second.renew()
  await second.release()
  assert.equal(redis.keys.size, 0)
})

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

for (const sharedParent of [true, false]) {
  test(`competing adoption and overwrite are serialized by ${sharedParent ? 'destination path' : 'shared folder ID'}`, async () => {
    const { first, second, locker } = workers()
    const target = { directory: true, id: 'shared', etag: '"target"' }
    const blocked = deferred()
    const resume = deferred()
    const dav = (parent) => ({
      ensureFolder: async () => {},
      stat: async (path) => path === 'Overleaf'
        ? { directory: true, id: parent, etag: '"parent"' }
        : target,
      remove: () => assert.fail('competing worker deleted a reserved folder'),
      mkdir: () => assert.fail('competing worker created a folder'),
    })
    let linked = false
    const save = () => assert.fail('unexpected new folder')
    const isLinked = async () => linked
    const run = async (client, title, job, reservation, adopt) => {
      try {
        return await projectFolder(client, job, title, () => reservation.renew(),
          save, isLinked, adopt, reservation)
      } finally {
        await reservation.release()
      }
    }
    // Capture a legitimate explicit overwrite confirmation before the other worker starts.
    const title = sharedParent ? 'Paper' : 'Alias'
    const client = dav(sharedParent ? 'parent' : 'other-parent')
    const job = {}
    await assert.rejects(run(client, title, job, second), (err) => {
      assert.equal(err.code, 'folder-exists')
      job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
      return true
    })
    // New job/lease for the confirmed overwrite.
    const contender = new FolderReservations(locker, { server })
    const adopting = run(dav('parent'), 'Paper', {}, first, async () => {
      blocked.resolve()
      await resume.promise
      linked = true
      return true
    })
    await blocked.promise
    try {
      await assert.rejects(run(client, title, job, contender), { code: 'changed' })
    } finally {
      resume.resolve()
      await adopting
    }
    const retry = new FolderReservations(locker, { server })
    await assert.rejects(run(client, title, job, retry), (err) => {
      assert.equal(err.folderConflictReason, 'linked')
      return true
    })
  })
}


test('read-only traversal can defer renewal but a forced guard verifies every lock', async () => {
  const { redis, first } = workers()
  await first.reserve('path', 'parent', 'paper')
  for (let i = 0; i < 65; i++) await first.reserve('id', String(i))
  await first.renew(false)
  assert.equal(redis.extensions, 0)
  await first.renew()
  assert.equal(redis.extensions, 66)
  // One descendant disappears (e.g. Redis restarts). Even if the traversal
  // just renewed the other locks, a forced guard must reject before a write.
  redis.keys.delete([...redis.keys.keys()].at(-1))
  await first.renew(false)
  await assert.rejects(first.renew(), { code: 'changed' })
  await first.release()
  assert.equal(redis.keys.size, 0)
})

test('failed renewal prevents an overwrite after read-only tree traversal', async () => {
  const { redis, first } = workers()
  const parent = { directory: true, id: 'parent', etag: '"parent"' }
  const target = { directory: true, id: 'target', etag: '"target"' }
  const child = { directory: true, id: 'child', etag: '"child"' }
  const job = {}
  const dav = {
    ensureFolder: async () => {},
    stat: async path => path === 'Overleaf' ? parent : target,
    listing: async path => path.endsWith('/child')
      ? new Map([['', child]])
      : new Map([['', target], ['child', child]]),
    remove: () => assert.fail('overwrite without all reservations'),
    mkdir: () => assert.fail('creation without all reservations'),
  }
  const save = () => assert.fail('unexpected new folder')
  const isLinked = async () => false
  const run = (folderOperations) => projectFolder(
    dav, job, 'Paper', force => first.renew(force), save, isLinked,
    undefined, first, folderOperations
  )
  try {
    await assert.rejects(run(), err => {
      job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
      return err.code === 'folder-exists'
    })
    await first.release()
    await assert.rejects(run({
      async begin() {
        // The last descendant lock is lost just before the destructive step.
        redis.keys.delete([...redis.keys.keys()].at(-1))
      },
      clear: () => assert.fail('unexpected operation acknowledgement'),
    }), { code: 'changed' })
  } finally {
    await first.release()
  }
})


test('read-only traversal renews all reservations periodically', async t => {
  const clock = t.mock.method(performance, 'now', () => 0)
  const { redis, first } = workers()
  await first.reserve('id', 'root')
  await first.reserve('id', 'child')
  clock.mock.mockImplementation(() => 29_999)
  await first.renew(false)
  assert.equal(redis.extensions, 0)
  clock.mock.mockImplementation(() => 30_000)
  await first.renew(false)
  assert.equal(redis.extensions, 2)
  clock.mock.mockImplementation(() => 59_999)
  await first.renew(false)
  assert.equal(redis.extensions, 2)
  await first.release()
})


test('release stops after one overall cleanup timeout even when commands never settle', async t => {
  const { redis, first } = workers()
  for (let i = 0; i < 65; i++) await first.reserve('id', String(i))
  let requests = 0
  redis.eval = () => { requests++ }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const releasing = first.release()
  assert.equal(requests, 32)
  t.mock.timers.tick(5_000)
  await releasing
  assert.equal(requests, 32)
  assert.equal(first.locks.size, 0)
  // Unreleased keys expire via their original Redis TTL.
  assert.equal(redis.keys.size, 65)
})

test('release completes all batches when Redis is available', async () => {
  const { redis, first } = workers()
  for (let i = 0; i < 65; i++) await first.reserve('id', String(i))
  await first.release()
  assert.equal(first.locks.size, 0)
  assert.equal(redis.keys.size, 0)
})
