import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type Dispatch, type PropsWithChildren, type SetStateAction, type ReactNode,
} from 'react'
import type { EditorView } from '@codemirror/view'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { LogEntry } from '@/features/pdf-preview/util/types'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'
import MaterialIcon from '@/shared/components/material-icon'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import { releaseCompileFix, type CompileFixSuggestion } from '../utils/llm-compile-edit'

export type FixResult = {
  explanation: string
  isolated?: boolean
  suggestion: CompileFixSuggestion | null
  canApply: boolean
  inspectedPage?: number
}

export type Fix = {
  result: FixResult
  projectId: string
  entry: LogEntry
  hint: boolean
  review?: Review
}

type Status = { applied: boolean; busy?: boolean; error?: string }
type Review = ReturnType<typeof createReview>
type History = {
  chatModel?: string
  editor: EditorView | null
  last?: Fix
  setLast: Dispatch<SetStateAction<Fix | undefined>>
  reviewFor: (suggestion: CompileFixSuggestion) => Review
  expanded: boolean
}
export const FixHistoryContext = createContext<History | null>(null)

// Separate the lifetime of a reviewed edit from the single history slot.
// Several diagnostics can propose exactly the same change to the same snapshot.
function createReview(suggestion: CompileFixSuggestion, remove: () => void) {
  const listeners = new Set<() => void>()
  let status: Status = { applied: false }
  // The pin can take over a row's subscription, even during an Apply.
  function disposeIfUnused() {
    if (listeners.size || status.busy) return
    releaseCompileFix(suggestion)
    remove()
  }
  const review = {
    suggestion,
    appliedIds: new Set<string>(),
    getStatus: () => status,
    update(patch: Partial<Status>) {
      status = { ...status, ...patch }
      listeners.forEach(listener => listener())
      if (!listeners.size) queueMicrotask(disposeIfUnused)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) queueMicrotask(disposeIfUnused)
      }
    },
  }
  return review
}

const emptySubscribe = () => () => {}
const emptyStatus = () => undefined

export function useFixStatus(review?: Review) {
  return useSyncExternalStore<Status | undefined>(
    review?.subscribe ?? emptySubscribe,
    review?.getStatus ?? emptyStatus,
    emptyStatus
  )
}

function sameEdit(a: CompileFixSuggestion, b: CompileFixSuggestion) {
  return a.length === b.length && a.every(first => {
    const second = b.find(doc => doc.docId === first.docId)
    return second && first.snapshot === second.snapshot && first.changes.length === second.changes.length &&
      first.changes.every(({ from, to, replacement }, index) => {
        const change = second.changes[index]
        return from === change.from && to === change.to && replacement === change.replacement
      })
  })
}

// The module's log extension is mounted per row. The viewer can replace
// every row (including the last one), so the retained card belongs to the
// editor session and has its own mount point above the filtered entries.
function useLogHeader(enabled: boolean) {
  const [host, setHost] = useState<HTMLDivElement>()
  useLayoutEffect(() => {
    if (!enabled) return
    const node = document.createElement('div')
    const selector = '.new-error-logs .logs-pane-content'
    document.querySelector(selector)?.prepend(node)
    setHost(node)
    const observer = new MutationObserver(records => {
      if (node.isConnected) {
        if (node.previousElementSibling) node.parentElement?.prepend(node)
        return
      }
      // While the PDF is visible, avoid scanning the whole editor on typing.
      for (const record of records) {
        for (const added of Array.from(record.addedNodes)) {
          if (!(added instanceof Element)) continue
          const pane = added.matches(selector) ? added : added.querySelector(selector)
          if (pane) {
            pane.prepend(node)
            return
          }
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      node.remove()
    }
  }, [enabled])
  return host
}

export function FixHistoryProvider({ children, editor, chatModel, render }: PropsWithChildren<{
  chatModel?: string
  editor: EditorView | null
  render: (fix: Fix) => ReactNode
}>) {
  const { t } = useTranslation()
  const compile = useContext(DetachCompileContext)
  const [last, setLast] = useState<Fix>()
  const [expanded, setExpanded] = useState(false)
  const host = useLogHeader(!!last)
  const reviews = useRef(new Set<Review>())
  const reviewFor = useCallback((suggestion: CompileFixSuggestion) => {
    for (const review of reviews.current) {
      if (sameEdit(review.suggestion, suggestion)) return review
    }
    const review = createReview(suggestion, () => reviews.current.delete(review))
    reviews.current.add(review)
    return review
  }, [])
  // Keep the pinned review alive even with no log rows mounted.
  useFixStatus(last?.review)
  useEffect(() => setExpanded(false), [last?.entry])
  const toggle = useCallback(() => setExpanded(open => !open), [])
  const suggestion = last?.result.suggestion
  const first = suggestion?.[0].changes[0].diff
  return (
    <FixHistoryContext.Provider value={{ last, setLast, expanded, editor, chatModel, reviewFor }}>
      {children}
      {last && suggestion && first && host && createPortal(
        <section className="log-entry llm-last-fix">
          <header className="log-entry-header-card">
            <button type="button" className="log-entry-header-button llm-last-fix-toggle"
              aria-expanded={expanded} onClick={toggle}>
              <MaterialIcon className="log-entry-expand-icon" type={expanded ? 'expand_more' : 'history'} />
              <span className="log-entry-header-content">
                <strong className="log-entry-header-text">{t('last_suggested_fix')}</strong>
                <span className="log-entry-location"><bdi dir="ltr">
                  {suggestion.map(doc => './' + doc.path + ', ' + doc.changes[0].diff.startLine).join(' · ')}
                </bdi></span>
              </span>
            </button>
            <div className="log-entry-header-actions">
              {expanded ? compile && <OLIconButton variant="ghost" icon="my_location"
                accessibilityLabel={t('go_to_code_location')}
                onClick={() => compile.syncToEntry({ file: './' + first.path, line: first.startLine })} />
                : <OLButton variant="secondary" size="sm" onClick={toggle}>{t('reopen')}</OLButton>}
            </div>
          </header>
          {expanded && <>
            <div className="horizontal-divider" />
            <div className="log-entry-content">
              <div className="log-entry-formatted-content">{render(last)}</div>
            </div>
          </>}
        </section>, host
      )}
    </FixHistoryContext.Provider>
  )
}
