import { supportsProviderWebSearch } from '../../common/providers.mjs'
import { mediaError } from './LLMErrors.mjs'

// Hosted search is executed by the provider. Operator-configured external
// web tools are a separate, explicitly authorized mode.
export function nativeSearchAvailable(settings, model) {
  return !!model && settings.providerWebSearchEnabled === true &&
    supportsProviderWebSearch(settings.provider, settings.llmApiUrl)
}

export const MAX_HOSTED_SEARCH_CALLS = 3

export function searchUnsupported(error) {
  if ([400, 403, 404, 422, 501].includes(error.status) && /web.search|web search|server tool|tool.*unsupported|unsupported.*tool/i.test(error.message || '')) {
    return Object.assign(mediaError('web_search_unsupported', 422), { cause: error })
  }
  return error
}

export function citationSource(citation) {
  if (!citation || typeof citation.url !== 'string' || citation.url.length > 4096) return null
  try {
    const url = new URL(citation.url)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
    return { url: url.href, title: typeof citation.title === 'string' ? citation.title.slice(0, 500) : url.hostname }
  } catch { return null }
}

export function citationSources(citations) {
  const sources = new Map()
  for (const citation of citations) {
    const source = citationSource(citation)
    if (source && sources.size < 100) sources.set(source.url, source)
  }
  return [...sources.values()]
}

// Add clickable inline citations only to displayed answer text. Never alter
// proposed source or provider-native continuation blocks. Offset annotations
// are provider supplied; malformed offsets fall back to the end of the block.
export function annotatedText(text, citations, withOffsets = false) {
  if (!citations?.length) return text
  const characters = Array.from(text)
  const links = new Map()
  for (const citation of citations) {
    const source = citationSource(citation)
    if (!source) continue
    const offset = withOffsets && Number.isSafeInteger(citation.end_index) && citation.end_index >= 0 && citation.end_index <= characters.length
      ? citation.end_index : characters.length
    const url = source.url.replace(/[<>\s]/g, character => encodeURIComponent(character))
    const group = links.get(offset) || new Set()
    group.add(`[source](<${url}>)`)
    links.set(offset, group)
  }
  for (const [offset, group] of [...links.entries()].sort(([a], [b]) => b - a)) characters.splice(offset, 0, ' ' + [...group].join(' '))
  return characters.join('')
}
