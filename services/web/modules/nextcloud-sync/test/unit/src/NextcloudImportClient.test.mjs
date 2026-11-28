import { afterEach, expect, it, vi } from 'vitest'
import { NextcloudImportClient } from '../../../app/src/NextcloudImportClient.mjs'

vi.mock('@overleaf/settings', () => ({ default: {
  apis: {
    nextcloudSync: { url: 'http://nextcloud-sync' },
    web: { user: 'web', pass: 'test' },
  },
  maxUploadSize: 1024,
  maxEntitiesPerProject: 20,
} }))

const account = { userId: 'user', linkId: 'link', credentialId: 'credential' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('passes only the remaining import budget to each internal request', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const fetch = vi.fn(async () => Response.json(null))
  vi.stubGlobal('fetch', fetch)
  const client = new NextcloudImportClient(account, 2000)
  await client.stat('Paper')
  now.mockReturnValue(1700)
  await client.listing('Paper')
  expect(fetch.mock.calls.map(([, options]) => JSON.parse(options.body).timeout)).toEqual([1000, 300])
  now.mockReturnValue(2000)
  await expect(client.stat('Paper')).rejects.toMatchObject({ code: 'timeout' })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('normalizes timeouts before receiving the response headers', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('Deadline', 'TimeoutError')))
  const client = new NextcloudImportClient(account, Date.now() + 1000)
  await expect(client.stat('Paper')).rejects.toMatchObject({ code: 'timeout' })
})

it('normalizes a timeout during JSON or binary response reading', async () => {
  const error = new DOMException('Deadline', 'AbortError')
  const client = new NextcloudImportClient(account, Date.now() + 1000)
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => { throw error },
    body: new ReadableStream({ start(controller) { controller.error(error) } }),
  })))
  await expect(client.stat('Paper')).rejects.toMatchObject({ code: 'timeout' })
  await expect(client.download('Paper/main.tex', { size: 1 })).rejects.toMatchObject({ code: 'timeout' })
})

it('preserves HTTP 423 from the private import service', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ davStatus: 423 }, { status: 502 })))
  const client = new NextcloudImportClient(account, Date.now() + 1000)
  await expect(client.download('Paper/main.tex', { size: 1 })).rejects.toMatchObject({ status: 423 })
})
