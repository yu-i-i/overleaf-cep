import { z } from 'zod'
import { listProviderModels } from './LLMProviderFactory.mjs'
import { providerIds, configuredProvider } from '../../common/providers.mjs'
import { providerErrorStatus } from './LLMErrors.mjs'
import { endpointUrl, sameEndpoint } from './providers/BaseProvider.mjs'

const scanSchema = z.object({
  apiUrl: z.string().optional(),
  provider: z.enum(providerIds).optional(),
  apiKey: z.string().optional(),
})

export async function scanModels(res, body, stored) {
  const input = scanSchema.safeParse(body)
  if (!input.success)
    return res
      .status(400)
      .json({ success: false, error: 'Invalid model scan settings' })
  const { apiUrl, provider, apiKey } = input.data
  const llmApiUrl = apiUrl ?? stored.llmApiUrl
  try {
    const useStored = sameEndpoint(llmApiUrl, stored.llmApiUrl)
    const requestedType = configuredProvider(provider ?? (useStored ? stored.provider : ''))
    if (!requestedType) return res.status(400).json({ success: false, error: 'Select an AI provider' })
    const { reasoning = {}, ...result } = await listProviderModels({
      llmApiUrl,
      llmApiKey: apiKey || (useStored && (!stored.provider || stored.provider === requestedType) ? stored.llmApiKey : ''),
      provider: requestedType,
    })
    return res.json({ success: true, ...result, reasoningCatalog: {
      apiUrl: endpointUrl(llmApiUrl),
      provider: requestedType,
      models: Object.entries(reasoning).map(([id, capability]) => ({ id, capability })),
    } })
  } catch (err) {
    return res
      .status(providerErrorStatus(err))
      .json({ success: false, error: 'Model discovery failed' })
  }
}
