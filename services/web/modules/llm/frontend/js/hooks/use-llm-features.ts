import { useEffect, useState } from 'react'
import getMeta from '@/utils/meta'
import { DEFAULT_LIMITS } from '../../../common/advanced-limits.mjs'

// Share the visibility flags used by the rail and selection controls. The
// server enforces each feature even if the request fails and the UI stays visible.
type Features = {
  chatEnabled: boolean
  reviewEnabled: boolean
  completionDelayMs: number
  loaded: boolean
}

const ALL_ENABLED = { chatEnabled: true, reviewEnabled: true, completionDelayMs: DEFAULT_LIMITS.completionDelayMs, loaded: true }
let cache: Features | undefined
let pending: Promise<Features> | undefined

async function fetchFeatures(): Promise<Features> {
  const projectId = getMeta('ol-project_id')
  if (!projectId) return ALL_ENABLED
  try {
    const response = await fetch('/project/' + projectId + '/llm/features', {
      credentials: 'same-origin',
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const data = await response.json()
    return {
      chatEnabled: data?.chatEnabled !== false,
      reviewEnabled: data?.reviewEnabled !== false,
      completionDelayMs: data?.completionDelayMs ?? DEFAULT_LIMITS.completionDelayMs,
      loaded: true,
    }
  } catch (error) {
    console.error('[LLMFeatures] Failed to fetch feature flags:', error)
    return ALL_ENABLED
  }
}

// The CodeMirror extension and React controls share the same request.
export function loadLLMFeatures(): Promise<Features> {
  if (cache) return Promise.resolve(cache)
  pending ??= fetchFeatures().then(result => {
    pending = undefined
    cache = result
    return result
  })
  return pending
}

export function useLLMFeatures(): Features {
  const [features, setFeatures] = useState<Features>(
    cache ?? { ...ALL_ENABLED, loaded: false }
  )

  useEffect(() => {
    let cancelled = false
    loadLLMFeatures().then(result => {
      if (!cancelled) setFeatures(result)
    })

    return () => {
      cancelled = true
    }
  }, [])

  return features
}
