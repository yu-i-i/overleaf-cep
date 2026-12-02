import logger from '@overleaf/logger'
import Settings from '@overleaf/settings'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import AuthorizationMiddleware from '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs'
import RateLimiterMiddleware from '../../../../app/src/Features/Security/RateLimiterMiddleware.mjs'
import { RateLimiter } from '../../../../app/src/infrastructure/RateLimiter.mjs'
import NextcloudController from './NextcloudController.mjs'
import NextcloudImportController from './NextcloudImportController.mjs'
import NextcloudWorkerController from './NextcloudWorkerController.mjs'

export default {
  apply(webRouter, privateApiRouter) {
    logger.debug({}, 'Init nextcloud router')
    const loggedIn = AuthenticationController.requireLogin()
    const canRead = AuthorizationMiddleware.ensureUserCanReadProject
    const browseLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-browse', { points: 60, duration: 60 })
    )
    const importLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-import', { points: 1, duration: 60 })
    )
    webRouter.get(
      '/user/nextcloud/files',
      loggedIn,
      browseLimit,
      NextcloudImportController.browse
    )
    webRouter.post(
      '/project/new/nextcloud',
      loggedIn,
      importLimit,
      NextcloudImportController.import
    )
    const loginLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-link', { points: 8, duration: 60 })
    )
    const pollLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-poll', { points: 40, duration: 60 })
    )
    const activityLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-activity', {
        // Allow the configured heartbeat interval plus joins and visibility changes.
        points: Math.ceil(10_000 / Settings.nextcloudSync.interval) + 5,
        duration: 10,
      }),
      { params: ['project_id'] }
    )
    const syncLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-sync-now', { points: 1, duration: 60 }),
      { params: ['project_id'] }
    )
    const newFolderLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-new-folder', { points: 1, duration: 60 }),
      { params: ['project_id'] }
    )
    const folderConflictLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-folder-conflict', { points: 1, duration: 60 }),
      { params: ['project_id'] }
    )
    const resolveLimit = RateLimiterMiddleware.rateLimit(
      new RateLimiter('nextcloud-resolve', { points: 1, duration: 60 }),
      { params: ['project_id'] }
    )
    privateApiRouter.post(
      '/project/:project_id/nextcloud/worker/:operation',
      AuthenticationController.requirePrivateApiAuth(),
      NextcloudWorkerController.inspect
    )
    privateApiRouter.put(
      '/project/:project_id/nextcloud/worker/apply',
      AuthenticationController.requirePrivateApiAuth(),
      NextcloudWorkerController.apply
    )
    webRouter.get(
      '/user/nextcloud/status',
      loggedIn,
      NextcloudController.status
    )
    webRouter.post(
      '/user/nextcloud/login',
      loggedIn,
      loginLimit,
      NextcloudController.login
    )
    webRouter.post(
      '/user/nextcloud/poll',
      loggedIn,
      pollLimit,
      NextcloudController.poll
    )
    webRouter.post(
      '/user/nextcloud/unlink',
      loggedIn,
      NextcloudController.disconnect
    )
    privateApiRouter.post(
      '/project/:project_id/nextcloud/status-changed',
      AuthenticationController.requirePrivateApiAuth(),
      NextcloudController.statusChanged
    )
    privateApiRouter.post(
      '/project/:project_id/nextcloud/editor-joined',
      AuthenticationController.requirePrivateApiAuth(),
      NextcloudController.editorJoined
    )
    privateApiRouter.post(
      '/project/:project_id/nextcloud/last-editor-left',
      AuthenticationController.requirePrivateApiAuth(),
      NextcloudController.lastEditorLeft
    )
    webRouter.post(
      '/project/:project_id/nextcloud/resolve',
      loggedIn,
      canRead,
      resolveLimit,
      NextcloudController.resolveConflicts
    )
    webRouter.post(
      '/project/:project_id/nextcloud/activity',
      canRead,
      activityLimit,
      NextcloudController.opened
    )
    webRouter.post(
      '/project/:project_id/nextcloud/settings',
      loggedIn,
      canRead,
      NextcloudController.setProjectEnabled
    )
    webRouter.get(
      '/project/:project_id/nextcloud',
      loggedIn,
      canRead,
      NextcloudController.projectStatus
    )
    webRouter.post(
      '/project/:project_id/nextcloud/sync-now',
      loggedIn,
      canRead,
      (req, res, next) => {
        const limit =
          req.body?.action === 'new-folder'
            ? newFolderLimit
            : ['overwrite-folder', 'rename-folder'].includes(req.body?.action)
              ? folderConflictLimit
              : syncLimit
        return limit(req, res, next)
      },
      NextcloudController.syncNow
    )
  },
}
