import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ids = { userId: 'u', projectId: 'p', sessionId: 's' }

describe('LivePreviewRouter', function () {
  let manager, enabled, server, base, openRequests

  async function start() {
    const { createLivePreviewRouter } =
      await import('../../../app/js/live-preview/LivePreviewRouter.mjs')
    const app = express()
    app.use(
      '/live-preview',
      createLivePreviewRouter({
        getManager: async () => manager,
        isEnabled: () => enabled,
      })
    )
    await new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    server.on('connection', socket => openRequests.add(socket))
    base = `http://127.0.0.1:${server.address().port}/live-preview`
  }

  const rpc = (op, args, raw) =>
    fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw ?? JSON.stringify({ op, args }),
    })

  beforeEach(async function () {
    openRequests = new Set()
    enabled = true
    manager = {
      renderPreview: vi.fn().mockResolvedValue({ png: Buffer.from('png') }),
      closePreview: vi.fn().mockResolvedValue(undefined),
      admitFiles: vi.fn().mockResolvedValue({ reservation: 'r' }),
      checkSession: vi.fn().mockResolvedValue({ ok: 1 }),
      putFiles: vi.fn().mockResolvedValue({}),
      applyEdits: vi.fn().mockResolvedValue({}),
      refreshAux: vi.fn().mockResolvedValue({}),
      getPage: vi.fn().mockResolvedValue({}),
      getPageMeta: vi.fn().mockResolvedValue({}),
      cancelRequest: vi.fn().mockResolvedValue({}),
      inverse: vi.fn().mockResolvedValue({}),
      forward: vi.fn().mockResolvedValue({}),
      prepare: vi.fn().mockResolvedValue({}),
      closeSession: vi.fn().mockResolvedValue({}),
      subscribe: vi.fn(),
      close: vi.fn(),
      reapOrphans: vi.fn(),
    }
    await start()
  })

  afterEach(async function () {
    for (const socket of openRequests) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })

  describe('when live preview is not enabled', function () {
    it('answers 503 disabled and calls nothing', async function () {
      enabled = false
      const res = await rpc('closeSession', { ids })
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ ok: false, code: 'disabled' })
      expect(manager.closeSession).not.toHaveBeenCalled()
      const sub = await fetch(`${base}/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
      expect(sub.status).toBe(503)
      expect(manager.subscribe).not.toHaveBeenCalled()
    })
  })

  describe('POST /rpc', function () {
    it('reports the contract version', async function () {
      const res = await rpc('closeSession', { ids })
      expect(res.headers.get('x-live-preview-contract')).toBe('3')
    })

    it('calls the manager with (ids, payload) and wraps the value', async function () {
      manager.checkSession.mockResolvedValue({ incarnation: 'i' })
      const res = await rpc('checkSession', {
        ids: { ...ids, extra: 'dropped' },
        payload: { reservation: 'r' },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        value: { incarnation: 'i' },
      })
      expect(manager.checkSession).toHaveBeenCalledWith(ids, {
        reservation: 'r',
      })
    })

    it('calls renderPreview and closePreview with the flat object', async function () {
      const args = { ...ids, source: 'x', page: 2 }
      await rpc('renderPreview', args)
      expect(manager.renderPreview).toHaveBeenCalledWith(args)
      await rpc('closePreview', ids)
      expect(manager.closePreview).toHaveBeenCalledWith(ids)
    })

    it('calls closeSession with the ids only', async function () {
      await rpc('closeSession', { ids })
      expect(manager.closeSession).toHaveBeenCalledWith(ids)
    })

    it('answers null for an operation without a result', async function () {
      manager.closePreview.mockResolvedValue(undefined)
      const res = await rpc('closePreview', ids)
      expect(await res.json()).toEqual({ ok: true, value: null })
    })

    it('only runs operations on the allowlist', async function () {
      for (const op of [
        'close',
        'subscribe',
        'reapOrphans',
        'cleanupIdle',
        'constructor',
        '__proto__',
        'toString',
        '',
        42,
        undefined,
      ]) {
        const res = await rpc(op, { ids, payload: {} })
        expect(res.status, String(op)).toBe(400)
        expect(await res.json()).toMatchObject({ ok: false, status: 400 })
      }
      expect(manager.close).not.toHaveBeenCalled()
      expect(manager.reapOrphans).not.toHaveBeenCalled()
      expect(manager.subscribe).not.toHaveBeenCalled()
    })

    it('rejects missing, empty, non-string and oversized ids', async function () {
      const bad = [
        undefined,
        null,
        {},
        { ...ids, userId: '' },
        { ...ids, projectId: 5 },
        { ...ids, sessionId: 'x'.repeat(129) },
        { userId: 'u', projectId: 'p' },
      ]
      for (const candidate of bad) {
        expect(
          (await rpc('getPage', { ids: candidate, payload: {} })).status
        ).toBe(400)
        expect((await rpc('closeSession', { ids: candidate })).status).toBe(400)
        expect((await rpc('closePreview', candidate)).status).toBe(400)
      }
      expect(manager.getPage).not.toHaveBeenCalled()
      expect(manager.closeSession).not.toHaveBeenCalled()
      expect(manager.closePreview).not.toHaveBeenCalled()
    })

    it('requires an object payload for payload operations', async function () {
      for (const payload of [undefined, null, 'x', 5, [1]]) {
        expect((await rpc('applyEdits', { ids, payload })).status).toBe(400)
      }
      expect(manager.applyEdits).not.toHaveBeenCalled()
    })

    it('validates the source and page of renderPreview', async function () {
      for (const extra of [
        { source: 5, page: 0 },
        { source: 'x', page: -1 },
        { source: 'x', page: 1.5 },
        { source: 'x', page: 100_001 },
        { source: 'x'.repeat(1_000_001), page: 0 },
      ]) {
        expect((await rpc('renderPreview', { ...ids, ...extra })).status).toBe(
          400
        )
      }
      expect(manager.renderPreview).not.toHaveBeenCalled()
    })

    it('rejects a body that is not JSON', async function () {
      const res = await rpc(null, null, '{nope')
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ ok: false, status: 400 })
    })

    it('round-trips Buffers in the request and the reply', async function () {
      const bytes = Buffer.from([0, 1, 2, 253, 254, 255])
      manager.putFiles.mockImplementation(async (_ids, payload) => ({
        echoed: payload.files[0].content,
        nested: [{ bytes: payload.files[0].content }],
      }))
      const res = await rpc('putFiles', {
        ids,
        payload: {
          files: [
            { path: 'a.bin', content: { $b64: bytes.toString('base64') } },
          ],
        },
      })
      const received = manager.putFiles.mock.calls[0][1].files[0].content
      expect(Buffer.isBuffer(received)).toBe(true)
      expect(received.equals(bytes)).toBe(true)
      expect(await res.json()).toEqual({
        ok: true,
        value: {
          echoed: { $b64: bytes.toString('base64') },
          nested: [{ bytes: { $b64: bytes.toString('base64') } }],
        },
      })
    })

    it('accepts a body above the default JSON limit', async function () {
      const content = Buffer.alloc(30 * 1024 * 1024, 7)
      const res = await rpc('putFiles', {
        ids,
        payload: {
          files: [{ path: 'a', content: { $b64: content.toString('base64') } }],
        },
      })
      expect(res.status).toBe(200)
      expect(manager.putFiles.mock.calls[0][1].files[0].content.length).toBe(
        content.length
      )
    })

    it('keeps status, code, message and extra of a manager error', async function () {
      manager.admitFiles.mockRejectedValue(
        Object.assign(new Error('Too busy'), {
          status: 429,
          code: 'capacity',
          extra: { retryAfter: 7, limit: 4 },
        })
      )
      const res = await rpc('admitFiles', { ids, payload: {} })
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({
        ok: false,
        status: 429,
        error: 'Too busy',
        code: 'capacity',
        extra: { retryAfter: 7, limit: 4 },
      })
    })

    it('answers 500 for an error without a status', async function () {
      manager.getPage.mockRejectedValue(new Error('boom'))
      const res = await rpc('getPage', { ids, payload: {} })
      expect(res.status).toBe(500)
      expect(await res.json()).toMatchObject({
        ok: false,
        status: 500,
        error: 'boom',
      })
    })

    it('cancels the page walk when the client aborts getPage', async function () {
      manager.getPage.mockReturnValue(new Promise(() => {}))
      const controller = new AbortController()
      const request = fetch(`${base}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: 'getPage',
          args: { ids, payload: { page: 0, requestId: 'req-1' } },
        }),
        signal: controller.signal,
      }).catch(() => {})
      await vi.waitFor(() => expect(manager.getPage).toHaveBeenCalled())
      controller.abort()
      await request
      await vi.waitFor(() =>
        expect(manager.cancelRequest).toHaveBeenCalledWith(ids, {
          requestId: 'req-1',
        })
      )
    })

    it('does not cancel a getPage that finished', async function () {
      const res = await rpc('getPage', {
        ids,
        payload: { page: 0, requestId: 'req-2' },
      })
      await res.json()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(manager.cancelRequest).not.toHaveBeenCalled()
    })
  })

  describe('POST /subscribe', function () {
    const subscribe = (body, signal) =>
      fetch(`${base}/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })

    async function readLines(response, count) {
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (text.split('\n').filter(Boolean).length < count) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
      reader.releaseLock()
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    }

    it('answers {ok:true} and then one line per event, replayed events first', async function () {
      const unsubscribe = vi.fn()
      let emit
      manager.subscribe.mockImplementation(async (_ids, onEvent) => {
        emit = onEvent
        onEvent({ event: 'ready', data: { replayed: true } })
        return unsubscribe
      })
      const controller = new AbortController()
      const res = await subscribe(
        { ids: { ...ids, extra: 1 } },
        controller.signal
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/x-ndjson')
      expect(res.headers.get('x-live-preview-contract')).toBe('3')
      expect(manager.subscribe).toHaveBeenCalledWith(ids, expect.any(Function))
      emit({ event: 'state', data: { bytes: Buffer.from('ab') } })
      const lines = await readLines(res, 3)
      expect(lines).toEqual([
        { ok: true },
        { event: 'ready', data: { replayed: true } },
        { event: 'state', data: { bytes: { $b64: 'YWI=' } } },
      ])
      controller.abort()
    })

    it('unsubscribes when the client disconnects', async function () {
      const unsubscribe = vi.fn()
      manager.subscribe.mockResolvedValue(unsubscribe)
      const controller = new AbortController()
      const res = await subscribe({ ids }, controller.signal)
      await readLines(res, 1)
      expect(unsubscribe).not.toHaveBeenCalled()
      controller.abort()
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1))
    })

    it('unsubscribes when the client leaves before the subscription is ready', async function () {
      const unsubscribe = vi.fn()
      let accept
      manager.subscribe.mockImplementation(
        () => new Promise(resolve => (accept = resolve))
      )
      const controller = new AbortController()
      const request = subscribe({ ids }, controller.signal).catch(() => {})
      await vi.waitFor(() => expect(manager.subscribe).toHaveBeenCalled())
      controller.abort()
      await request
      await new Promise(resolve => setTimeout(resolve, 20))
      accept(unsubscribe)
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1))
    })

    it('stops delivering events after the client left', async function () {
      let emit
      manager.subscribe.mockImplementation(async (_ids, onEvent) => {
        emit = onEvent
        return () => {}
      })
      const controller = new AbortController()
      const res = await subscribe({ ids }, controller.signal)
      await readLines(res, 1)
      controller.abort()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(() => emit({ event: 'state', data: {} })).not.toThrow()
    })

    it('answers a refused subscription with the error shape and its status', async function () {
      manager.subscribe.mockRejectedValue(
        Object.assign(new Error('full'), {
          status: 429,
          code: 'user-capacity',
          extra: { retryAfter: 3 },
        })
      )
      const res = await subscribe({ ids })
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({
        ok: false,
        status: 429,
        error: 'full',
        code: 'user-capacity',
        extra: { retryAfter: 3 },
      })
    })

    it('rejects invalid ids', async function () {
      for (const body of [{}, { ids: { userId: 'u' } }, { ids: 'x' }]) {
        expect((await subscribe(body)).status).toBe(400)
      }
      expect(manager.subscribe).not.toHaveBeenCalled()
    })
  })
})
