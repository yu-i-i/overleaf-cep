import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import { retryAfterOf } from './LivePreviewProtocol.mjs'
import { renderPreview, closePreview } from './LivePreviewClsiClient.mjs'

const MAX_SOURCE_BYTES = 1024 * 1024
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function render(req, res, next) {
  if (!process.env.OVERLEAF_TEXPRESSO_IMAGE) {
    return res.sendStatus(404)
  }
  const { source, page, sessionId } = req.body ?? {}
  if (
    typeof source !== 'string' ||
    Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES ||
    !Number.isInteger(page) ||
    page < 0 ||
    page > 10000 ||
    typeof sessionId !== 'string' ||
    !UUID.test(sessionId)
  ) {
    return res.sendStatus(400)
  }
  try {
    const result = await renderPreview({
      userId: SessionManager.getLoggedInUserId(req.session),
      projectId: req.params.Project_id,
      sessionId,
      source,
      page,
    })
    res.set('Cache-Control', 'no-store')
    return res.json(result)
  } catch (error) {
    if (error?.status === 429) {
      const retryAfter = retryAfterOf(error)
      if (retryAfter !== null)
        res.set('Retry-After', String(Math.ceil(retryAfter)))
      return res.status(429).json({
        code: error.code || 'busy',
        message: error.message,
        ...(retryAfter !== null ? { retryAfter } : {}),
      })
    }
    return next(error)
  }
}

async function close(req, res, next) {
  if (!process.env.OVERLEAF_TEXPRESSO_IMAGE) {
    return res.sendStatus(404)
  }
  const { sessionId } = req.body ?? {}
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) {
    return res.sendStatus(400)
  }
  try {
    await closePreview({
      userId: SessionManager.getLoggedInUserId(req.session),
      projectId: req.params.Project_id,
      sessionId,
    })
    return res.sendStatus(204)
  } catch (error) {
    return next(error)
  }
}

export default { render, close }
