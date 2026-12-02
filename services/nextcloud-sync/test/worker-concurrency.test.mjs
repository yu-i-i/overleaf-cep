import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import Settings from '@overleaf/settings'
import { ObjectId } from 'mongodb'

const uri = process.env.NEXTCLOUD_TEST_MONGO_URL

test('worker slots share the queue and cancel HTTP only for jobs that must stop', {
  skip: !uri, timeout: 15_000,
}, async t => {
  const server = 'https://cloud.example.org'
  const dbName = 'nextcloud_worker_test_' + randomUUID().replaceAll('-', '')
  const userId = new ObjectId()
  const linkId = randomUUID()
  const mappings = [0, 1, 2].map(i => ({
    _id: new ObjectId(), projectId: new ObjectId().toString(),
    userId: String(userId), server, linkId, enabled: true, due: new Date(i),
  }))
  const requests = new Map(mappings.map(({ projectId }) => [projectId, {
    received: Promise.withResolvers(), closed: Promise.withResolvers(),
  }]))
  let active = 0
  let peak = 0
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url.endsWith('/count-connected-clients'))
      return res.end('{"nConnectedClients":1}')
    const request = requests.get(req.url.split('/')[2])
    peak = Math.max(peak, ++active)
    res.once('close', () => {
      active--
      request.closed.resolve()
    })
    request.received.resolve(res)
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const url = 'http://127.0.0.1:' + api.address().port
  const { mongo, nextcloudSync, internal, apis } = Settings
  t.after(() => Object.assign(Settings, { mongo, nextcloudSync, internal, apis }))
  Settings.mongo = { url: uri, options: { dbName } }
  Settings.nextcloudSync = { servers: [server], grantedServers: {}, connectionServers: [server], interval: 60_000 }
  Settings.internal = { ...internal, nextcloudSync: { ...internal.nextcloudSync, workerConcurrency: 2 } }
  Settings.apis = { ...apis, web: { url, user: 'worker-test', pass: 'worker-test' }, realTime: { url } }
  const { client, redisClient, store } = await import('../app/Store.mjs')
  const { run } = await import('../app/Worker.mjs')
  const stop = new AbortController()
  let pool
  t.after(async () => {
    stop.abort()
    api.closeAllConnections()
    await pool
    await new Promise(resolve => api.close(resolve))
    await client.db(dbName).dropDatabase()
    redisClient.disconnect()
    await client.close()
  })
  assert.equal(store.projects.dbName, dbName)
  await store.users.insertOne({ _id: userId, nextcloud: {
    server, linkId, credentialId: randomUUID(),
  } })
  await store.projects.insertMany(mappings)
  t.mock.timers.enable({ apis: ['setInterval'] })
  pool = run(stop.signal)
  const [first, second, third] = [...requests.values()]
  const [response] = await Promise.all([first.received.promise, second.received.promise])
  assert.equal((await store.projects.findOne({ _id: mappings[2]._id })).lease, undefined)
  response.writeHead(409)
  response.end('{"code":"closed"}')
  await third.received.promise
  assert.equal(peak, 2)

  await store.projects.updateOne({ _id: mappings[1]._id }, { $set: { due: new Date(0) } })
  const replacement = await store.claim()
  assert.equal(replacement.projectId, mappings[1].projectId)
  t.mock.timers.tick(45_000)
  await second.closed.promise
  assert.equal(active, 1)

  stop.abort()
  await Promise.all([pool, third.closed.promise])
  assert.equal((await store.projects.findOne({ _id: mappings[1]._id })).lease, replacement.lease)
  assert.equal((await store.projects.findOne({ _id: mappings[2]._id })).lease, undefined)
})
