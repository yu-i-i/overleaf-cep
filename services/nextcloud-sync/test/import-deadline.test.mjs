import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import Settings from '@overleaf/settings'
import { request, remainingImportTime, rateLimitDelay } from '@overleaf/nextcloud-sync/http'
import { NextcloudClient } from '../app/providers/nextcloud/NextcloudClient.mjs'
import { OverleafProject } from '../app/overleaf/OverleafProject.mjs'
import { countConnectedClients } from '../app/overleaf/Presence.mjs'

const url = new URL('https://cloud.example.org')

test('job cancellation disconnects DAV and Overleaf requests, including response bodies', {
  timeout: 5000,
}, async t => {
  const received = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const count = 10
  let open = 0
  let closed = 0
  const server = createServer((req, res) => {
    req.resume()
    if (req.method === 'PROPFIND' && req.url.endsWith('/source')) {
      // MOVE checks the source identity before issuing the write.
      res.writeHead(207)
      return res.end(`<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
        <d:response><d:href>${req.url}</d:href><d:propstat><d:prop>
        <d:resourcetype><d:collection/></d:resourcetype><d:getetag>"v"</d:getetag>
        <oc:fileid>1</oc:fileid></d:prop><d:status>HTTP/1.1 200 OK</d:status>
        </d:propstat></d:response></d:multistatus>`)
    }
    res.once('close', () => { if (++closed === count) disconnected.resolve() })
    if (['GET', 'POST', 'PROPFIND'].includes(req.method)) {
      res.writeHead(req.method === 'PROPFIND' ? 207 : 200)
      res.write(' ')
    }
    if (++open === count) received.resolve()
  })
  const cancel = new AbortController()
  const previous = Settings.apis
  t.after(async () => {
    cancel.abort()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    Settings.apis = previous
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  Settings.apis = {
    ...previous, web: { url, user: 'w', pass: 'p' }, project_history: { url }, realTime: { url },
  }
  const dav = new NextcloudClient(url, 'alice', { loginName: 'alice', appPassword: 'p' }, 1024, cancel.signal)
  const project = new OverleafProject({ projectId: 'p', linkId: 'link', lease: 'lease' }, 'credential', cancel.signal)
  const requests = Promise.allSettled([
    dav.listing('folder', 1), dav.download('file', { size: 1, etag: '"v"' }),
    dav.mkdir('new'), dav.moveFolder('source', 'dest', { id: '1', etag: '"v"' }),
    dav.upload('file', '"v"', Buffer.from('x')), dav.remove('file', '"v"'),
    project.member(), project.read('file', 1, 'hash'),
    project.apply('file', 'old', Buffer.from('x'), async () => {}, 'id'),
    countConnectedClients('p', cancel.signal),
  ])
  await received.promise
  cancel.abort()
  assert.ok((await requests).every(result => result.status === 'rejected'))
  await disconnected.promise
})

test('the remaining import budget decreases and cannot be restarted', t => {
  const now = t.mock.method(Date, 'now', () => 1000)
  assert.equal(remainingImportTime(1300), 300)
  now.mock.mockImplementation(() => 1250)
  assert.equal(remainingImportTime(1300), 50)
  now.mock.mockImplementation(() => 1300)
  assert.throws(() => remainingImportTime(1300), { code: 'timeout' })
})

test('the HTTP helper retains a caller abort signal', async t => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    assert.equal(signal.aborted, false)
    controller.abort(new DOMException('Deadline', 'TimeoutError'))
    assert.equal(signal.aborted, true)
    signal.throwIfAborted()
  })
  await assert.rejects(request(url, { signal: controller.signal }, [200]), {
    name: 'TimeoutError',
  })
})

test('all import WebDAV read operations carry the same deadline signal', async t => {
  const controller = new AbortController()
  const dav = new NextcloudClient(url.href.replace(/\/$/, ''), 'alice', {
    loginName: 'alice', appPassword: 'password',
  }, 1024, controller.signal)
  const signals = []
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    signals.push(signal)
    if (signals.length === 3) {
      controller.abort(new DOMException('Deadline', 'TimeoutError'))
      signal.throwIfAborted()
    }
    return new Response(null, { status: 404 })
  })
  await dav.stat('Paper')
  await dav.listing('Paper', 1)
  await assert.rejects(dav.download('Paper/main.tex', { size: 1, etag: '"file"' }), {
    name: 'TimeoutError',
  })
  assert.equal(signals.length, 3)
  assert.ok(signals.every(signal => signal.aborted))
})


for (const operation of ['stat', 'listing']) {
  test(`WebDAV ${operation} accepts an inspection deadline without replacing the client deadline`, async t => {
    const client = new AbortController()
    const inspection = new AbortController()
    const dav = new NextcloudClient(url.origin, 'alice', {
      loginName: 'alice', appPassword: 'password',
    }, 1024, client.signal)
    t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
      assert.equal(signal.aborted, false)
      inspection.abort(new DOMException('Deadline', 'TimeoutError'))
      assert.equal(client.signal.aborted, false)
      signal.throwIfAborted()
    })
    const result = operation === 'stat'
      ? dav.stat('Paper', inspection.signal)
      : dav.listing('Paper', 1, inspection.signal)
    await assert.rejects(result, { name: 'TimeoutError' })
  })
}


test('Retry-After supports seconds, HTTP dates and a safe fallback', () => {
  const now = Date.parse('Thu, 26 Nov 2026 00:00:00 GMT')
  assert.equal(rateLimitDelay('120', now), 120_000)
  assert.equal(rateLimitDelay('Thu, 26 Nov 2026 00:02:00 GMT', now), 120_000)
  for (const invalid of [null, '', 'invalid', '999999999999999999999', 'Wed, 25 Nov 2026 00:00:00 GMT'])
    assert.equal(rateLimitDelay(invalid, now), 60_000)
  assert.equal(rateLimitDelay('0', now), 1000)
})

test('HTTP errors retain the Retry-After response header', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 429, headers: { 'Retry-After': '120' },
  }))
  await assert.rejects(request(url, { method: 'PUT' }, [201]), {
    status: 429, method: 'PUT', retryAfter: '120',
  })
})


test('a listing exceeding 16 MiB is distinguished from an oversized file', async t => {
  const dav = new NextcloudClient(url.origin, 'alice', {
    loginName: 'alice', appPassword: 'password',
  }, 1024)
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.method, 'PROPFIND')
    return new Response(new Uint8Array(16 * 1024 * 1024 + 1), { status: 207 })
  })
  await assert.rejects(dav.listing('Paper', 1), {
    code: 'listing-too-large', path: 'Paper',
  })
  await assert.rejects(dav.download('Paper/main.tex', { size: 1025 }), {
    code: 'too-large', path: 'Paper/main.tex',
  })
})

test('a listing stream failure is not misclassified as a size limit', async t => {
  const dav = new NextcloudClient(url.origin, 'alice', {
    loginName: 'alice', appPassword: 'password',
  }, 1024)
  const error = new Error('connection lost')
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.error(error) },
  }), { status: 207 }))
  await assert.rejects(dav.listing('Paper', 1), err => err === error)
})
