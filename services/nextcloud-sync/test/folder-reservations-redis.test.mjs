import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import RedisWrapper from '@overleaf/redis-wrapper'
import { createFolderLocker, FolderReservations } from '../app/FolderReservations.mjs'

const uri = process.env.NEXTCLOUD_TEST_REDIS_URL

function client(url) {
  return RedisWrapper.createClient({
    host: url.hostname,
    port: Number(url.port || 6379),
    password: decodeURIComponent(url.password),
    db: Number(url.pathname.slice(1) || 0),
    lazyConnect: true,
    enableOfflineQueue: false,
    commandTimeout: 5000,
  })
}

test('folder reservations are exclusive across Redis clients, with ownership-safe expiry and renewal', { skip: !uri }, async () => {
  const url = new URL(uri)
  const a = client(url)
  const b = client(url)
  // Isolate concurrent tests without flushing the Redis database.
  const server = `https://cloud.example.org/${randomUUID()}`
  const id = 'shared-folder'
  const hash = createHash('sha256').update(JSON.stringify([server, 'id', id])).digest('hex')
  const key = `lock:nextcloud-sync:folder:${hash}`
  const first = new FolderReservations(createFolderLocker(a), { server })
  const second = new FolderReservations(createFolderLocker(b), { server })
  try {
    await Promise.all([a.connect(), b.connect()])
    const results = await Promise.allSettled([first.reserve('id', id), second.reserve('id', id)])
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'changed')
    const [winner, loser] = results[0].status === 'fulfilled' ? [first, second] : [second, first]
    const ttl = await a.pttl(key)
    assert.ok(ttl > 0 && ttl <= 300_000)
    await a.pexpire(key, 1)
    const deadline = Date.now() + 2000
    while (await a.exists(key)) {
      assert.ok(Date.now() < deadline, 'lock did not expire')
      await delay(10)
    }
    await loser.reserve('id', id)
    const token = await a.get(key)
    await assert.rejects(winner.renew(), { code: 'changed' })
    await winner.release()
    assert.equal(await a.get(key), token)
    await a.pexpire(key, 60_000)
    await loser.renew()
    assert.ok(await a.pttl(key) > 60_000)
    await loser.release()
    assert.equal(await a.exists(key), 0)
  } finally {
    try {
      await Promise.all([first.release(), second.release()])
    } finally {
      a.disconnect()
      b.disconnect()
    }
  }
})
