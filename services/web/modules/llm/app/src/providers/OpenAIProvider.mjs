import OpenAITransport from './OpenAITransport.mjs'
import { descriptor } from './BaseProvider.mjs'

// OpenAI's Models API does not include these capabilities. Limit the fallback
// to documented official Chat Completions model IDs (including dated snapshots).
// Never apply family-name heuristics to arbitrary compatible endpoints.
export function officialOpenAIReasoning(id) {
  const model = id.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  const standard = ['low', 'medium', 'high']
  if (['gpt-5.2', 'gpt-5.4'].includes(model)) {
    return descriptor('effort', ['off', ...standard, 'xhigh'], 'off')
  }
  if (model === 'gpt-5.5') return descriptor('effort', ['off', ...standard, 'xhigh'], 'medium')
  if (['gpt-5.6-sol', 'gpt-5.6-luna'].includes(model)) return descriptor('effort', ['off', ...standard, 'xhigh', 'max'], 'medium')
  if (model === 'gpt-5.1') return descriptor('effort', ['off', ...standard], 'off')
  if (['gpt-5', 'gpt-5-mini', 'gpt-5-nano'].includes(model)) return descriptor('effort', ['minimal', ...standard], 'medium')
  if (['o3', 'o3-mini', 'o4-mini'].includes(model)) return descriptor('effort', standard, 'medium')
  if (['gpt-6.2-astra', 'gpt-6.2-sol'].includes(model)) return descriptor('effort', [...standard, 'xhigh', 'max'])
  if (['gpt-6.1-terra', 'gpt-6-luna'].includes(model)) return descriptor('effort', ['off', ...standard, 'xhigh', 'max'])
  return undefined
}

export default class OpenAIProvider extends OpenAITransport {
  static official = true

  static modelCapability(id) { return officialOpenAIReasoning(id) }

  async modelReasoning(entries) {
    return Object.fromEntries(entries.flatMap(({ id }) => {
      const capability = this.constructor.modelCapability(id)
      return capability ? [[id, capability]] : []
    }))
  }
}
