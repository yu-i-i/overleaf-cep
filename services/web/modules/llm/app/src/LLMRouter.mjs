import logger from '@overleaf/logger'
import Settings from '@overleaf/settings'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import AuthorizationMiddleware from '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs'
import AsyncLocalStorage from '../../../../app/src/infrastructure/AsyncLocalStorage.mjs'
import LLMChatController from './LLMChatController.mjs'
import { readChatForm } from './LLMChatMedia.mjs'
import LLMSettingsController from './LLMSettingsController.mjs'
import LLMAdminController from './LLMAdminController.mjs'
import LLMComplianceController from './LLMComplianceController.mjs'

export default {
  apply(webRouter) {
    logger.info(
      {
        allowUserSettings: Settings.llm?.allowUserSettings,
      },
      '[LLM] Registering routes'
    )

    // Chat and model endpoints (project-scoped)
    webRouter.post(
      '/project/:Project_id/llm/chat',
      AuthorizationMiddleware.ensureUserCanReadProject,
      readChatForm,
      LLMChatController.chat
    )
    webRouter.post(
      '/project/:Project_id/llm/source-file',
      AuthorizationMiddleware.ensureUserCanWriteProjectContent,
      readChatForm,
      LLMChatController.createSourceFile
    )
    webRouter.post(
      '/project/:Project_id/llm/delete-file',
      AsyncLocalStorage.middleware,
      AuthorizationMiddleware.ensureUserCanWriteProjectContent,
      LLMChatController.deleteProjectFile
    )
    logger.debug({}, '[LLM] Route registered: POST /project/:id/llm/chat')

    webRouter.post(
      '/project/:Project_id/llm/compile-fix',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMChatController.compileFix
    )

    webRouter.post(
      '/project/:Project_id/llm/selection-action',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMChatController.selectionAction
    )

    webRouter.get(
      '/project/:Project_id/llm/models',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMChatController.getModels
    )
    logger.debug({}, '[LLM] Route registered: GET /project/:id/llm/models')

    // overleaf-lab: per-feature enable flags for the project UI.
    webRouter.get(
      '/project/:Project_id/llm/features',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMChatController.getFeatures
    )
    logger.debug({}, '[LLM] Route registered: GET /project/:id/llm/features')

    // Inline completion endpoint (project-scoped)
    webRouter.post(
      '/project/:Project_id/llm/completion',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMChatController.completion
    )
    logger.debug({}, '[LLM] Route registered: POST /project/:id/llm/completion')

    // overleaf-lab: document compliance review endpoints (project-scoped)
    webRouter.get(
      '/project/:Project_id/llm/compliance/rubrics',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMComplianceController.getRubrics
    )
    logger.debug({}, '[LLM] Route registered: GET /project/:id/llm/compliance/rubrics')

    webRouter.post(
      '/project/:Project_id/llm/compliance/start',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMComplianceController.startReview
    )
    logger.debug({}, '[LLM] Route registered: POST /project/:id/llm/compliance/start')

    webRouter.get(
      '/project/:Project_id/llm/compliance/status/:jobId',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMComplianceController.statusReview
    )
    logger.debug({}, '[LLM] Route registered: GET /project/:id/llm/compliance/status/:jobId')

    webRouter.post(
      '/project/:Project_id/llm/compliance/cancel/:jobId',
      AuthorizationMiddleware.ensureUserCanReadProject,
      LLMComplianceController.cancelReview
    )
    logger.debug({}, '[LLM] Route registered: POST /project/:id/llm/compliance/cancel/:jobId')

    webRouter.post(
      '/user/llm-preferences',
      AuthenticationController.requireLogin(),
      LLMSettingsController.saveChatPreference
    )

    // User LLM settings (only if allowed)
    if (Settings.llm && Settings.llm.allowUserSettings) {
      webRouter.get(
        '/user/llm-settings',
        AuthenticationController.requireLogin(),
        LLMSettingsController.llmSettingsPage
      )
      logger.debug({}, '[LLM] Route registered: GET /user/llm-settings')
      webRouter.post(
        '/user/llm-settings/models',
        AuthenticationController.requireLogin(),
        LLMSettingsController.scanUserModels
      )
      webRouter.post(
        '/user/llm-settings',
        AuthenticationController.requireLogin(),
        LLMSettingsController.saveLLMSettings
      )
    }

    // Admin routes
    webRouter.get(
      '/admin/llm/settings',
      AuthorizationMiddleware.ensureUserIsSiteAdmin,
      LLMAdminController.adminSettingsPage
    )
    logger.debug({}, '[LLM] Route registered: GET /admin/llm/settings')

    webRouter.post(
      '/admin/llm/settings',
      AuthorizationMiddleware.ensureUserIsSiteAdmin,
      LLMAdminController.saveAdminSettings
    )
    logger.debug({}, '[LLM] Route registered: POST /admin/llm/settings')

    webRouter.post(
      '/admin/llm/models',
      AuthorizationMiddleware.ensureUserIsSiteAdmin,
      LLMAdminController.scanAdminModels
    )
    logger.debug({}, '[LLM] Route registered: POST /admin/llm/models')
  },
}
