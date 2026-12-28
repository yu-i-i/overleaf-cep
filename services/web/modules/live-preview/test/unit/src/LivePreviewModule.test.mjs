import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const requireLogin = () => 'requireLoginMiddleware'
  const handlers = names =>
    Object.fromEntries(names.map(n => [n, `handler:${n}`]))
  return {
    requireLogin,
    controller: handlers(['render', 'close']),
    stream: handlers([
      'events',
      'putFiles',
      'edits',
      'aux',
      'page',
      'pageMeta',
      'inverse',
      'forward',
      'prepare',
      'close',
    ]),
  }
})

vi.mock(
  '../../../../../app/src/Features/Authentication/AuthenticationController.mjs',
  () => ({ default: { requireLogin: mocks.requireLogin } })
)
vi.mock(
  '../../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs',
  () => ({ default: { ensureUserCanReadProject: 'ensureUserCanReadProject' } })
)
vi.mock('../../../app/src/LivePreviewController.mjs', () => ({
  default: mocks.controller,
}))
vi.mock('../../../app/src/LivePreviewStreamController.mjs', () => ({
  default: mocks.stream,
}))

import router from '../../../app/src/LivePreviewRouter.mjs'

function fakeRouter() {
  const routes = []
  const uses = []
  const record =
    method =>
    (path, ...handlers) =>
      routes.push({ method, path, handlers })
  return {
    routes,
    get: record('get'),
    post: record('post'),
    put: record('put'),
    uses,
    use: (path, handler) => uses.push({ path, handler }),
  }
}

describe('LivePreviewRouter', () => {
  it('registers every route once, behind login and project read checks', () => {
    const webRouter = fakeRouter()
    router.apply(webRouter, {}, {})
    expect(webRouter.routes).toHaveLength(12)
    for (const { handlers } of webRouter.routes) {
      expect(handlers).toHaveLength(3)
      expect(handlers[0]).toBe('requireLoginMiddleware')
      expect(handlers[1]).toBe('ensureUserCanReadProject')
      expect(String(handlers[2])).toMatch(/^handler:/)
    }
    const keys = webRouter.routes.map(r => `${r.method} ${r.path}`)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toContain('post /project/:Project_id/live-preview')
    expect(keys).toContain(
      'get /project/:Project_id/live-preview/:sessionId/events'
    )
  })

  it('answers a body above the global JSON limit with the documented 413 code', () => {
    const webRouter = fakeRouter()
    router.apply(webRouter, {}, {})
    const handlerOf = suffix =>
      webRouter.uses.find(
        u => u.path === `/project/:Project_id/live-preview/:sessionId/${suffix}`
      ).handler
    const res = { status: vi.fn(() => res), json: vi.fn(() => res) }
    const next = vi.fn()
    handlerOf('edits')({ type: 'entity.too.large', status: 413 }, {}, res, next)
    expect(res.status).toHaveBeenCalledWith(413)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'edits-too-large' })
    )
    handlerOf('files')({ type: 'entity.too.large', status: 413 }, {}, res, next)
    expect(res.json).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: 'request-too-large' })
    )
    const other = new Error('boom')
    handlerOf('edits')(other, {}, res, next)
    expect(next).toHaveBeenCalledWith(other)
  })

  it('is idempotent per router', () => {
    const a = fakeRouter()
    const b = fakeRouter()
    router.apply(a, {}, {})
    router.apply(a, {}, {})
    router.apply(a, {}, {})
    router.apply(b, {}, {})
    expect(a.routes).toHaveLength(12)
    expect(b.routes).toHaveLength(12)
  })
})

describe('live-preview module index', () => {
  const saved = process.env.OVERLEAF_TEXPRESSO_IMAGE
  beforeEach(() => {
    vi.resetModules()
    delete process.env.OVERLEAF_TEXPRESSO_IMAGE
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.OVERLEAF_TEXPRESSO_IMAGE
    else process.env.OVERLEAF_TEXPRESSO_IMAGE = saved
  })

  it('exports nothing without an image', async () => {
    const { default: mod } = await import('../../../index.mjs')
    expect(mod).toEqual({})
  })

  it('exports the router and editor meta hook with an image', async () => {
    process.env.OVERLEAF_TEXPRESSO_IMAGE = 'img'
    const { default: mod } = await import('../../../index.mjs')
    expect(mod.router.apply).toBeTypeOf('function')
    expect(await mod.hooks.promises.editorMeta()).toEqual({
      livePreviewEnabled: true,
    })
  })
})
