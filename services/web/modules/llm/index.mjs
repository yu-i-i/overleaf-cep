import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'

let LLMModule = {}

// Module activation is a deployment control, not a stored user setting.
const llmEnabled = process.env.LLM_ENABLED === 'true'

logger.info(
    {
        LLM_ENABLED: process.env.LLM_ENABLED,
        LLM_ALLOW_USER_SETTINGS: process.env.LLM_ALLOW_USER_SETTINGS,
        llmEnabled,
    },
    '[LLM] Module init: environment check'
)

if (llmEnabled) {
    const { default: LLMRouter } = await import('./app/src/LLMRouter.mjs')

    // Configure LLM settings from environment
    Settings.llm = Settings.llm || {}
    Settings.llm.enabled = true
    // overleaf-lab: make LLM_ALLOW_USER_SETTINGS authoritative. Upstream's `?? true`
    // fallback meant LLM_ALLOW_USER_SETTINGS=false never actually disabled per-user
    // settings; now only an explicit 'true' enables bring-your-own keys (OpenAI, etc.).
    Settings.llm.allowUserSettings = process.env.LLM_ALLOW_USER_SETTINGS === 'true'

    logger.info(
        {
            allowUserSettings: Settings.llm.allowUserSettings,
            routerType: typeof LLMRouter,
            hasApply: typeof LLMRouter?.apply,
        },
        '[LLM] Module loaded successfully'
    )

    LLMModule = {
        name: 'llm',
        router: LLMRouter,
    }
} else {
    logger.info({}, '[LLM] Module NOT loaded (disabled)')
}

export default LLMModule
