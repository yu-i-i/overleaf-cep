import { useEffect, useRef, useState } from 'react'
import { FetchError, postJSON } from '@/infrastructure/fetch-json'

import type { ProviderId, ReasoningCatalog } from '../types/settings'
type Dialect = Exclude<ProviderId, ''>
export type ScanState =
  | { kind: 'idle' | 'scanning' }
  | { kind: 'success'; provider: Dialect; total: number }
  | { kind: 'error'; status?: number }

function supportedModels(catalog: ReasoningCatalog | null) {
  return catalog?.models.filter(model => model.capability.supported).map(model => model.id) ?? []
}

export function useLLMModelCatalog(path: string, initialModels: string[], initialReasoning: ReasoningCatalog | null = null, initialSupported?: string[]) {
  const [reasoningModels, setReasoningModels] = useState(() => initialSupported ?? supportedModels(initialReasoning))
  const [availableModels, setAvailableModels] = useState(() => [
    ...new Set(initialModels),
  ])
  const [reasoningCatalog, setReasoningCatalog] = useState(initialReasoning)
  const [scanState, setScanState] = useState<ScanState>({ kind: 'idle' })
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  function invalidateScan() {
    request.current?.abort()
    setScanState({ kind: 'idle' })
    setReasoningCatalog(null)
    setReasoningModels([])
  }

  function resetCatalog() {
    invalidateScan()
    setAvailableModels([])
  }

  function rememberModels(ids: string[]) {
    setAvailableModels((previous) => [...new Set([...previous, ...ids])])
  }

  async function scan(apiUrl: string, apiKey: string, provider: ProviderId) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setScanState({ kind: 'scanning' })
    try {
      const result = await postJSON<{ models: string[]; provider: Dialect; reasoningCatalog?: ReasoningCatalog }>(
        path,
        {
          body: { apiUrl, apiKey: apiKey || undefined, provider },
          signal: controller.signal,
          swallowAbortError: false,
        }
      )
      if (controller.signal.aborted) return
      rememberModels(result.models)
      setReasoningCatalog(result.reasoningCatalog ?? null)
      setReasoningModels(supportedModels(result.reasoningCatalog ?? null))
      setScanState({
        kind: 'success',
        provider: result.provider,
        total: result.models.length,
      })
    } catch (err) {
      if (!controller.signal.aborted) {
        setScanState({
          kind: 'error',
          status: err instanceof FetchError ? err.response?.status : undefined,
        })
      }
    }
  }

  return {
    availableModels,
    reasoningCatalog,
    reasoningModels,
    scanState,
    scan,
    invalidateScan,
    resetCatalog,
  }
}
