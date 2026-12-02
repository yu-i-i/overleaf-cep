import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isAllowedAccount, serverConfiguration } from '@overleaf/nextcloud-sync/protocol'
import { finishLogin } from '../../../app/src/NextcloudAuth.mjs'

const gateway = 'https://gateway.example.org/nextcloud'
const other = 'https://other.example.org'
const child = 'https://cloud1.example.org/nextcloud'
const pattern = 'https://cloud?.example.org/nextcloud'
const patterns = [pattern, 'https://cloud??.example.org/nextcloud']
const configFor = (grants = []) => serverConfiguration(gateway, JSON.stringify({ [gateway]: grants }))
const direct = serverConfiguration(gateway)
const exact = configFor([child])
const wildcard = configFor(patterns)
const flow = { endpoint: gateway + '/index.php/login/v2/poll', token: 'token' }
const credentials = { loginName: 'alice', appPassword: 'app-password' }
const fetchMock = vi.fn()
const reply = server => fetchMock.mockResolvedValueOnce(Response.json({ server, ...credentials }))
const allowed = (config, server, loginServer = gateway) => isAllowedAccount(config, { server, loginServer })
const matchesQuery = server => wildcard.connectionServers.some(value => value instanceof RegExp && value.test(server))

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

it.each([
  [gateway, direct], [child, exact], [child, wildcard],
  ['https://cloud10.example.org/nextcloud', wildcard],
  ['https://cloudab.example.org/nextcloud', wildcard],
])('accepts a permitted server: %s', async (server, config) => {
  reply(server + '/')
  await expect(finishLogin(gateway, flow, config)).resolves.toEqual({ server, ...credentials })
  expect(allowed(config, server)).toBe(true)
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(flow.endpoint, expect.objectContaining({ method: 'POST', redirect: 'error' }))
})

it.each([
  [child, direct], ['https://cloud1.example.org.evil.org/nextcloud', wildcard],
  ['https://cloud1.sub.example.org/nextcloud', wildcard],
  ['https://cloud.example.org/nextcloud', wildcard],
  ['https://cloud123.example.org/nextcloud', wildcard],
  ['https://cloud-.example.org/nextcloud', wildcard],
  ['https://cloud1.example.org:8443/nextcloud', wildcard],
  ['https://cloud1.example.org/other', wildcard], [child + '/extra', wildcard],
  ['http://cloud1.example.org/nextcloud', wildcard],
  ['https://alice@cloud1.example.org/nextcloud', wildcard],
  ['https://127.0.0.1/nextcloud', wildcard],
  [child + '?query', wildcard], [child + '?', wildcard], [child + '#', wildcard], [null, wildcard],
])('rejects unauthorized or invalid server: %s', async (server, config) => {
  reply(server)
  await expect(finishLogin(gateway, flow, config)).rejects.toThrow()
  expect(allowed(config, server)).toBe(false)
  if (config === wildcard) expect(matchesQuery(server)).toBe(false)
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('only polls the authentication server and handles pending login', async () => {
  await expect(finishLogin(gateway, { ...flow, endpoint: child + '/index.php/login/v2/poll' }, exact))
    .rejects.toThrow('Unexpected Nextcloud login endpoint')
  expect(fetchMock).not.toHaveBeenCalled()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(finishLogin(gateway, flow, exact)).resolves.toBeNull()
})

it('normalizes and deduplicates exact grants without adding selectable servers', () => {
  expect(direct).toEqual({ servers: [gateway], grantedServers: {}, connectionServers: [gateway] })
  expect(configFor([child + '/', gateway, child])).toEqual({
    servers: [gateway], grantedServers: { [gateway]: [child, gateway] }, connectionServers: [gateway, child],
  })
})

it('isolates gateway permissions, even if a different gateway permits the destination', async () => {
  const config = serverConfiguration(`${gateway},${other}`, JSON.stringify({ [other]: patterns }))
  expect(allowed(config, child)).toBe(false)
  expect(allowed(config, child, other)).toBe(true)
  expect(allowed(config, other)).toBe(false)
  expect(isAllowedAccount(config, { server: other })).toBe(true)
  expect(isAllowedAccount(config, { server: child })).toBe(false)
  reply(child)
  await expect(finishLogin(gateway, flow, config)).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledOnce()
})

it.each([
  'null', '[]', '{} invalid', JSON.stringify({ [child]: [gateway] }),
  JSON.stringify({ [gateway]: child }), JSON.stringify({ [gateway]: [null] }),
  JSON.stringify({ [gateway]: [child], [gateway + '/']: [child] }),
])('rejects invalid gateway configuration: %s', value => {
  expect(() => serverConfiguration(gateway, value)).toThrow()
})

it.each([
  'https://cloud?*.example.org', 'https://cloud1.ex?mple.org',
  'https://cloud?.example.org/next?cloud', 'https://cloud?.example.org:84?3',
  'https://cloud?.example.org?query', 'https://cloud?.example.org#fragment',
  'https://user@cloud?.example.org', 'https://cloud?.example.org/\\evil',
  'http://cloud?.example.org', 'http://cloud1.example.org', 'https://cloud?',
])('rejects invalid grant: %s', value => {
  expect(() => configFor([value])).toThrow()
})

it.each(['next.cloud', 'next*cloud'])('normalizes hostname and preserves literal path and port: %s', path => {
  const config = configFor([`https://CLOUD?.EXAMPLE.ORG:8443/${path}/`])
  expect(allowed(config, `https://cloud1.example.org:8443/${path}`)).toBe(true)
  expect(allowed(config, 'https://cloud1.example.org:8443/nextXcloud')).toBe(false)
  expect(allowed(config, `https://cloud1.example.org/${path}`)).toBe(false)
})

it('reuses compiled expressions for authorization and database queries', () => {
  const config = serverConfiguration(`${gateway},${other}`, JSON.stringify({ [gateway]: [pattern], [other]: [pattern] }))
  const grant = config.grantedServers[gateway][0]
  expect(grant).toBeInstanceOf(RegExp)
  expect(config.grantedServers[other][0]).toBe(grant)
  expect(config.connectionServers).toEqual([gateway, other, grant])
  expect(matchesQuery(child)).toBe(true)
  expect(matchesQuery('https://cloud10.example.org/nextcloud')).toBe(true)
  expect(matchesQuery(child + '\n')).toBe(false)
  expect(() => serverConfiguration('https://cloud?.example.org')).toThrow()
})
