import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  putFiles: vi.fn(),
  applyEdits: vi.fn(),
  getPage: vi.fn(),
  getPageMeta: vi.fn(),
  cancelRequest: vi.fn(),
  cancelEnabled: true,
  inverse: vi.fn(),
  forward: vi.fn(),
  prepare: vi.fn(),
  closeSession: vi.fn(),
  getUser: vi.fn(),
  getProject: vi.fn(),
  flush: vi.fn(),
  getAllDocs: vi.fn(),
  getAllFiles: vi.fn(),
  fetchStream: vi.fn(),
  refreshAux: vi.fn(),
  getOutputFileStream: vi.fn(),
  admitFilesFn: vi.fn(),
  checkSessionFn: vi.fn(),
  admitFiles: undefined,
  checkSession: undefined,
  contractVersion: 2,
  settings: {},
}))
vi.mock('../../../app/src/LivePreviewClsiClient.mjs', () => ({
  // getters: tests make the clsi client look old by clearing these
  get contractVersion() {
    return mocks.contractVersion
  },
  get admitFiles() {
    return mocks.admitFiles
  },
  get checkSession() {
    return mocks.checkSession
  },
  subscribe: mocks.subscribe,
  putFiles: mocks.putFiles,
  applyEdits: mocks.applyEdits,
  refreshAux: mocks.refreshAux,
  getPage: mocks.getPage,
  getPageMeta: mocks.getPageMeta,
  // optional on older clsi versions
  get cancelRequest() {
    return mocks.cancelEnabled ? mocks.cancelRequest : undefined
  },
  inverse: mocks.inverse,
  forward: mocks.forward,
  prepare: mocks.prepare,
  closeSession: mocks.closeSession,
}))
vi.mock(
  '../../../../../app/src/Features/Authentication/SessionManager.mjs',
  () => ({
    default: { getLoggedInUserId: mocks.getUser },
  })
)
vi.mock('../../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: { promises: { getProject: mocks.getProject } },
}))
vi.mock(
  '../../../../../app/src/Features/Project/ProjectEntityHandler.mjs',
  () => ({
    default: {
      promises: {
        getAllDocs: mocks.getAllDocs,
        getAllFiles: mocks.getAllFiles,
      },
    },
  })
)
vi.mock(
  '../../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs',
  () => ({
    default: { promises: { flushProjectToMongo: mocks.flush } },
  })
)
vi.mock('../../../../../app/src/Features/History/HistoryManager.mjs', () => ({
  default: {
    getFilestoreBlobURL: (h, hash) => `http://filestore/${h}/${hash}`,
  },
}))
vi.mock('../../../../../app/src/Features/Compile/ClsiManager.mjs', () => ({
  default: { promises: { getOutputFileStream: mocks.getOutputFileStream } },
}))
vi.mock('@overleaf/settings', () => ({ default: mocks.settings }))
vi.mock('@overleaf/fetch-utils', () => ({ fetchStream: mocks.fetchStream }))
vi.mock('@overleaf/logger', () => ({
  default: { warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
import controller from '../../../app/src/LivePreviewStreamController.mjs'

const sessionId = 'c116ee89-e197-4c90-bc4c-f0f8a88fc631'
const mib = 1024 * 1024
const buildId = '19a2b3c4d5e-0123456789abcdef'
const stream = text => Readable.from([Buffer.from(text)])
const smallProject = () => {
  mocks.getProject.mockResolvedValue({
    rootDoc_id: 'd1',
    overleaf: { history: { id: 'h' } },
  })
  mocks.getAllDocs.mockResolvedValue({
    '/main.tex': { _id: 'd1', lines: ['a'] },
  })
  mocks.getAllFiles.mockResolvedValue({})
  mocks.putFiles.mockResolvedValue({ sequence: 1, incarnation: 'inc-1' })
}

function makeRes() {
  const res = new EventEmitter()
  res.headers = {}
  res.written = []
  res.status = vi.fn(code => ((res.statusCode = code), res))
  res.set = vi.fn((k, v) => {
    if (typeof k === 'object') Object.assign(res.headers, k)
    else res.headers[k] = v
    return res
  })
  res.sendStatus = vi.fn(code => ((res.statusCode = code), res))
  res.json = vi.fn(body => ((res.body = body), res))
  res.write = vi.fn(chunk => res.written.push(String(chunk)))
  res.flushHeaders = vi.fn()
  res.end = vi.fn(body => (res.endBody = body))
  return res
}

describe('LivePreviewStreamController', () => {
  let req, res, next
  beforeEach(() => {
    vi.clearAllMocks()
    controller._resetForTests()
    delete mocks.settings.disablePerUserCompiles
    mocks.contractVersion = 2
    mocks.cancelEnabled = true
    mocks.cancelRequest.mockResolvedValue({ cancelled: true })
    mocks.admitFiles = mocks.admitFilesFn
    mocks.checkSession = mocks.checkSessionFn
    mocks.admitFiles.mockResolvedValue({
      reservation: 'res-1',
      admittedSequence: 4,
      incarnation: 'inc-1',
    })
    mocks.checkSession.mockResolvedValue({ ready: true, incarnation: 'inc-1' })
    process.env.OVERLEAF_TEXPRESSO_IMAGE = 'img'
    req = Object.assign(new EventEmitter(), {
      params: { Project_id: 'proj', sessionId },
      session: {},
      query: {},
      body: {},
    })
    res = makeRes()
    next = vi.fn()
    mocks.getUser.mockReturnValue('user')
  })

  it('404 when disabled, 400 for a bad session id', async () => {
    delete process.env.OVERLEAF_TEXPRESSO_IMAGE
    await controller.page(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(404)
    process.env.OVERLEAF_TEXPRESSO_IMAGE = 'img'
    req.params.sessionId = 'nope'
    await controller.events(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(400)
  })

  it('streams events as SSE with proxy-safe headers, heartbeats and cleans up', async () => {
    vi.useFakeTimers()
    const unsubscribe = vi.fn()
    let push
    mocks.subscribe.mockImplementation(async (ids, cb) => {
      push = cb
      cb({ event: 'ready', data: { svg: true } })
      return unsubscribe
    })
    await controller.events(req, res, next)
    expect(mocks.subscribe).toHaveBeenCalledWith(
      { userId: 'user', projectId: 'proj', sessionId },
      expect.any(Function)
    )
    expect(res.headers['Content-Type']).toMatch(/^text\/event-stream/)
    expect(res.headers['X-Accel-Buffering']).toBe('no')
    expect(res.headers['Cache-Control']).toMatch(/no-cache/)
    push({
      event: 'state',
      data: { revision: 1, sequence: 1, pageCount: 2, complete: false },
    })
    expect(res.written.join('')).toContain(
      'event: ready\ndata: {"svg":true,"limits":{"requestBytes":11324620}}\n\n'
    )
    expect(res.written.join('')).toContain('event: state\ndata: {"revision":1')
    vi.advanceTimersByTime(15_000)
    expect(res.written.at(-1)).toBe(': hb\n\n')
    req.emit('close')
    expect(unsubscribe).toHaveBeenCalled()
    vi.advanceTimersByTime(60_000)
    expect(res.written.filter(c => c === ': hb\n\n')).toHaveLength(1)
    vi.useRealTimers()
  })

  it('ends the stream after a closed event', async () => {
    const unsubscribe = vi.fn()
    mocks.subscribe.mockImplementation(async (ids, cb) => {
      cb({ event: 'closed', data: { reason: 'idle' } })
      return unsubscribe
    })
    await controller.events(req, res, next)
    expect(res.end).toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it.each([
    ['capacity', 30],
    ['user-capacity', 30],
    ['start-rate-limited', 12],
  ])(
    'reports %s on the event stream as a 200 stream with one closed event',
    async (code, retryAfter) => {
      mocks.subscribe.mockRejectedValue(
        Object.assign(new Error('refused'), {
          status: 429,
          code,
          retryAfter,
          extra: { retryAfter },
        })
      )
      await controller.events(req, res, next)
      expect(res.statusCode).toBe(200)
      expect(res.headers['Content-Type']).toMatch(/^text\/event-stream/)
      expect(res.written.join('')).toBe(
        `event: closed\ndata: ${JSON.stringify({ reason: 'limit', code, retryAfter, message: 'refused' })}\n\n`
      )
      expect(res.end).toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled()
    }
  )

  it('reads retryAfter from extra for the closed event when the top-level property is gone', async () => {
    mocks.subscribe.mockRejectedValue(
      Object.assign(new Error('refused'), {
        status: 429,
        code: 'start-rate-limited',
        extra: { retryAfter: 12 },
      })
    )
    await controller.events(req, res, next)
    expect(res.written.join('')).toBe(
      `event: closed\ndata: ${JSON.stringify({ reason: 'limit', code: 'start-rate-limited', retryAfter: 12, message: 'refused' })}\n\n`
    )
  })

  it('sets Retry-After on PUT /files from extra alone', async () => {
    mocks.admitFiles.mockRejectedValue(
      Object.assign(new Error('slow down'), {
        status: 429,
        code: 'start-rate-limited',
        extra: { retryAfter: 7 },
      })
    )
    await controller.putFiles(req, res, next)
    expect(res.statusCode).toBe(429)
    expect(res.headers['Retry-After']).toBe('7')
    expect(res.body.retryAfter).toBe(7)
  })

  it('keeps other event stream refusals as plain HTTP errors', async () => {
    mocks.subscribe.mockRejectedValue(
      Object.assign(new Error('too many'), {
        status: 429,
        code: 'too-many-subscribers',
      })
    )
    await controller.events(req, res, next)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(res.body.code).toBe('too-many-subscribers')
    expect(res.written).toEqual([])
  })

  it('answers a start rate limit on PUT /files as 429 before any project data is read', async () => {
    mocks.admitFiles.mockRejectedValue(
      Object.assign(new Error('slow down'), {
        status: 429,
        code: 'start-rate-limited',
        retryAfter: 7,
      })
    )
    await controller.putFiles(req, res, next)
    expect(res.statusCode).toBe(429)
    expect(res.body.code).toBe('start-rate-limited')
    expect(res.headers['Retry-After']).toBe('7')
    expect(mocks.getProject).not.toHaveBeenCalled()
  })

  it('PUT /files gathers docs (with unsaved edits flushed), binaries and the root doc', async () => {
    mocks.getProject.mockResolvedValue({
      rootDoc_id: 'd1',
      overleaf: { history: { id: 'h' } },
    })
    mocks.getAllDocs.mockResolvedValue({
      '/main.tex': { _id: 'd1', lines: ['a', 'b'] },
      '/sub/x.tex': { _id: 'd2', lines: ['c'] },
    })
    mocks.getAllFiles.mockResolvedValue({ '/img/f.png': { hash: 'abc' } })
    mocks.fetchStream.mockResolvedValue(
      (async function* () {
        yield Buffer.from('PNGDATA')
      })()
    )
    mocks.putFiles.mockResolvedValue({
      sequence: 1,
      root: 'main.tex',
      files: 3,
      need: [],
    })
    await controller.putFiles(req, res, next)
    expect(mocks.flush).toHaveBeenCalledWith('proj')
    const [ids, payload] = mocks.putFiles.mock.calls[0]
    expect(ids.sessionId).toBe(sessionId)
    expect(payload.root).toBe('main.tex')
    expect(payload.files.map(f => [f.path, f.kind])).toEqual([
      ['main.tex', 'doc'],
      ['sub/x.tex', 'doc'],
      ['img/f.png', 'binary'],
    ])
    expect(payload.files[0].content.toString()).toBe('a\nb')
    // doc ids travel with the snapshot (the session tells replaced docs at one path apart); binaries have none
    expect(payload.files.map(f => f.id)).toEqual(['d1', 'd2', undefined])
    expect(mocks.fetchStream).toHaveBeenCalledWith(
      'http://filestore/h/abc',
      expect.anything()
    )
    expect(res.body.sequence).toBe(1)
  })

  it('PUT /files skips oversized binaries', async () => {
    mocks.getProject.mockResolvedValue({
      rootDoc_id: 'd1',
      overleaf: { history: { id: 'h' } },
    })
    mocks.getAllDocs.mockResolvedValue({
      '/main.tex': { _id: 'd1', lines: ['a'] },
    })
    mocks.getAllFiles.mockResolvedValue({ '/big.bin': { hash: 'h1' } })
    mocks.fetchStream.mockResolvedValue(
      (async function* () {
        yield Buffer.alloc(21 * 1024 * 1024)
      })()
    )
    mocks.putFiles.mockResolvedValue({ sequence: 1 })
    await controller.putFiles(req, res, next)
    expect(mocks.putFiles.mock.calls[0][1].files).toHaveLength(1)
    expect(res.body.skipped[0].path).toBe('big.bin')
  })

  it('edits: validates and forwards, maps 409', async () => {
    req.body = {
      doc: 'main.tex',
      baseSeq: 3,
      edits: [{ from: [0, 0], to: [0, 0], text: 'x' }],
    }
    mocks.applyEdits.mockResolvedValue({ sequence: 4 })
    await controller.edits(req, res, next)
    expect(res.body).toEqual({ sequence: 4 })
    mocks.applyEdits.mockRejectedValue(
      Object.assign(new Error('gap'), {
        status: 409,
        code: 'resync',
        extra: { resync: true },
      })
    )
    res = makeRes()
    await controller.edits(req, res, next)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ resync: true })
    )
    res = makeRes()
    req.body = { doc: 'main.tex', baseSeq: 'x', edits: [] }
    await controller.edits(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(400)
  })

  it('page: returns bytes with revision, bounds and links headers (ASCII safe)', async () => {
    req.params.n = '0'
    req.query = { rev: '4', w: '1600', dark: '1' }
    mocks.getPage.mockResolvedValue({
      mime: 'image/svg+xml',
      bytes: Buffer.from('<svg/>'),
      revision: 4,
      bounds: [0, 0, 612, 792],
      links: [{ bounds: [1, 2, 3, 4], uri: 'https://x.org/\u00e9' }],
      pageCount: 3,
      complete: true,
    })
    await controller.page(req, res, next)
    expect(mocks.getPage).toHaveBeenCalledWith(expect.anything(), {
      page: 0,
      rev: 4,
      w: 1600,
      dark: true,
      requestId: expect.any(String),
    })
    expect(res.headers['Content-Type']).toBe('image/svg+xml')
    expect(res.headers['X-TP-Revision']).toBe('4')
    expect(JSON.parse(res.headers['X-TP-Bounds'])).toEqual([0, 0, 612, 792])
    expect(res.headers['X-TP-Links']).toMatch(/^[\x20-\x7e]*$/)
    expect(JSON.parse(res.headers['X-TP-Links'])[0].uri).toBe(
      'https://x.org/\u00e9'
    )
    expect(res.endBody.toString()).toBe('<svg/>')
  })

  it('page: passes discover and have, and answers an unchanged page with etag headers and no body', async () => {
    req.params.n = '1'
    req.query = { rev: '4', w: '800', discover: '1', have: 'abcDEF_-123' }
    mocks.getPage.mockResolvedValue({
      mime: 'image/png',
      bytes: Buffer.alloc(0),
      revision: 5,
      bounds: [0, 0, 612, 792],
      links: [],
      pageCount: 3,
      complete: false,
      etag: 'abcDEF_-123',
      unchanged: true,
    })
    await controller.page(req, res, next)
    expect(mocks.getPage).toHaveBeenCalledWith(expect.anything(), {
      page: 1,
      rev: 4,
      w: 800,
      dark: false,
      discover: true,
      have: 'abcDEF_-123',
      requestId: expect.any(String),
    })
    expect(res.headers['X-TP-Etag']).toBe('abcDEF_-123')
    expect(res.headers['X-TP-Unchanged']).toBe('1')
    expect(res.endBody.length).toBe(0)
    // an etag with odd characters is not passed on
    res = makeRes()
    req.query = { have: 'a b;c' }
    mocks.getPage.mockClear()
    await controller.page(req, res, next)
    expect(mocks.getPage.mock.calls[0][1].have).toBeUndefined()
  })

  it('prepare: validates the caret position and returns the status', async () => {
    req.body = { doc: 'main.tex', line: 4, column: 7, baseSeq: 3 }
    mocks.prepare.mockResolvedValue({ status: 'ready', offset: 99 })
    await controller.prepare(req, res, next)
    expect(mocks.prepare).toHaveBeenCalledWith(expect.anything(), {
      doc: 'main.tex',
      line: 4,
      column: 7,
      baseSeq: 3,
    })
    expect(res.body).toEqual({ status: 'ready', offset: 99 })
    for (const body of [
      { doc: 'main.tex', line: -1, column: 0 },
      { doc: 'main.tex', line: 1 },
      { line: 1, column: 1 },
      { doc: 'main.tex', line: 1, column: 0, baseSeq: 'x' },
    ]) {
      res = makeRes()
      req.body = body
      await controller.prepare(req, res, next)
      expect(res.sendStatus).toHaveBeenCalledWith(400)
    }
    res = makeRes()
    req.body = { doc: 'nope.tex', line: 0, column: 0 }
    mocks.prepare.mockRejectedValue(
      Object.assign(new Error('x'), { status: 404, code: 'no-source' })
    )
    await controller.prepare(req, res, next)
    expect(res.status).toHaveBeenCalledWith(404)
  })

  it('page: rejects bad params and maps stale to 409 with the current revision', async () => {
    req.params.n = '0'
    req.query = { w: '99999' }
    await controller.page(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(400)
    res = makeRes()
    req.query = { rev: '1' }
    mocks.getPage.mockRejectedValue(
      Object.assign(new Error('stale'), {
        status: 409,
        code: 'stale',
        extra: { currentRevision: 2 },
      })
    )
    await controller.page(req, res, next)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ currentRevision: 2 })
    )
  })

  it('inverse, forward and close', async () => {
    req.body = { rev: 1, page: 0, x: 1.5, y: 2 }
    mocks.inverse.mockResolvedValue({ file: 'main.tex', line: 4 })
    await controller.inverse(req, res, next)
    expect(res.body).toEqual({ file: 'main.tex', line: 4 })
    req.body = { page: 0, x: 'a', y: 2 }
    res = makeRes()
    await controller.inverse(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(400)
    req.body = { file: 'main.tex', line: 3, column: 0 }
    mocks.forward.mockResolvedValue({ page: 0, x: 1, y: 2, rects: [] })
    res = makeRes()
    await controller.forward(req, res, next)
    expect(mocks.forward).toHaveBeenCalledWith(expect.anything(), {
      file: 'main.tex',
      line: 3,
      column: 0,
    })
    req.body = { file: 'main.tex', line: 0 }
    res = makeRes()
    await controller.forward(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(400)
    res = makeRes()
    await controller.close(req, res, next)
    expect(mocks.closeSession).toHaveBeenCalled()
    expect(res.sendStatus).toHaveBeenCalledWith(204)
  })

  describe('engine generation', () => {
    it('page: passes gen and sets X-TP-Generation, also on the unchanged path', async () => {
      req.params.n = '0'
      req.query = { gen: '3', have: 'abcDEF_-123' }
      mocks.getPage.mockResolvedValue({
        mime: 'image/png',
        bytes: Buffer.alloc(0),
        revision: 5,
        generation: 3,
        bounds: [0, 0, 1, 1],
        links: [],
        pageCount: 1,
        complete: true,
        etag: 'abcDEF_-123',
        unchanged: true,
      })
      await controller.page(req, res, next)
      expect(mocks.getPage.mock.calls[0][1].gen).toBe(3)
      expect(res.headers['X-TP-Generation']).toBe('3')
      expect(res.headers['X-TP-Unchanged']).toBe('1')
      res = makeRes()
      req.query = { gen: 'x' }
      await controller.page(req, res, next)
      expect(res.sendStatus).toHaveBeenCalledWith(400)
    })

    it('meta: passes gen and sets the header', async () => {
      req.params.n = '0'
      req.query = { gen: '2', rev: '4' }
      mocks.getPageMeta.mockResolvedValue({
        page: 0,
        revision: 4,
        generation: 2,
      })
      await controller.pageMeta(req, res, next)
      expect(mocks.getPageMeta).toHaveBeenCalledWith(expect.anything(), {
        page: 0,
        rev: 4,
        gen: 2,
      })
      expect(res.headers['X-TP-Generation']).toBe('2')
    })

    it('inverse and forward: pass gen from the body and set the header', async () => {
      mocks.inverse.mockResolvedValue({
        file: 'main.tex',
        line: 4,
        generation: 5,
      })
      req.body = { gen: 5, rev: 1, page: 0, x: 1, y: 2 }
      await controller.inverse(req, res, next)
      expect(mocks.inverse).toHaveBeenCalledWith(expect.anything(), {
        rev: 1,
        gen: 5,
        page: 0,
        x: 1,
        y: 2,
      })
      expect(res.headers['X-TP-Generation']).toBe('5')
      mocks.forward.mockResolvedValue({ page: 0, rects: [], generation: 5 })
      req.body = { gen: 5, file: 'main.tex', line: 3 }
      res = makeRes()
      await controller.forward(req, res, next)
      expect(mocks.forward).toHaveBeenCalledWith(expect.anything(), {
        file: 'main.tex',
        line: 3,
        column: undefined,
        gen: 5,
      })
      expect(res.headers['X-TP-Generation']).toBe('5')
      for (const call of [controller.inverse, controller.forward]) {
        res = makeRes()
        req.body = { gen: 'a', file: 'main.tex', line: 3, page: 0, x: 1, y: 2 }
        await call(req, res, next)
        expect(res.sendStatus).toHaveBeenCalledWith(400)
      }
    })

    it('409 stale carries the current generation', async () => {
      req.params.n = '0'
      req.query = { gen: '1' }
      mocks.getPage.mockRejectedValue(
        Object.assign(new Error('stale'), {
          status: 409,
          code: 'stale',
          extra: { currentRevision: 7, generation: 2 },
        })
      )
      await controller.page(req, res, next)
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({
        code: 'stale',
        currentRevision: 7,
        generation: 2,
      })
    })
  })

  describe('PUT /files admission', () => {
    const bigProject = (count, chunksPerFile = 10) => {
      mocks.getProject.mockResolvedValue({
        rootDoc_id: 'd1',
        overleaf: { history: { id: 'h' } },
      })
      mocks.getAllDocs.mockResolvedValue({
        '/main.tex': { _id: 'd1', lines: ['a'] },
      })
      mocks.getAllFiles.mockResolvedValue(
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `/f${String(i).padStart(2, '0')}.bin`,
            { hash: `h${i}` },
          ])
        )
      )
    }

    it('keeps the peak of retained and in-flight bytes within the budget for an over-limit project', async () => {
      bigProject(30)
      let produced = 0
      let aborted = 0
      mocks.fetchStream.mockImplementation(async () => {
        const gen = (async function* () {
          for (let i = 0; i < 10; i++) {
            produced += mib
            yield Buffer.alloc(mib)
            await new Promise(r => setImmediate(r))
          }
        })()
        gen.destroy = () => aborted++
        return gen
      })
      mocks.putFiles.mockResolvedValue({ sequence: 1 })
      const { peakBytes, files, skipped } =
        await controller._collectProjectFiles('proj')
      expect(peakBytes).toBeLessThanOrEqual(50 * mib)
      const retained = files.reduce((n, f) => n + f.content.length, 0)
      expect(retained).toBeLessThanOrEqual(50 * mib)
      expect(files.length).toBeLessThanOrEqual(1 + 5) // 10 MiB each
      expect(skipped.length).toBeGreaterThan(20)
      // downloads were cut short: well below the 30 x 10 MiB of the whole project was ever produced (rejected
      // downloads hand their reservation back, so more is read than is retained, but never everything)
      expect(produced).toBeLessThan(200 * mib)
      expect(aborted).toBeGreaterThan(0)
    })

    it('stops queuing files past the count limit before fetching them', async () => {
      bigProject(520)
      mocks.fetchStream.mockImplementation(async () =>
        (async function* () {
          yield Buffer.from('x')
        })()
      )
      const { files, skipped } = await controller._collectProjectFiles('proj')
      expect(files.length).toBe(500)
      expect(mocks.fetchStream).toHaveBeenCalledTimes(499)
      expect(skipped.every(s => s.reason === 'project-too-large')).toBe(true)
    })

    it('reserves the session before collecting and applies the result to that reservation', async () => {
      const order = []
      mocks.admitFiles.mockImplementation(
        async () => (
          order.push('admit'),
          { reservation: 'g7', admittedSequence: 0, incarnation: 'inc-1' }
        )
      )
      mocks.getProject.mockImplementation(
        async () => (
          order.push('collect'),
          { rootDoc_id: 'd1', overleaf: { history: { id: 'h' } } }
        )
      )
      mocks.getAllDocs.mockResolvedValue({
        '/main.tex': { _id: 'd1', lines: ['a'] },
      })
      mocks.getAllFiles.mockResolvedValue({})
      mocks.putFiles.mockResolvedValue({ sequence: 1 })
      await controller.putFiles(req, res, next)
      expect(order).toEqual(['admit', 'collect'])
      expect(mocks.putFiles.mock.calls[0][1].reservation).toBe('g7')
      expect(mocks.putFiles.mock.calls[0][1].admittedSequence).toBe(0)
    })

    it('does not touch project data when the session cannot be admitted', async () => {
      mocks.admitFiles.mockRejectedValue(
        Object.assign(new Error('full'), { status: 429, code: 'capacity' })
      )
      await controller.putFiles(req, res, next)
      expect(res.statusCode).toBe(429)
      expect(mocks.getProject).not.toHaveBeenCalled()
      expect(mocks.flush).not.toHaveBeenCalled()
    })

    it('coalesces concurrent syncs of a session, refuses other sessions and bounds global concurrency', async () => {
      let release
      const gate = new Promise(r => (release = r))
      mocks.getProject.mockImplementation(
        async () => (
          await gate,
          { rootDoc_id: 'd1', overleaf: { history: { id: 'h' } } }
        )
      )
      mocks.getAllDocs.mockResolvedValue({
        '/main.tex': { _id: 'd1', lines: ['a'] },
      })
      mocks.getAllFiles.mockResolvedValue({})
      mocks.putFiles.mockResolvedValue({ sequence: 1 })
      const resB = makeRes()
      const first = controller.putFiles(req, res, next)
      const second = controller.putFiles(req, resB, next)
      const otherSession = Object.assign(new EventEmitter(), {
        params: {
          Project_id: 'proj',
          sessionId: 'a116ee89-e197-4c90-bc4c-f0f8a88fc631',
        },
        session: {},
        query: {},
        body: {},
      })
      const resC = makeRes()
      await controller.putFiles(otherSession, resC, next)
      expect(resC.statusCode).toBe(429)
      expect(resC.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'busy' })
      )
      // a third and fourth project fill the global limit
      const projects = ['p2', 'p3'].map(id =>
        Object.assign(new EventEmitter(), {
          params: { Project_id: id, sessionId },
          session: {},
          query: {},
          body: {},
        })
      )
      const results = projects.map(() => makeRes())
      const running = projects.map((r, i) =>
        controller.putFiles(r, results[i], next)
      )
      await new Promise(r => setTimeout(r, 5))
      release()
      await Promise.all([first, second, ...running])
      expect(mocks.getProject).toHaveBeenCalledTimes(2 /* proj once, p2 once */)
      expect(results[1].statusCode).toBe(429)
      expect(res.body).toEqual(resB.body)
      expect(mocks.putFiles).toHaveBeenCalledTimes(2)
    })

    it('spaces out successive collections of one project', async () => {
      mocks.getProject.mockResolvedValue({
        rootDoc_id: 'd1',
        overleaf: { history: { id: 'h' } },
      })
      mocks.getAllDocs.mockResolvedValue({
        '/main.tex': { _id: 'd1', lines: ['a'] },
      })
      mocks.getAllFiles.mockResolvedValue({})
      mocks.putFiles.mockResolvedValue({ sequence: 1 })
      await controller.putFiles(req, res, next)
      const started = Date.now()
      await controller.putFiles(req, makeRes(), next)
      expect(Date.now() - started).toBeGreaterThanOrEqual(600)
    })
  })

  describe('aux', () => {
    beforeEach(() => {
      req.body = { buildId }
    })

    it('fetches output.bbl and output.aux from CLSI and forwards them base64 encoded', async () => {
      mocks.getOutputFileStream.mockImplementation(
        async (p, u, server, b, name) => stream(`content of ${name}`)
      )
      mocks.refreshAux.mockResolvedValue({ restarted: true, sequence: 4 })
      req.body = { buildId, clsiServerId: 'clsi-1' }
      await controller.aux(req, res, next)
      expect(mocks.getOutputFileStream).toHaveBeenCalledWith(
        'proj',
        'user',
        'clsi-1',
        buildId,
        'output.bbl'
      )
      expect(mocks.getOutputFileStream).toHaveBeenCalledWith(
        'proj',
        'user',
        'clsi-1',
        buildId,
        'output.aux'
      )
      const [ids, payload] = mocks.refreshAux.mock.calls[0]
      expect(ids).toEqual({ userId: 'user', projectId: 'proj', sessionId })
      expect(Buffer.from(payload.files.bbl, 'base64').toString()).toBe(
        'content of output.bbl'
      )
      expect(Buffer.from(payload.files.aux, 'base64').toString()).toBe(
        'content of output.aux'
      )
      expect(res.body).toEqual({
        restarted: true,
        sequence: 4,
        files: ['bbl', 'aux'],
      })
    })

    const notFound = () =>
      Object.assign(new Error('fetch failed'), { info: { status: 404 } })

    it('treats a 404 as absent and answers without the engine when both are missing', async () => {
      mocks.getOutputFileStream.mockImplementation(async (p, u, s, b, name) => {
        if (name === 'output.bbl') throw notFound()
        return stream('aux only')
      })
      mocks.refreshAux.mockResolvedValue({ restarted: false })
      await controller.aux(req, res, next)
      expect(Object.keys(mocks.refreshAux.mock.calls[0][1].files)).toEqual([
        'aux',
      ])
      expect(res.body).toEqual({ restarted: false, files: ['aux'] })
      mocks.refreshAux.mockClear()
      mocks.getOutputFileStream.mockRejectedValue(notFound())
      req.body = { buildId: '19a2b3c4d5f-0123456789abcdef' }
      controller._resetForTests() // skip the build spacing
      res = makeRes()
      await controller.aux(req, res, next)
      expect(mocks.refreshAux).not.toHaveBeenCalled()
      expect(res.body).toEqual({
        restarted: false,
        files: [],
        incarnation: 'inc-1',
      })
    })

    it('reports upstream failures as 502, not as absent files', async () => {
      mocks.getOutputFileStream.mockImplementation(async (p, u, s, b, name) => {
        if (name === 'output.bbl')
          throw Object.assign(new Error('boom'), { info: { status: 500 } })
        return stream('x')
      })
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(502)
      expect(res.body).toMatchObject({ code: 'clsi-unavailable' })
      expect(mocks.refreshAux).not.toHaveBeenCalled()
      // network errors carry no status at all
      mocks.getOutputFileStream.mockRejectedValue(new Error('ECONNRESET'))
      res = makeRes()
      req.body = { buildId: '19a2b3c4d5f-0123456789abcdef' }
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(502)
      // a stream that dies mid-download is a failure too
      mocks.getOutputFileStream.mockImplementation(async () =>
        Readable.from(
          (async function* () {
            yield Buffer.from('a')
            throw new Error('reset')
          })()
        )
      )
      res = makeRes()
      req.body = { buildId: '19a2b3c4d60-0123456789abcdef' }
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(502)
    })

    it('fetches nothing for an unknown or not-ready session', async () => {
      mocks.checkSession.mockRejectedValue(
        Object.assign(new Error('gone'), { status: 410, code: 'no-session' })
      )
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(410)
      mocks.checkSession.mockRejectedValue(
        Object.assign(new Error('nr'), { status: 409, code: 'not-ready' })
      )
      res = makeRes()
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(409)
      expect(mocks.getOutputFileStream).not.toHaveBeenCalled()
      expect(mocks.refreshAux).not.toHaveBeenCalled()
    })

    it('uses the shared compile namespace when per-user compiles are disabled', async () => {
      mocks.getOutputFileStream.mockImplementation(async () => stream('x'))
      mocks.refreshAux.mockResolvedValue({ restarted: true })
      mocks.settings.disablePerUserCompiles = true
      await controller.aux(req, res, next)
      expect(mocks.getOutputFileStream).toHaveBeenCalledWith(
        'proj',
        undefined,
        undefined,
        buildId,
        'output.bbl'
      )
      // the preview owner is still the logged-in user
      expect(mocks.refreshAux.mock.calls[0][0]).toEqual({
        userId: 'user',
        projectId: 'proj',
        sessionId,
      })
    })

    it('coalesces concurrent and repeated posts of one build and spaces out different builds', async () => {
      let release
      const gate = new Promise(resolve => (release = resolve))
      mocks.getOutputFileStream.mockImplementation(
        async () => (await gate, stream('x'))
      )
      mocks.refreshAux.mockResolvedValue({ restarted: true, sequence: 2 })
      const res2 = makeRes()
      const res3 = makeRes()
      const first = controller.aux(req, res, next)
      const second = controller.aux(req, res2, next)
      await new Promise(r => setTimeout(r, 5))
      // a different build while one is applied is refused
      const other = {
        ...req,
        body: { buildId: '19a2b3c4d5f-0123456789abcdef' },
      }
      await controller.aux(other, res3, next)
      expect(res3.statusCode).toBe(429)
      release()
      await Promise.all([first, second])
      expect(mocks.getOutputFileStream).toHaveBeenCalledTimes(2) // bbl + aux, once
      expect(mocks.refreshAux).toHaveBeenCalledTimes(1)
      expect(res2.body).toEqual(res.body)
      // the same build again: answered from memory, no fetch
      const res4 = makeRes()
      await controller.aux(req, res4, next)
      expect(mocks.getOutputFileStream).toHaveBeenCalledTimes(2)
      expect(res4.body).toEqual({
        restarted: false,
        files: ['bbl', 'aux'],
        incarnation: 'inc-1',
      })
      // a new build right after is rate limited
      const res5 = makeRes()
      await controller.aux(other, res5, next)
      expect(res5.statusCode).toBe(429)
    })

    it('validates the build id and server id', async () => {
      for (const body of [
        {},
        { buildId: '../x' },
        { buildId: 'abc' },
        { buildId, clsiServerId: 'a b/c' },
        { buildId: 5 },
      ]) {
        res = makeRes()
        req.body = body
        await controller.aux(req, res, next)
        expect(res.sendStatus).toHaveBeenCalledWith(400)
      }
      expect(mocks.getOutputFileStream).not.toHaveBeenCalled()
    })

    it('maps manager errors (410 unknown session) and 404 when disabled', async () => {
      mocks.getOutputFileStream.mockImplementation(async () => stream('x'))
      mocks.refreshAux.mockRejectedValue(
        Object.assign(new Error('gone'), { status: 410, code: 'no-session' })
      )
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(410)
      expect(res.body).toMatchObject({ code: 'no-session' })
      delete process.env.OVERLEAF_TEXPRESSO_IMAGE
      res = makeRes()
      await controller.aux(req, res, next)
      expect(res.sendStatus).toHaveBeenCalledWith(404)
    })
  })

  describe('clsi contract', () => {
    const untouched = () => {
      expect(mocks.getProject).not.toHaveBeenCalled()
      expect(mocks.flush).not.toHaveBeenCalled()
      expect(mocks.getAllDocs).not.toHaveBeenCalled()
      expect(mocks.fetchStream).not.toHaveBeenCalled()
      expect(mocks.getOutputFileStream).not.toHaveBeenCalled()
      expect(mocks.putFiles).not.toHaveBeenCalled()
    }
    const breakers = {
      'no contract version': () => (mocks.contractVersion = undefined),
      'an older contract version': () => (mocks.contractVersion = 1),
      'no admitFiles': () => (mocks.admitFiles = undefined),
      'no checkSession': () => (mocks.checkSession = undefined),
    }
    for (const [name, breakIt] of Object.entries(breakers)) {
      it(`PUT /files and aux fail closed with 503 clsi-incompatible: ${name}`, async () => {
        smallProject()
        breakIt()
        await controller.putFiles(req, res, next)
        expect(res.statusCode).toBe(503)
        expect(res.body).toMatchObject({ code: 'clsi-incompatible' })
        req.body = { buildId: '19a2b3c4d5e-0123456789abcdef' }
        res = makeRes()
        await controller.aux(req, res, next)
        expect(res.statusCode).toBe(503)
        expect(res.body).toMatchObject({ code: 'clsi-incompatible' })
        untouched()
      })
    }

    it('an admission without a reservation is rejected before any project data is read', async () => {
      smallProject()
      for (const bad of [{}, { reservation: '' }, { reservation: 7 }, null]) {
        mocks.admitFiles.mockResolvedValue(bad)
        controller._resetForTests()
        res = makeRes()
        await controller.putFiles(req, res, next)
        expect(res.statusCode).toBe(503)
        expect(res.body).toMatchObject({ code: 'clsi-incompatible' })
      }
      untouched()
    })

    it('carries the reservation and admitted sequence to putFiles and revalidates the reservation', async () => {
      smallProject()
      await controller.putFiles(req, res, next)
      expect(mocks.checkSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId }),
        { reservation: 'res-1' }
      )
      expect(mocks.putFiles.mock.calls[0][1]).toMatchObject({
        reservation: 'res-1',
        admittedSequence: 4,
      })
      expect(res.body.incarnation).toBe('inc-1')
    })
  })

  it('reserves before the spacing delay and revalidates after it: close + replacement during the delay is a 410', async () => {
    smallProject()
    await controller.putFiles(req, makeRes(), next) // sets the spacing
    vi.clearAllMocks()
    smallProject()
    mocks.admitFiles.mockResolvedValue({
      reservation: 'old',
      admittedSequence: 0,
      incarnation: 'i',
    })
    // the session of this PUT is closed and another one takes over while the PUT waits
    let replaced = false
    mocks.checkSession.mockImplementation(async (ids, { reservation }) => {
      if (replaced && reservation === 'old')
        throw Object.assign(new Error('replaced'), {
          status: 410,
          code: 'no-session',
        })
      return { ready: false }
    })
    vi.useFakeTimers()
    try {
      res = makeRes()
      const pending = controller.putFiles(req, res, next)
      await vi.advanceTimersByTimeAsync(10)
      expect(mocks.admitFiles).toHaveBeenCalledTimes(1) // reserved before sleeping
      expect(mocks.checkSession).not.toHaveBeenCalled()
      replaced = true // close + replacement during the delay
      await vi.advanceTimersByTimeAsync(800)
      await pending
    } finally {
      vi.useRealTimers()
    }
    expect(res.statusCode).toBe(410)
    expect(mocks.getProject).not.toHaveBeenCalled()
    expect(mocks.flush).not.toHaveBeenCalled()
    expect(mocks.putFiles).not.toHaveBeenCalled() // never replaces the newer owner
  })

  it('returns reserved budget on every unsuccessful download: oversized chunked files, then a small image is collected', async () => {
    mocks.getProject.mockResolvedValue({
      rootDoc_id: 'd1',
      overleaf: { history: { id: 'h' } },
    })
    mocks.getAllDocs.mockResolvedValue({
      '/main.tex': { _id: 'd1', lines: ['a'] },
    })
    const entries = Object.fromEntries(
      Array.from(
        { length: 24 },
        (_, i) => `a${String(i).padStart(2, '0')}`
      ).map(n => [`/${n}.bin`, { hash: n }])
    )
    mocks.getAllFiles.mockResolvedValue({
      ...entries,
      '/z.png': { hash: 'img' },
    })
    mocks.fetchStream.mockImplementation(async url => {
      if (url.endsWith('/img'))
        return (async function* () {
          yield Buffer.alloc(2 * mib)
        })() // more than a leaked budget leaves
      const gen = (async function* () {
        for (let i = 0; i < 30; i++) {
          yield Buffer.alloc(mib) // 30 MiB: over the 20 MiB file limit
          await new Promise(r => setImmediate(r))
        }
      })()
      gen.destroy = vi.fn()
      return gen
    })
    const { files, skipped } = await controller._collectProjectFiles('proj')
    expect(files.map(f => f.path)).toContain('z.png')
    expect(skipped).toHaveLength(24)
  })

  it('returns the budget when a download fails midway or concatenation fails, too', async () => {
    mocks.getProject.mockResolvedValue({
      rootDoc_id: 'd1',
      overleaf: { history: { id: 'h' } },
    })
    mocks.getAllDocs.mockResolvedValue({
      '/main.tex': { _id: 'd1', lines: ['a'] },
    })
    const bad = Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => [
        `/b${String(i).padStart(2, '0')}.bin`,
        { hash: `b${i}` },
      ])
    )
    mocks.getAllFiles.mockResolvedValue({ ...bad, '/z.png': { hash: 'img' } })
    mocks.fetchStream.mockImplementation(async url => {
      if (url.endsWith('/img'))
        return (async function* () {
          yield Buffer.alloc(2 * mib)
        })() // more than a leaked budget leaves
      return (async function* () {
        for (let i = 0; i < 15; i++) yield Buffer.alloc(mib)
        throw new Error('reset')
      })()
    })
    const { files } = await controller._collectProjectFiles('proj')
    expect(files.map(f => f.path)).toContain('z.png')
  })

  it('PUT /files body docs override collected copies of existing docs only', async () => {
    smallProject()
    req.body = { docs: { 'main.tex': 'typed\nnow', 'ghost.tex': 'x' } }
    await controller.putFiles(req, res, next)
    const payload = mocks.putFiles.mock.calls[0][1]
    expect(payload.files[0].content.toString()).toBe('typed\nnow')
    expect(payload.overridden).toEqual(['main.tex'])
    for (const bad of [[], 'x', { 'main.tex': 5 }, null]) {
      controller._resetForTests()
      const r = makeRes()
      req.body = { docs: bad }
      await controller.putFiles(req, r, next)
      expect(r.sendStatus).toHaveBeenCalledWith(400)
    }
  })

  it('PUT /files reply lists the overridden paths confirmed by the session', async () => {
    smallProject()
    mocks.putFiles.mockResolvedValue({
      sequence: 1,
      overridden: ['main.tex'],
    })
    req.body = { docs: { 'main.tex': 'typed', 'ghost.tex': 'x' } }
    await controller.putFiles(req, res, next)
    expect(res.body.overridden).toEqual(['main.tex'])
    // nothing applied: an explicit empty list
    controller._resetForTests()
    mocks.putFiles.mockResolvedValue({ sequence: 1 })
    req.body = { docs: { 'ghost.tex': 'x' } }
    res = makeRes()
    await controller.putFiles(req, res, next)
    expect(res.body.overridden).toEqual([])
  })

  it('a request without docs never carries overridden or rejectedOverrides', async () => {
    smallProject()
    mocks.putFiles.mockResolvedValue({
      sequence: 1,
      overridden: ['main.tex'],
      rejectedOverrides: ['main.tex'],
    })
    req.body = {}
    await controller.putFiles(req, res, next)
    expect(res.body).not.toHaveProperty('overridden')
    expect(res.body).not.toHaveProperty('rejectedOverrides')
  })

  describe('edit hashes and incarnation', () => {
    const hashes = { 'main.tex': { before: '811c9dc5', after: 'e40c292c' } }
    it('forwards well-formed hashes, rejects malformed ones, passes diverged through with its extra', async () => {
      req.body = { doc: 'main.tex', baseSeq: 3, edits: [], hashes }
      mocks.applyEdits.mockResolvedValue({
        sequence: 4,
        incarnation: 'inc-1',
        duplicate: true,
      })
      await controller.edits(req, res, next)
      expect(mocks.applyEdits.mock.calls[0][1]).toEqual({
        doc: 'main.tex',
        baseSeq: 3,
        edits: [],
        hashes,
      })
      expect(res.body).toEqual({
        sequence: 4,
        incarnation: 'inc-1',
        duplicate: true,
      })
      // without hashes the batch is forwarded as before
      mocks.applyEdits.mockClear()
      req.body = { doc: 'main.tex', baseSeq: 3, edits: [] }
      await controller.edits(req, makeRes(), next)
      expect(mocks.applyEdits.mock.calls[0][1]).toEqual({
        doc: 'main.tex',
        baseSeq: 3,
        edits: [],
      })
      for (const bad of [
        null,
        [],
        {},
        'x',
        { 'main.tex': { before: 'zz', after: 'e40c292c' } },
        { 'main.tex': { before: '811c9dc5' } },
        { 'main.tex': { before: '811C9DC5', after: 'e40c292c' } },
      ]) {
        const r = makeRes()
        req.body = { doc: 'main.tex', baseSeq: 3, edits: [], hashes: bad }
        await controller.edits(req, r, next)
        expect(r.sendStatus).toHaveBeenCalledWith(400)
      }
      mocks.applyEdits.mockRejectedValue(
        Object.assign(new Error('d'), {
          status: 409,
          code: 'diverged',
          extra: {
            paths: ['main.tex'],
            sequence: 5,
            incarnation: 'inc-1',
            generation: 2,
          },
        })
      )
      res = makeRes()
      req.body = { doc: 'main.tex', baseSeq: 3, edits: [], hashes }
      await controller.edits(req, res, next)
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({
        code: 'diverged',
        paths: ['main.tex'],
        sequence: 5,
        incarnation: 'inc-1',
        generation: 2,
      })
    })

    it('X-TP-Incarnation on page, meta, inverse and forward; stale carries the incarnation', async () => {
      req.params.n = '0'
      mocks.getPage.mockResolvedValue({
        mime: 'image/png',
        bytes: Buffer.alloc(1),
        revision: 5,
        generation: 3,
        incarnation: 'inc-9',
        bounds: [0, 0, 1, 1],
        links: [],
        pageCount: 1,
        complete: true,
      })
      await controller.page(req, res, next)
      expect(res.headers['X-TP-Incarnation']).toBe('inc-9')
      res = makeRes()
      mocks.getPageMeta.mockResolvedValue({
        page: 0,
        generation: 3,
        incarnation: 'inc-9',
      })
      await controller.pageMeta(req, res, next)
      expect(res.headers['X-TP-Incarnation']).toBe('inc-9')
      res = makeRes()
      mocks.inverse.mockResolvedValue({
        file: 'main.tex',
        line: 1,
        generation: 3,
        incarnation: 'inc-9',
      })
      req.body = { rev: 1, page: 0, x: 1, y: 2 }
      await controller.inverse(req, res, next)
      expect(res.headers['X-TP-Incarnation']).toBe('inc-9')
      expect(res.body.incarnation).toBe('inc-9')
      res = makeRes()
      mocks.forward.mockResolvedValue({
        page: 0,
        rects: [],
        generation: 3,
        incarnation: 'inc-9',
      })
      req.body = { file: 'main.tex', line: 3 }
      await controller.forward(req, res, next)
      expect(res.headers['X-TP-Incarnation']).toBe('inc-9')
      res = makeRes()
      mocks.getPage.mockRejectedValue(
        Object.assign(new Error('stale'), {
          status: 409,
          code: 'stale',
          extra: { currentRevision: 7, generation: 2, incarnation: 'inc-9' },
        })
      )
      await controller.page(req, res, next)
      expect(res.body).toMatchObject({ code: 'stale', incarnation: 'inc-9' })
    })
  })

  describe('requestBytes', () => {
    const readyOf = async data => {
      mocks.subscribe.mockImplementation(
        async (ids, cb) => (cb({ event: 'ready', data }), vi.fn())
      )
      await controller.events(req, res, next)
      return JSON.parse(
        /event: ready\ndata: (.*)\n/.exec(res.written.join(''))[1]
      )
    }

    it('advertises 90% of the web JSON body limit, keeping the other limits', async () => {
      const ready = await readyOf({
        svg: true,
        limits: { files: 500, totalBytes: 5, fileBytes: 4 },
      })
      expect(ready.limits).toEqual({
        files: 500,
        totalBytes: 5,
        fileBytes: 4,
        requestBytes: Math.floor(0.9 * 12 * 1024 * 1024),
      })
    })

    it('follows Settings.max_json_request_size (number or size string)', async () => {
      mocks.settings.max_json_request_size = 1000
      expect((await readyOf({})).limits.requestBytes).toBe(900)
      mocks.settings.max_json_request_size = '2mb'
      res = makeRes()
      expect((await readyOf({})).limits.requestBytes).toBe(
        Math.floor(0.9 * 2 * 1024 * 1024)
      )
      delete mocks.settings.max_json_request_size
    })

    it('a later event that carries limits gets requestBytes too, one without limits stays as it is', async () => {
      let push
      mocks.subscribe.mockImplementation(
        async (ids, cb) => ((push = cb), vi.fn())
      )
      await controller.events(req, res, next)
      push({ event: 'limits', data: { limits: { files: 1 } } })
      push({ event: 'state', data: { revision: 1 } })
      const text = res.written.join('')
      expect(text).toContain(
        'event: limits\ndata: {"limits":{"files":1,"requestBytes":11324620}}'
      )
      expect(text).toContain('event: state\ndata: {"revision":1}')
    })
  })

  describe('oversized bodies', () => {
    it('POST /edits above the advertised size is a 413 edits-too-large before the manager is called', async () => {
      req.headers = { 'content-length': String(11324620 + 1) }
      req.body = { doc: 'main.tex', baseSeq: 1, edits: [] }
      await controller.edits(req, res, next)
      expect(res.statusCode).toBe(413)
      expect(res.body).toMatchObject({
        code: 'edits-too-large',
        limit: 11324620,
      })
      expect(mocks.applyEdits).not.toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled()
      // at the limit it passes
      req.headers = { 'content-length': '11324620' }
      mocks.applyEdits.mockResolvedValue({ sequence: 2 })
      res = makeRes()
      await controller.edits(req, res, next)
      expect(mocks.applyEdits).toHaveBeenCalled()
    })

    it('PUT /files above the advertised size is a 413 before the session is admitted', async () => {
      req.headers = { 'content-length': String(20 * 1024 * 1024) }
      await controller.putFiles(req, res, next)
      expect(res.statusCode).toBe(413)
      expect(res.body).toMatchObject({ code: 'request-too-large' })
      expect(mocks.admitFiles).not.toHaveBeenCalled()
    })
  })

  describe('admission fields', () => {
    const untouched = () => {
      expect(mocks.getProject).not.toHaveBeenCalled()
      expect(mocks.flush).not.toHaveBeenCalled()
      expect(mocks.putFiles).not.toHaveBeenCalled()
    }
    const bads = {
      'no admittedSequence': { reservation: 'r', incarnation: 'i' },
      'a negative admittedSequence': {
        reservation: 'r',
        admittedSequence: -1,
        incarnation: 'i',
      },
      'a fractional admittedSequence': {
        reservation: 'r',
        admittedSequence: 1.5,
        incarnation: 'i',
      },
      'an unsafe admittedSequence': {
        reservation: 'r',
        admittedSequence: 2 ** 53,
        incarnation: 'i',
      },
      'a string admittedSequence': {
        reservation: 'r',
        admittedSequence: '3',
        incarnation: 'i',
      },
      'no incarnation': { reservation: 'r', admittedSequence: 0 },
      'an empty incarnation': {
        reservation: 'r',
        admittedSequence: 0,
        incarnation: '',
      },
      'a numeric incarnation': {
        reservation: 'r',
        admittedSequence: 0,
        incarnation: 5,
      },
    }
    for (const [name, bad] of Object.entries(bads)) {
      it(`503 clsi-incompatible before any project fetch: ${name}`, async () => {
        smallProject()
        mocks.admitFiles.mockResolvedValue(bad)
        await controller.putFiles(req, res, next)
        expect(res.statusCode).toBe(503)
        expect(res.body).toMatchObject({ code: 'clsi-incompatible' })
        untouched()
      })
    }

    it('accepts an admitted sequence of 0', async () => {
      smallProject()
      mocks.admitFiles.mockResolvedValue({
        reservation: 'r',
        admittedSequence: 0,
        incarnation: 'inc-1',
      })
      await controller.putFiles(req, res, next)
      expect(mocks.putFiles.mock.calls[0][1]).toMatchObject({
        reservation: 'r',
        admittedSequence: 0,
      })
    })

    it('a revalidation that returns another incarnation is 410, nothing is downloaded', async () => {
      smallProject()
      mocks.checkSession.mockResolvedValue({
        ready: false,
        incarnation: 'other',
      })
      await controller.putFiles(req, res, next)
      expect(res.statusCode).toBe(410)
      expect(res.body).toMatchObject({ code: 'no-session' })
      untouched()
    })

    it('a revalidation without an incarnation fails closed', async () => {
      smallProject()
      mocks.checkSession.mockResolvedValue({ ready: false })
      await controller.putFiles(req, res, next)
      expect(res.statusCode).toBe(503)
      expect(res.body).toMatchObject({ code: 'clsi-incompatible' })
      untouched()
    })
  })

  describe('PUT docs overrides', () => {
    describe('expected doc ids (docIds)', () => {
      const echo = () =>
        mocks.putFiles.mockImplementation(async (ids, payload) => ({
          sequence: 2,
          incarnation: 'inc-1',
          overridden: payload.overridden,
        }))

      it('applies the text when the id of the doc at the path matches', async () => {
        smallProject()
        echo()
        req.body = {
          docs: { 'main.tex': 'typed' },
          docIds: { 'main.tex': 'd1' },
        }
        await controller.putFiles(req, res, next)
        const payload = mocks.putFiles.mock.calls[0][1]
        expect(payload.files[0].content.toString()).toBe('typed')
        expect(payload.files[0].id).toBe('d1')
        expect(res.body.overridden).toEqual(['main.tex'])
        expect(res.body).not.toHaveProperty('rejectedOverrides')
      })

      it('refuses the text of another doc that took over the path (rename, path reuse)', async () => {
        smallProject()
        echo()
        req.body = {
          docs: { 'main.tex': 'typed' },
          docIds: { 'main.tex': 'old' },
        }
        await controller.putFiles(req, res, next)
        const payload = mocks.putFiles.mock.calls[0][1]
        expect(payload.files[0].content.toString()).toBe('a')
        expect(payload.overridden).toBeUndefined()
        expect(res.body.overridden).toEqual([])
        expect(res.body.rejectedOverrides).toEqual(['main.tex'])
      })

      it('mixes: applies matching entries, refuses mismatched ones, path-only entries keep working', async () => {
        mocks.getAllDocs.mockResolvedValue({
          '/main.tex': { _id: 'd1', lines: ['a'] },
          '/b.tex': { _id: 'd2', lines: ['b'] },
          '/c.tex': { _id: 'd3', lines: ['c'] },
        })
        mocks.getProject.mockResolvedValue({
          rootDoc_id: 'd1',
          overleaf: { history: { id: 'h' } },
        })
        mocks.getAllFiles.mockResolvedValue({})
        echo()
        req.body = {
          docs: { 'main.tex': 'A', 'b.tex': 'B', 'c.tex': 'C' },
          docIds: { 'main.tex': 'd1', 'b.tex': 'other' },
        }
        await controller.putFiles(req, res, next)
        expect(res.body.overridden.sort()).toEqual(['c.tex', 'main.tex'])
        expect(res.body.rejectedOverrides).toEqual(['b.tex'])
      })

      it('rejects malformed docIds with 400', async () => {
        smallProject()
        for (const bad of [
          [],
          'x',
          null,
          { 'main.tex': 5 },
          { 'main.tex': '' },
          { 'main.tex': 'x'.repeat(65) },
          { 'main.tex': 'a b' },
          { 'ghost.tex': 'd1' },
        ]) {
          controller._resetForTests()
          const r = makeRes()
          req.body = { docs: { 'main.tex': 'typed' }, docIds: bad }
          await controller.putFiles(req, r, next)
          expect(r.sendStatus).toHaveBeenCalledWith(400)
        }
        controller._resetForTests()
        const r = makeRes()
        req.body = { docIds: { 'main.tex': 'd1' } }
        await controller.putFiles(req, r, next)
        expect(r.sendStatus).toHaveBeenCalledWith(400)
      })
    })

    it('an ordinary tree sync with docs: the override wins over the collected copy and is confirmed', async () => {
      smallProject()
      req.body = { docs: { 'main.tex': 'typed' } }
      mocks.putFiles.mockImplementation(async (ids, payload) => ({
        sequence: 2,
        incarnation: 'inc-1',
        overridden: payload.overridden,
      }))
      await controller.putFiles(req, res, next)
      const payload = mocks.putFiles.mock.calls[0][1]
      expect(payload.files[0].content.toString()).toBe('typed')
      expect(payload).toMatchObject({
        overridden: ['main.tex'],
        admittedSequence: 4,
      })
      expect(res.body.overridden).toEqual(['main.tex'])
      expect(res.body).not.toHaveProperty('rejectedOverrides')
    })

    it('rejected overrides are reported in rejectedOverrides and not in overridden', async () => {
      mocks.getAllDocs.mockResolvedValue({
        '/main.tex': { _id: 'd1', lines: ['a'] },
        '/b.tex': { _id: 'd2', lines: ['b'] },
      })
      mocks.getProject.mockResolvedValue({
        rootDoc_id: 'd1',
        overleaf: { history: { id: 'h' } },
      })
      mocks.getAllFiles.mockResolvedValue({})
      req.body = { docs: { 'main.tex': 'typed', 'b.tex': 'newer' } }
      // the session took an edit of main.tex after admission
      mocks.putFiles.mockResolvedValue({
        sequence: 5,
        incarnation: 'inc-1',
        overridden: ['b.tex'],
        rejectedOverrides: ['main.tex'],
      })
      await controller.putFiles(req, res, next)
      expect(mocks.putFiles.mock.calls[0][1].overridden).toEqual([
        'main.tex',
        'b.tex',
      ])
      expect(res.body.overridden).toEqual(['b.tex'])
      expect(res.body.rejectedOverrides).toEqual(['main.tex'])
    })

    it('all overrides rejected: an empty applied list even when the session omits it', async () => {
      smallProject()
      req.body = { docs: { 'main.tex': 'typed' } }
      mocks.putFiles.mockResolvedValue({
        sequence: 5,
        incarnation: 'inc-1',
        rejectedOverrides: ['main.tex'],
      })
      await controller.putFiles(req, res, next)
      expect(res.body.overridden).toEqual([])
      expect(res.body.rejectedOverrides).toEqual(['main.tex'])
    })

    it('serializes the all-rejected reply exactly as the client parser expects', async () => {
      smallProject()
      req.body = { docs: { 'main.tex': 'typed' } }
      mocks.putFiles.mockResolvedValue({
        sequence: 5,
        incarnation: 'inc-1',
        root: 'main.tex',
        files: 1,
        restarted: false,
        need: [],
        overridden: [],
        rejectedOverrides: ['main.tex'],
      })
      await controller.putFiles(req, res, next)
      const json = JSON.stringify(JSON.parse(JSON.stringify(res.body)))
      // the client test feeds this same string to its parser
      expect(json).toBe(
        '{"sequence":5,"incarnation":"inc-1","root":"main.tex","files":1,"restarted":false,"need":[],"skipped":[],"overridden":[],"rejectedOverrides":["main.tex"]}'
      )
    })

    it('a coalesced request with other texts shares neither list: it gets an empty applied list and all its paths rejected', async () => {
      smallProject()
      let release
      const gate = new Promise(r => (release = r))
      mocks.flush.mockImplementation(async () => gate)
      mocks.putFiles.mockResolvedValue({
        sequence: 5,
        incarnation: 'inc-1',
        overridden: [],
        rejectedOverrides: ['main.tex'],
      })
      req.body = { docs: { 'main.tex': 'one' } }
      const other = Object.assign(new EventEmitter(), {
        params: req.params,
        session: {},
        query: {},
        body: { docs: { 'main.tex': 'two' } },
      })
      const resB = makeRes()
      const first = controller.putFiles(req, res, next)
      const second = controller.putFiles(other, resB, next)
      await new Promise(r => setTimeout(r, 5))
      release()
      await Promise.all([first, second])
      expect(res.body.rejectedOverrides).toEqual(['main.tex'])
      expect(resB.body.overridden).toEqual([])
      expect(resB.body.rejectedOverrides).toEqual(['main.tex'])
      mocks.flush.mockReset()
    })
  })

  describe('aux across incarnations and roots', () => {
    beforeEach(() => {
      mocks.getOutputFileStream.mockImplementation(async () => stream('x'))
      mocks.refreshAux.mockResolvedValue({
        restarted: true,
        sequence: 2,
        incarnation: 'inc-1',
      })
      mocks.checkSession.mockResolvedValue({
        ready: true,
        incarnation: 'inc-1',
        root: 'main.tex',
      })
      req.body = { buildId }
    })

    it('passes the expected incarnation and root to refreshAux', async () => {
      await controller.aux(req, res, next)
      expect(mocks.refreshAux.mock.calls[0][1].expect).toEqual({
        incarnation: 'inc-1',
        root: 'main.tex',
      })
    })

    it('a session recreated under the same UUID is not answered from the cache of the old one', async () => {
      await controller.aux(req, res, next)
      expect(mocks.refreshAux).toHaveBeenCalledTimes(1)
      // same build again, same incarnation: cached
      res = makeRes()
      await controller.aux(req, res, next)
      expect(mocks.refreshAux).toHaveBeenCalledTimes(1)
      expect(res.body.restarted).toBe(false)
      // the session is recreated (new incarnation): the files are applied fresh, inside the 60 s window
      mocks.checkSession.mockResolvedValue({
        ready: true,
        incarnation: 'inc-2',
        root: 'main.tex',
      })
      mocks.refreshAux.mockResolvedValue({
        restarted: true,
        sequence: 1,
        incarnation: 'inc-2',
      })
      mocks.getOutputFileStream.mockClear()
      res = makeRes()
      await controller.aux(req, res, next)
      expect(mocks.refreshAux).toHaveBeenCalledTimes(2)
      expect(mocks.refreshAux.mock.calls[1][1].expect).toEqual({
        incarnation: 'inc-2',
        root: 'main.tex',
      })
      expect(mocks.getOutputFileStream).toHaveBeenCalled()
      expect(res.body).toMatchObject({
        restarted: true,
        incarnation: 'inc-2',
      })
    })

    it('a changed root does not reuse the cache either', async () => {
      await controller.aux(req, res, next)
      mocks.checkSession.mockResolvedValue({
        ready: true,
        incarnation: 'inc-1',
        root: 'other.tex',
      })
      res = makeRes()
      await controller.aux(req, res, next)
      expect(mocks.refreshAux).toHaveBeenCalledTimes(2)
      expect(mocks.refreshAux.mock.calls[1][1].expect.root).toBe('other.tex')
    })

    it('in-flight work of an old incarnation is not shared with the new one', async () => {
      let release
      const gate = new Promise(r => (release = r))
      mocks.getOutputFileStream.mockImplementation(
        async () => (await gate, stream('x'))
      )
      const resNew = makeRes()
      const old = controller.aux(req, res, next)
      await new Promise(r => setTimeout(r, 5))
      mocks.checkSession.mockResolvedValue({
        ready: true,
        incarnation: 'inc-2',
        root: 'main.tex',
      })
      const fresh = controller.aux(req, resNew, next)
      await new Promise(r => setTimeout(r, 5))
      release()
      await Promise.all([old, fresh])
      // the old request finds the replacement when its download ends: 409 stale, nothing applied for it
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({ code: 'stale', incarnation: 'inc-2' })
      expect(resNew.body).toMatchObject({ restarted: true })
      expect(mocks.refreshAux).toHaveBeenCalledTimes(1)
      expect(mocks.refreshAux.mock.calls[0][1].expect.incarnation).toBe('inc-2')
    })

    it('a root change during a delayed download: refreshAux is not called with the old files', async () => {
      let release
      const gate = new Promise(r => (release = r))
      mocks.getOutputFileStream.mockImplementation(
        async () => (await gate, stream('x'))
      )
      const pending = controller.aux(req, res, next)
      await new Promise(r => setTimeout(r, 5))
      mocks.checkSession.mockResolvedValue({
        ready: true,
        incarnation: 'inc-1',
        root: 'other.tex',
      })
      release()
      await pending
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({ code: 'stale', incarnation: 'inc-1' })
      expect(mocks.refreshAux).not.toHaveBeenCalled()
    })

    it('a session that rejects the expectation (409 stale) is passed through and not cached', async () => {
      mocks.refreshAux.mockRejectedValueOnce(
        Object.assign(new Error('stale'), {
          status: 409,
          code: 'stale',
          extra: { incarnation: 'inc-3' },
        })
      )
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({ code: 'stale', incarnation: 'inc-3' })
      res = makeRes()
      await controller.aux(req, res, next)
      expect(mocks.refreshAux).toHaveBeenCalledTimes(2)
      expect(res.body.restarted).toBe(true)
    })

    it('a probe without an incarnation fails closed', async () => {
      mocks.checkSession.mockResolvedValue({ ready: true })
      await controller.aux(req, res, next)
      expect(res.statusCode).toBe(503)
      expect(mocks.getOutputFileStream).not.toHaveBeenCalled()
    })
  })

  describe('page cancellation', () => {
    it('an aborted page request cancels its walk by request id', async () => {
      req.params.n = '9'
      req.query = { w: '800' }
      let release
      mocks.getPage.mockImplementation(
        () => new Promise(resolve => (release = resolve))
      )
      const done = controller.page(req, res, next)
      await Promise.resolve()
      req.emit('close')
      const { requestId } = mocks.getPage.mock.calls[0][1]
      expect(requestId).toEqual(expect.any(String))
      expect(mocks.cancelRequest).toHaveBeenCalledWith(
        { userId: 'user', projectId: 'proj', sessionId },
        { requestId }
      )
      release({ mime: 'image/png', bytes: Buffer.from('x'), revision: 1 })
      await done
      expect(res.end).not.toHaveBeenCalled() // nobody is listening
    })

    it('a finished response does not cancel; a clsi without the op, or a failing cancel, is harmless', async () => {
      req.params.n = '0'
      mocks.getPage.mockResolvedValue({
        mime: 'image/png',
        bytes: Buffer.from('x'),
        revision: 1,
        bounds: [0, 0, 1, 1],
        links: [],
      })
      await controller.page(req, res, next)
      res.writableFinished = true
      req.emit('close')
      expect(mocks.cancelRequest).not.toHaveBeenCalled()

      for (const setup of [
        () => (mocks.cancelEnabled = false),
        () => mocks.cancelRequest.mockRejectedValue(new Error('clsi down')),
        () =>
          mocks.cancelRequest.mockImplementation(() => {
            throw new Error('sync')
          }),
      ]) {
        setup()
        res = makeRes()
        const aborted = new EventEmitter()
        Object.assign(aborted, { ...req, on: aborted.on.bind(aborted) })
        mocks.getPage.mockImplementation(() => new Promise(() => {}))
        void controller.page(aborted, res, next)
        await Promise.resolve()
        expect(() => aborted.emit('close')).not.toThrow()
        await Promise.resolve()
      }
    })
  })

  describe('event stream delivery', () => {
    const open = async (id = crypto.randomUUID()) => {
      const r = Object.assign(new EventEmitter(), {
        params: { Project_id: 'proj', sessionId: id },
        session: {},
        query: {},
        body: {},
      })
      const w = makeRes()
      w.destroy = vi.fn()
      const unsubscribe = vi.fn()
      let push
      mocks.subscribe.mockImplementationOnce(async (ids, cb) => {
        push = cb
        return unsubscribe
      })
      await controller.events(r, w, next)
      return { req: r, res: w, unsubscribe, push: e => push(e) }
    }
    const state = n => ({
      event: 'state',
      data: { revision: n, sequence: n, pageCount: 1, complete: false },
    })
    const invalidated = n => ({ event: 'invalidated', data: { revision: n } })

    it('keeps at most 4 subscriptions per user and project: the oldest is closed as superseded', async () => {
      const streams = []
      for (let i = 0; i < 4; i++) streams.push(await open())
      expect(streams.every(s => !s.res.end.mock.calls.length)).toBe(true)
      const fifth = await open()
      expect(streams[0].res.written.at(-1)).toBe(
        'event: closed\ndata: {"reason":"superseded"}\n\n'
      )
      expect(streams[0].res.end).toHaveBeenCalled()
      expect(streams[0].unsubscribe).toHaveBeenCalled()
      for (const s of [...streams.slice(1), fifth]) {
        expect(s.res.end).not.toHaveBeenCalled()
        expect(s.unsubscribe).not.toHaveBeenCalled()
      }
      // a closed stream frees its slot: no further eviction
      streams[1].req.emit('close')
      const sixth = await open()
      expect(streams[2].res.end).not.toHaveBeenCalled()
      expect(sixth.res.end).not.toHaveBeenCalled()
    })

    it('a slow reader gets state and invalidated coalesced to the latest, in order, once it drains', async () => {
      const s = await open()
      const writes = s.res.write.mock.calls.length
      s.res.write.mockImplementation(chunk => {
        s.res.written.push(String(chunk))
        return false // the socket buffer is full
      })
      s.push(state(1)) // written, then blocked
      for (let i = 2; i <= 2000; i++) {
        s.push(invalidated(i))
        s.push(state(i))
      }
      s.push({ event: 'error', data: { code: 'x' } })
      s.push(invalidated(2001))
      // memory: one write reached the socket, everything else is held as at most 3 queued events
      expect(s.res.write.mock.calls.length - writes).toBe(1)
      s.res.write.mockImplementation(
        chunk => !!s.res.written.push(String(chunk))
      )
      s.res.emit('drain')
      const sent = s.res.written
        .slice(writes + 1)
        .map(c => /^event: (\w+)\ndata: (.*)\n\n$/.exec(c).slice(1))
      expect(sent.map(([e]) => e)).toEqual(['state', 'error', 'invalidated'])
      expect(JSON.parse(sent[0][1]).revision).toBe(2000)
      expect(JSON.parse(sent[2][1]).revision).toBe(2001)
      expect(s.res.destroy).not.toHaveBeenCalled()
    })

    it('a reader that stays blocked is disconnected after the timeout, one that drains in time is not', async () => {
      vi.useFakeTimers()
      try {
        const s = await open()
        s.res.write.mockImplementation(chunk => !s.res.written.push(chunk))
        s.push(state(1))
        vi.advanceTimersByTime(29_000)
        s.res.write.mockImplementation(chunk => !!s.res.written.push(chunk))
        s.res.emit('drain')
        vi.advanceTimersByTime(60_000)
        expect(s.res.destroy).not.toHaveBeenCalled()

        const stuck = await open()
        stuck.res.write.mockImplementation(() => false)
        stuck.push(state(1))
        stuck.push(state(2))
        vi.advanceTimersByTime(31_000)
        expect(stuck.res.destroy).toHaveBeenCalled()
        expect(stuck.unsubscribe).toHaveBeenCalled()
        // heartbeats do not pile up behind a blocked reader
        expect(vi.getTimerCount()).toBeLessThanOrEqual(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('a reader whose queued events exceed the byte cap is disconnected', async () => {
      const s = await open()
      s.res.write.mockImplementation(() => false)
      s.push({ event: 'error', data: { message: 'first' } })
      for (let i = 0; i < 100 && !s.res.destroy.mock.calls.length; i++)
        s.push({ event: 'error', data: { message: 'e'.repeat(10_000) } })
      expect(s.res.destroy).toHaveBeenCalled()
      expect(s.unsubscribe).toHaveBeenCalled()
      const before = s.res.write.mock.calls.length
      s.push(state(1))
      expect(s.res.write.mock.calls.length).toBe(before)
    })

    it('removes its listeners when the response closes', async () => {
      const s = await open()
      s.res.emit('close')
      expect(s.unsubscribe).toHaveBeenCalledTimes(1)
      expect(s.res.listenerCount('drain')).toBe(0)
      expect(s.res.listenerCount('close')).toBe(0)
      s.req.emit('close')
      expect(s.unsubscribe).toHaveBeenCalledTimes(1)
    })

    it('creates no heartbeat when flushing the first events already closed the stream', async () => {
      vi.useFakeTimers()
      try {
        mocks.subscribe.mockImplementationOnce(async (ids, cb) => {
          cb({ event: 'closed', data: { reason: 'idle' } })
          return vi.fn()
        })
        await controller.events(req, res, next)
        expect(res.end).toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        vi.advanceTimersByTime(60_000)
        expect(res.written.filter(c => c === ': hb\n\n')).toHaveLength(0)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
