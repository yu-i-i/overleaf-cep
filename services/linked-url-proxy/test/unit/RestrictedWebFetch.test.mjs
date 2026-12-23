import assert from 'node:assert/strict'
import { it } from 'node:test'
import { fetchPublicPage, publicAddress, publicWebUrl, pinnedLookup, readWebBody } from '../../app/js/RestrictedWebFetch.mjs'

const signal = new AbortController().signal
const address = { address: '93.184.216.34', family: 4 }
const lookup = async () => [address]

it('rejects non-public IP ranges and administrator-blocked public addresses', () => {
  for (const ip of ['127.0.0.1', '0.0.0.0', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '198.18.0.1', '192.0.2.1', '224.0.0.1', '::', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::1', '2001:db8::1']) {
    assert.equal(publicAddress(ip), false, ip)
  }
  assert.equal(publicAddress(address.address), true)
  assert.equal(publicAddress('2606:4700:4700::1111'), true)
  assert.equal(publicAddress(address.address, ['93.184.0.0/16']), false)
  assert.equal(publicAddress(address.address, ['bad CIDR']), false)
  assert.equal(publicAddress('2606:4700:4700::1111', ['2606:4700::/32']), false)
})

it('validates scheme, port, credentials and optional host allowlist', () => {
  for (const url of ['file:///etc/passwd', 'ftp://example.org', 'https://user:pass@example.org/', 'http://example.org:8080/']) assert.throws(() => publicWebUrl(url))
  assert.equal(publicWebUrl('https://sub.example.org/#x', ['example.org']).href, 'https://sub.example.org/')
  assert.throws(() => publicWebUrl('https://example.org.evil.net/', ['example.org']))
})

it('pins IPv6 lookups for both Node callback formats', () => {
  const record = { address: '2606:4700:4700::1111', family: 6 }
  const pinned = pinnedLookup(record)
  pinned('example.org', {}, (error, ip, family) => { assert.equal(error, null); assert.equal(ip, record.address); assert.equal(family, 6) })
  pinned('example.org', { all: true }, (error, records) => { assert.equal(error, null); assert.deepEqual(records, [record]) })
})

it('rejects mixed public/private DNS results and revalidates redirect addresses', async () => {
  let fetches = 0
  let destroyed = 0
  const opts = { signal, createAgent: () => ({ destroy: async () => { destroyed++ } }), fetchPage: async () => { fetches++; return new Response(null, { status: 302, headers: { location: 'http://internal.example/' } }) } }
  await assert.rejects(fetchPublicPage('https://example.org', { ...opts, lookup: async () => [address, { address: '127.0.0.1', family: 4 }] }), /blocked address/)
  assert.equal(fetches, 0)
  await assert.rejects(fetchPublicPage('https://example.org', { ...opts, lookup: async host => host === 'example.org' ? [address] : [{ address: '127.0.0.1', family: 4 }] }), /blocked address/)
  assert.equal(fetches, 1)
  assert.equal(destroyed, 1)
})

it('limits streamed bytes regardless of the advertised content length', async () => {
  await assert.rejects(readWebBody(new Response('123456'), signal, 5), /too large/)
  await assert.rejects(readWebBody(new Response('a', { headers: { 'content-length': '99' } }), signal, 5), /too large/)
  assert.equal((await readWebBody(new Response('hello'), signal, 5)).toString(), 'hello')
})

it('returns only text and always destroys the agent', async () => {
  let destroyed = 0
  const opts = { signal, lookup, createAgent: () => ({ destroy: async () => { destroyed++ } }) }
  const page = await fetchPublicPage('https://example.org', { ...opts, fetchPage: async () => new Response('Text', { headers: { 'content-type': 'text/plain; charset=utf-8' } }) })
  assert.equal(page.body.toString(), 'Text')
  await assert.rejects(fetchPublicPage('https://example.org', { ...opts, fetchPage: async () => new Response('PDF', { headers: { 'content-type': 'application/pdf' } }) }), /text web pages/)
  assert.equal(destroyed, 2)
})
