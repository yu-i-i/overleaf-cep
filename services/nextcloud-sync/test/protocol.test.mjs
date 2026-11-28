import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import {
  allowedServers,
  readBytes,
  safeSegment,
  serverNames,
  syncIntervalMs,
} from '@overleaf/nextcloud-sync/protocol'

test('readBytes preserves bytes and accepts exactly the size limit', async () => {
  const chunks = [Buffer.from([0, 255]), Buffer.from('ä')]
  const expected = Buffer.concat(chunks)
  const stream = Readable.from(chunks)
  assert.deepEqual(await readBytes(stream, expected.length), expected)
  const web = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
      controller.close()
    },
  })
  assert.deepEqual(await readBytes(web, expected.length), expected)
  assert.deepEqual(await readBytes(Readable.from([]), 0), Buffer.alloc(0))
})

test('readBytes stops an oversized response and preserves the sync error', async () => {
  let cancelled = false
  const web = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(16))
    },
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(readBytes(web, 15), { code: 'too-large' })
  assert.ok(cancelled)
})

test('readBytes does not swallow a source error', async () => {
  const error = new Error('stream failed')
  const web = new ReadableStream({
    start(controller) {
      controller.error(error)
    },
  })
  await assert.rejects(readBytes(web, 1024), (err) => err === error)
})

test('interval validation preserves the original bounds', () => {
  assert.equal(syncIntervalMs(300), 300000)
  assert.equal(syncIntervalMs('1'), 1000)
  assert.equal(syncIntervalMs('86400'), 86400000)
  for (const value of ['', '0', '-1', '1.5', '86401', 'abc']) {
    assert.throws(() => syncIntervalMs(value))
  }
})

test('DAV path segments preserve literal percent, hash and question mark', () => {
  for (const name of ['a%2e.tex', 'a#b.tex', 'a?b.tex', 'Grüße.tex']) {
    assert.ok(safeSegment(name))
  }
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\n']) {
    assert.equal(safeSegment(name), false)
  }
})

test('allowlist normalizes installation URLs, preserves the first default and deduplicates', () => {
  assert.deepEqual(
    allowedServers(
      ' https://CLOUD.example.org/, https://cloud.example.org, https://example.net/nextcloud/ '
    ),
    ['https://cloud.example.org', 'https://example.net/nextcloud']
  )
  assert.deepEqual(allowedServers('https://cloud.example.org:8443/nc'), [
    'https://cloud.example.org:8443/nc',
  ])
})

test('enabled sync requires a nonempty allowlist containing only HTTPS base URLs', () => {
  for (const input of [
    undefined,
    '',
    ' , ',
    'https://good.example,http://bad.example',
    'https://good.example,not-a-url',
    'https://user:pass@cloud.example.org',
    'https://cloud.example.org/?x=y',
    'https://cloud.example.org/?',
    'https://cloud.example.org/#',
  ]) {
    assert.throws(() => allowedServers(input))
  }
})

test('server display names are optional and preserve positional gaps', () => {
  const servers = allowedServers(
    'https://one.example, https://two.example, https://three.example'
  )
  assert.deepEqual(serverNames(servers, undefined), {})
  assert.deepEqual(serverNames(servers, '  '), {})
  assert.deepEqual(serverNames(servers, ' First '), {
    'https://one.example': 'First',
  })
  assert.deepEqual(serverNames(servers, ' First, , Third, Extra '), {
    'https://one.example': 'First',
    'https://three.example': 'Third',
  })
})
