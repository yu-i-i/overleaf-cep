import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import AuthorizationMiddleware from '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs'
import LivePreviewController from './LivePreviewController.mjs'
import LivePreviewStreamController from './LivePreviewStreamController.mjs'

// Modules.applyRouter() is called several times per router from router.mjs,
// so registration must be idempotent per router.
const registeredRouters = new WeakSet()

export default {
  apply(webRouter) {
    if (registeredRouters.has(webRouter)) {
      return
    }
    registeredRouters.add(webRouter)

    const auth = [
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
    ]

    webRouter.post(
      '/project/:Project_id/live-preview',
      ...auth,
      LivePreviewController.render
    )

    // POST (not DELETE) so the browser can send it with fetch keepalive on pagehide
    webRouter.post(
      '/project/:Project_id/live-preview/close',
      ...auth,
      LivePreviewController.close
    )

    // Streaming live preview (see services/live-preview/VIEWER.md, section 2)
    const livePreview = '/project/:Project_id/live-preview/:sessionId'
    webRouter.get(
      `${livePreview}/events`,
      ...auth,
      LivePreviewStreamController.events
    )
    webRouter.put(
      `${livePreview}/files`,
      ...auth,
      LivePreviewStreamController.putFiles
    )
    webRouter.post(
      `${livePreview}/edits`,
      ...auth,
      LivePreviewStreamController.edits
    )
    webRouter.post(
      `${livePreview}/aux`,
      ...auth,
      LivePreviewStreamController.aux
    )
    webRouter.get(
      `${livePreview}/page/:n`,
      ...auth,
      LivePreviewStreamController.page
    )
    webRouter.get(
      `${livePreview}/page/:n/meta`,
      ...auth,
      LivePreviewStreamController.pageMeta
    )
    webRouter.post(
      `${livePreview}/inverse`,
      ...auth,
      LivePreviewStreamController.inverse
    )
    webRouter.post(
      `${livePreview}/forward`,
      ...auth,
      LivePreviewStreamController.forward
    )
    webRouter.post(
      `${livePreview}/prepare`,
      ...auth,
      LivePreviewStreamController.prepare
    )
    webRouter.post(
      `${livePreview}/close`,
      ...auth,
      LivePreviewStreamController.close
    )

    // The body parser refuses a body above the global JSON limit before any handler runs. This error
    // middleware answers it with the documented code, so that the client can fall back to a document sync.
    // (Errors skip the normal handlers and reach error middleware registered here.)
    const bodyTooLarge = code => (error, req, res, next) =>
      error?.type === 'entity.too.large' || error?.status === 413
        ? res
            .status(413)
            .json({ code, message: 'The request body is too large' })
        : next(error)
    webRouter.use(`${livePreview}/edits`, bodyTooLarge('edits-too-large'))
    webRouter.use(`${livePreview}/files`, bodyTooLarge('request-too-large'))
  },
}
