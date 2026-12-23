import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { AttachmentPreview as Preview, MediaReply } from '../utils/llm-chat-media'
import LLMReasoningDetails, { useElapsedSeconds } from './llm-reasoning-details'
import CompileFixDiff from './llm-compile-fix-diff'

export function AttachmentTimer({ plain, startedAt, reasoning }: { plain: boolean; startedAt?: number; reasoning: string }) {
  const { t } = useTranslation()
  const seconds = useElapsedSeconds(startedAt)
  const label = plain
    ? t('llm_recognizing', { seconds })
    : t('llm_converting_latex', { seconds })
  return reasoning ? <LLMReasoningDetails label={label} text={reasoning} /> : <span>{label}</span>
}

export function AttachmentStopReason({ reason }: { reason: MediaReply['stopReason'] }) {
  const { t } = useTranslation()
  switch (reason) {
    case 'token_limit': return t('llm_conversion_token_limit')
    case 'reasoning_only': return t('llm_conversion_reasoning_only')
    case 'context_limit': return t('llm_conversion_context_limit')
    case 'blocked': return t('llm_conversion_blocked')
    case 'empty': return t('llm_conversion_empty')
    case 'unclosed_fence': return t('llm_conversion_fence')
    case 'missing_wrappers': return t('llm_conversion_missing_wrappers')
    default: return t('llm_conversion_unknown')
  }
}

// A draft has no editor bindings or actions. Only the final response can
// create a tracked edit, upload an attachment or enable cursor insertion.
export function AttachmentPreview({ preview, text }: { preview: Preview; text: string }) {
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    const box = scroll.current
    if (box && follow.current) box.scrollTop = box.scrollHeight
  }, [text])
  const fragment = preview.plain ? text : text.replace(/^\s*```(?:latex|tex)?[ \t]*\n/i, '').replace(/\n```\s*$/, '')
  // Keep the original text visible while the model echoes the overlap.
  const source = preview.anchor && preview.prefix
    ? preview.prefix + (fragment.trimStart().startsWith(preview.anchor) ? fragment.trimStart().slice(preview.anchor.length) : '')
    : fragment
  const cursor = preview.kind === 'cursor'
  return <section className={cursor ? 'llm-insertion-card' : 'llm-edit-proposal'} aria-busy="true">
    {preview.path && <strong>{preview.path}{preview.startLine ? `: ${preview.startLine}` : ''}</strong>}
    <div ref={scroll} className="llm-proposal-diff llm-attachment-preview" onScroll={event => {
      const box = event.currentTarget
      follow.current = box.scrollHeight - box.clientHeight - box.scrollTop < 16
    }}>
      {source && (preview.kind === 'insert' || preview.kind === 'file'
        ? <CompileFixDiff suggestion={{ path: preview.path || '', docId: '', startLine: preview.startLine || 1, originalLines: [], replacementLines: source.split('\n') }} />
        : <pre className={cursor ? 'llm-insertion-source' : 'llm-chat-file-source'} dir="ltr"><code>{source}</code></pre>)}
    </div>
  </section>
}
