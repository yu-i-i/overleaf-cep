import { reasoningOverrides } from '../../common/reasoning-settings.mjs'
import { isDeepStrictEqual } from 'node:util'
import { sameEndpoint } from './providers/BaseProvider.mjs'

// Keep a changed connection and its catalog/model selection together. A
// credential must never be inherited from, or moved to, a different endpoint.
const mainFields = ['llmApiUrl', 'provider', 'llmApiKey', 'allowedModels', 'availableModels', 'reasoningCatalog', 'completionModel']

const equal = (key, a, b) => key === 'llmApiUrl'
  ? (!a && !b) || sameEndpoint(a, b)
  : isDeepStrictEqual(a, b)

export function personalOverrides(settings, admin) {
  const own = {}
  const copy = key => {
    if (settings[key] !== undefined) own[key] = settings[key]
  }
  const differs = key => settings[key] !== undefined && !equal(key, settings[key], admin[key])
  // The form contains effective values. Matching the site defaults restores
  // inheritance; retaining a personal API key always pins its connection.
  const ownMain = !!settings.llmApiKey || differs('llmApiUrl') || differs('provider')
  if (ownMain) mainFields.forEach(copy)
  for (const key of Object.keys(settings)) {
    if (key === 'chatEnabled' || (ownMain && mainFields.includes(key))) continue
    if (key === 'reasoningSettings') {
      const overrides = reasoningOverrides(settings[key], admin[key])
      if (Object.keys(overrides).length) own[key] = overrides
    } else if (differs(key)) copy(key)
  }
  return own
}
