import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  renderPreview: vi.fn(),
  closePreview: vi.fn(),
  getUser: vi.fn(),
}))
vi.mock('../../../app/src/LivePreviewClsiClient.mjs', () => ({
  renderPreview: mocks.renderPreview,
  closePreview: mocks.closePreview,
}))
vi.mock(
  '../../../../../app/src/Features/Authentication/SessionManager.mjs',
  () => ({ default: { getLoggedInUserId: mocks.getUser } })
)
import controller from '../../../app/src/LivePreviewController.mjs'

const sessionId = 'c116ee89-e197-4c90-bc4c-f0f8a88fc631'
describe('LivePreviewController', () => {
  const originalImage = process.env.OVERLEAF_TEXPRESSO_IMAGE
  let req, res, next
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.OVERLEAF_TEXPRESSO_IMAGE = 'preview-image'
    req = {
      body: { source: 'hello', page: 0, sessionId },
      params: { Project_id: 'project-id' },
      session: {},
    }
    res = { sendStatus: vi.fn(), set: vi.fn(), json: vi.fn() }
    res.status = vi.fn().mockReturnValue(res)
    next = vi.fn()
    mocks.getUser.mockReturnValue('user-id')
  })
  afterEach(() => {
    if (originalImage === undefined) delete process.env.OVERLEAF_TEXPRESSO_IMAGE
    else process.env.OVERLEAF_TEXPRESSO_IMAGE = originalImage
  })
  it('returns 404 when disabled', async () => {
    delete process.env.OVERLEAF_TEXPRESSO_IMAGE
    await controller.render(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(404)
    expect(mocks.renderPreview).not.toHaveBeenCalled()
  })
  it.each([
    { source: null },
    { source: 'é'.repeat(524289) },
    { page: -1 },
    { page: 10001 },
    { page: 1.5 },
    { page: '0' },
    { sessionId: 'invalid' },
  ])('rejects invalid input %#', async invalid => {
    Object.assign(req.body, invalid)
    await controller.render(req, res, next)
    expect(res.sendStatus).toHaveBeenCalledWith(400)
    expect(mocks.renderPreview).not.toHaveBeenCalled()
  })
  it('forwards user, project, session and source', async () => {
    const result = { png: 'base64', page: 0, pageCount: 1 }
    mocks.renderPreview.mockResolvedValue(result)
    await controller.render(req, res, next)
    expect(mocks.getUser).toHaveBeenCalledWith(req.session)
    expect(mocks.renderPreview).toHaveBeenCalledWith({
      userId: 'user-id',
      projectId: 'project-id',
      sessionId,
      source: 'hello',
      page: 0,
    })
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(res.json).toHaveBeenCalledWith(result)
  })
  it('passes manager errors to the error handler', async () => {
    const error = new Error('unavailable')
    mocks.renderPreview.mockRejectedValue(error)
    await controller.render(req, res, next)
    expect(next).toHaveBeenCalledWith(error)
  })
  it('returns 429 with a retryable code when the manager is busy', async () => {
    mocks.renderPreview.mockRejectedValue(
      Object.assign(new Error('A preview is already running'), {
        status: 429,
        code: 'busy',
      })
    )
    await controller.render(req, res, next)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(res.json).toHaveBeenCalledWith({
      code: 'busy',
      message: 'A preview is already running',
    })
    expect(next).not.toHaveBeenCalled()
  })
  it.each(['capacity', 'user-capacity', 'start-rate-limited'])(
    'returns 429 %s with a Retry-After header',
    async code => {
      mocks.renderPreview.mockRejectedValue(
        Object.assign(new Error('refused'), {
          status: 429,
          code,
          retryAfter: 9,
        })
      )
      await controller.render(req, res, next)
      expect(res.set).toHaveBeenCalledWith('Retry-After', '9')
      expect(res.status).toHaveBeenCalledWith(429)
      expect(res.json).toHaveBeenCalledWith({
        code,
        message: 'refused',
        retryAfter: 9,
      })
      expect(next).not.toHaveBeenCalled()
    }
  )
  it('reads retryAfter from extra when an adapter dropped the top-level property', async () => {
    mocks.renderPreview.mockRejectedValue(
      Object.assign(new Error('refused'), {
        status: 429,
        code: 'start-rate-limited',
        extra: { retryAfter: 4.2 },
      })
    )
    await controller.render(req, res, next)
    expect(res.set).toHaveBeenCalledWith('Retry-After', '5')
    expect(res.json).toHaveBeenCalledWith({
      code: 'start-rate-limited',
      message: 'refused',
      retryAfter: 4.2,
    })
  })
  it('sends no Retry-After for a non-positive or missing retryAfter', async () => {
    mocks.renderPreview.mockRejectedValue(
      Object.assign(new Error('busy'), {
        status: 429,
        code: 'busy',
        extra: { retryAfter: 0 },
      })
    )
    await controller.render(req, res, next)
    expect(res.set).not.toHaveBeenCalledWith('Retry-After', expect.anything())
  })
  describe('close', () => {
    beforeEach(() => {
      req.body = { sessionId }
    })
    it('returns 404 when disabled', async () => {
      delete process.env.OVERLEAF_TEXPRESSO_IMAGE
      await controller.close(req, res, next)
      expect(res.sendStatus).toHaveBeenCalledWith(404)
      expect(mocks.closePreview).not.toHaveBeenCalled()
    })
    it('rejects an invalid session id', async () => {
      req.body = { sessionId: 'nope' }
      await controller.close(req, res, next)
      expect(res.sendStatus).toHaveBeenCalledWith(400)
      expect(mocks.closePreview).not.toHaveBeenCalled()
    })
    it('closes the session for the logged-in user and project', async () => {
      mocks.closePreview.mockResolvedValue()
      await controller.close(req, res, next)
      expect(mocks.closePreview).toHaveBeenCalledWith({
        userId: 'user-id',
        projectId: 'project-id',
        sessionId,
      })
      expect(res.sendStatus).toHaveBeenCalledWith(204)
    })
    it('passes errors to the error handler', async () => {
      const error = new Error('boom')
      mocks.closePreview.mockRejectedValue(error)
      await controller.close(req, res, next)
      expect(next).toHaveBeenCalledWith(error)
    })
  })
})
