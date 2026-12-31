import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@overleaf/settings', () => ({
  default: { apis: { clsi: { url: 'http://clsi.test:3013' } } },
}))
vi.mock('@overleaf/logger', () => ({
  default: { warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import * as client from '../../../app/src/LivePreviewClsiClient.mjs'

const ids = { userId: 'u', projectId: 'p', sessionId: 's' }

const jsonResponse = (body, { status = 200, contract = '3' } = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(contract ? { 'X-Live-Preview-Contract': contract } : {}),
    },
  })

// A streaming response whose controller the test drives.
function streamResponse({ status = 200, contract = '3' } = {}) {
  let controller
  const body = new ReadableStream({
    start(c) {
      controller = c
    },
  })
  const encoder = new TextEncoder()
  return {
    response: new Response(body, {
      status,
      headers: {
        'Content-Type': 'application/x-ndjson',
        ...(contract ? { 'X-Live-Preview-Contract': contract } : {}),
      },
    }),
    write: text => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
    fail: error => controller.error(error),
  }
}

const rejection = promise =>
  promise.then(
    () => {
      throw new Error('expected a rejection')
    },
    error => error
  )
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('LivePreviewClsiClient', () => {
  let fetchMock
  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('exports contract version 3', () => {
    expect(client.contractVersion).toBe(3)
  })

  describe('rpc', () => {
    it('posts {op, args} to clsi and returns the value', async () => {
      fetchMock.mockImplementation(() =>
        jsonResponse({ ok: true, value: { a: 1 } })
      )
      const value = await client.checkSession(ids, { reservation: 'r' })
      expect(value).toEqual({ a: 1 })
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('http://clsi.test:3013/live-preview/rpc')
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual({
        op: 'checkSession',
        args: { ids, payload: { reservation: 'r' } },
      })
    })

    it('uses the flat argument shape for render and close', async () => {
      fetchMock.mockImplementation(() =>
        jsonResponse({ ok: true, value: null })
      )
      await client.renderPreview({ ...ids, source: 'x', page: 0 })
      await client.closePreview(ids)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        op: 'renderPreview',
        args: { ...ids, source: 'x', page: 0 },
      })
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        op: 'closePreview',
        args: ids,
      })
    })

    it('sends an empty payload for admitFiles and only the ids for closeSession', async () => {
      fetchMock.mockImplementation(() =>
        jsonResponse({ ok: true, value: null })
      )
      await client.admitFiles(ids)
      await client.closeSession(ids)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).args).toEqual({
        ids,
        payload: {},
      })
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).args).toEqual({ ids })
    })

    it('encodes Buffers in requests and decodes them in replies', async () => {
      const bytes = Buffer.from([0, 1, 2, 255])
      fetchMock.mockImplementation(async () =>
        jsonResponse({
          ok: true,
          value: {
            bytes: { $b64: bytes.toString('base64') },
            mime: 'image/png',
          },
        })
      )
      const result = await client.putFiles(ids, {
        files: [{ path: 'a.png', content: bytes }],
      })
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).args.payload).toEqual({
        files: [{ path: 'a.png', content: { $b64: bytes.toString('base64') } }],
      })
      expect(Buffer.isBuffer(result.bytes)).toBe(true)
      expect(result.bytes.equals(bytes)).toBe(true)
      expect(result.mime).toBe('image/png')
    })

    it('rebuilds errors with status, code, message and extra', async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse(
          {
            ok: false,
            status: 429,
            error: 'Too busy',
            code: 'capacity',
            extra: { retryAfter: 7 },
          },
          { status: 429 }
        )
      )
      const error = await client.getPage(ids, { page: 0 }).catch(e => e)
      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({
        message: 'Too busy',
        status: 429,
        code: 'capacity',
        extra: { retryAfter: 7 },
      })
    })

    it('reports an unreachable clsi as 503', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'))
      expect(await rejection(client.getPage(ids, {}))).toMatchObject({
        status: 503,
      })
    })

    it('reports a reply that is not JSON as 503', async () => {
      fetchMock.mockImplementation(
        async () =>
          new Response('<html>', {
            status: 502,
            headers: { 'X-Live-Preview-Contract': '3' },
          })
      )
      expect(await rejection(client.getPage(ids, {}))).toMatchObject({
        status: 503,
      })
    })

    it('refuses a clsi without the contract header or with an older version', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ ok: true, value: 1 }, { contract: null })
      )
      expect(await rejection(client.getPage(ids, {}))).toMatchObject({
        status: 503,
        code: 'clsi-incompatible',
      })
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ ok: true, value: 1 }, { contract: '2' })
      )
      expect(await rejection(client.getPage(ids, {}))).toMatchObject({
        code: 'clsi-incompatible',
      })
    })

    it('keeps the error of a clsi where live preview is disabled', async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse(
          { ok: false, status: 503, error: 'not enabled', code: 'disabled' },
          { status: 503 }
        )
      )
      expect(await rejection(client.getPage(ids, {}))).toMatchObject({
        status: 503,
        code: 'disabled',
      })
    })

    it('times out with 504 and aborts the request', async () => {
      vi.useFakeTimers()
      let signal
      fetchMock.mockImplementation((url, init) => {
        signal = init.signal
        return new Promise((resolve, reject) =>
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        )
      })
      const result = client.getPage(ids, {}).catch(e => e)
      await vi.advanceTimersByTimeAsync(94_000)
      expect(signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await result).toMatchObject({ status: 504 })
      expect(signal.aborted).toBe(true)
    })

    it('uses the short timeout for cancelRequest and the long one for putFiles', async () => {
      vi.useFakeTimers()
      fetchMock.mockImplementation(
        (url, init) =>
          new Promise((resolve, reject) =>
            init.signal.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          )
      )
      const cancel = client.cancelRequest(ids, { requestId: 'r' }).catch(e => e)
      const put = client.putFiles(ids, { files: [] }).catch(e => e)
      await vi.advanceTimersByTimeAsync(5001)
      expect(await cancel).toMatchObject({ status: 504 })
      await vi.advanceTimersByTimeAsync(100_000)
      expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await put).toMatchObject({ status: 504 })
    })
  })

  describe('subscribe', () => {
    it('posts the ids, resolves after the acceptance line and delivers events', async () => {
      const stream = streamResponse()
      fetchMock.mockResolvedValue(stream.response)
      const events = []
      const pending = client.subscribe(ids, e => events.push(e))
      stream.write('{"ok":true}\n{"event":"ready","data":{"a":1}}\n')
      const unsubscribe = await pending
      await tick()
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe('http://clsi.test:3013/live-preview/subscribe')
      expect(JSON.parse(init.body)).toEqual({ ids })
      expect(events).toEqual([{ event: 'ready', data: { a: 1 } }])
      unsubscribe()
    })

    it('reassembles lines split across chunks and skips keep-alive lines', async () => {
      const stream = streamResponse()
      fetchMock.mockResolvedValue(stream.response)
      const events = []
      const pending = client.subscribe(ids, e => events.push(e))
      stream.write('{"ok":tr')
      stream.write('ue}\n\n{"event":"state","da')
      stream.write('ta":{"n":1}}\n\n{"event":"state","data":{"n":2}}\n')
      await pending
      await tick()
      expect(events.map(e => e.data.n)).toEqual([1, 2])
    })

    it('rejects with the rebuilt error when clsi refuses the subscription', async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse(
          {
            ok: false,
            status: 429,
            error: 'full',
            code: 'capacity',
            extra: { retryAfter: 3 },
          },
          { status: 429 }
        )
      )
      expect(await rejection(client.subscribe(ids, () => {}))).toMatchObject({
        status: 429,
        code: 'capacity',
        extra: { retryAfter: 3 },
      })
    })

    it('rejects with 503 when clsi cannot be reached', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'))
      expect(await rejection(client.subscribe(ids, () => {}))).toMatchObject({
        status: 503,
      })
    })

    it('reports a stream that ends as closed {reason: clsi-lost}', async () => {
      const stream = streamResponse()
      fetchMock.mockResolvedValue(stream.response)
      const events = []
      const pending = client.subscribe(ids, e => events.push(e))
      stream.write('{"ok":true}\n')
      await pending
      stream.end()
      await tick()
      expect(events).toEqual([
        { event: 'closed', data: { reason: 'clsi-lost' } },
      ])
    })

    it('reports a stream that errors as closed {reason: clsi-lost}, once', async () => {
      const stream = streamResponse()
      fetchMock.mockResolvedValue(stream.response)
      const events = []
      const pending = client.subscribe(ids, e => events.push(e))
      stream.write('{"ok":true}\n')
      await pending
      stream.fail(new TypeError('terminated'))
      await tick()
      expect(events).toEqual([
        { event: 'closed', data: { reason: 'clsi-lost' } },
      ])
    })

    it('unsubscribe aborts the request and reports nothing', async () => {
      const stream = streamResponse()
      let signal
      fetchMock.mockImplementation((url, init) => {
        signal = init.signal
        return Promise.resolve(stream.response)
      })
      const events = []
      const pending = client.subscribe(ids, e => events.push(e))
      stream.write('{"ok":true}\n')
      const unsubscribe = await pending
      unsubscribe()
      expect(signal.aborted).toBe(true)
      await tick()
      expect(events).toEqual([])
    })

    it('times out when no acceptance line arrives', async () => {
      vi.useFakeTimers()
      fetchMock.mockImplementation(
        (url, init) =>
          new Promise((resolve, reject) =>
            init.signal.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          )
      )
      const result = client.subscribe(ids, () => {}).catch(e => e)
      await vi.advanceTimersByTimeAsync(30_001)
      expect(await result).toMatchObject({ status: 504 })
    })

    it('refuses a clsi with an older contract', async () => {
      const stream = streamResponse({ contract: '2' })
      fetchMock.mockResolvedValue(stream.response)
      expect(await rejection(client.subscribe(ids, () => {}))).toMatchObject({
        code: 'clsi-incompatible',
      })
    })
  })
})
