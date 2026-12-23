import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { EditorView } from '@codemirror/view'
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useFloating,
} from '@floating-ui/react'
import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import OLButton from '@/shared/components/ol/ol-button'
import LLMPopupThinking from './llm-popup-thinking'
import { renderPopupMarkdown } from '../utils/llm-popup-markdown'
import getMeta from '@/utils/meta'
import { selectionActions } from '../../../common/selection-actions.mjs'
import {
  type AttachedSelection,
  replaceSelection,
} from '../extensions/llm-selection'
import LLMSelectionDiff from './llm-selection-diff'
import '../../stylesheets/llm-selection-menu.scss'

type Action = (typeof selectionActions)[number]

export default function LLMToolbar({
  target,
  onClose,
}: {
  target: AttachedSelection
  onClose: () => void
}) {
  const { t } = useTranslation()
  const actionLabels = {
    paraphrase: t('llm_ask_ai_action_paraphrase'),
    concise: t('llm_ask_ai_action_concise'),
    academic: t('llm_ask_ai_action_academic'),
    proofread: t('llm_ask_ai_action_proofread'),
    summarize: t('llm_ask_ai_action_summarize'),
    explain: t('llm_ask_ai_action_explain'),
  }
  const { view } = target
  const [action, setAction] = useState<Action | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState(false)
  const [copied, setCopied] = useState(false)
  const request = useRef<AbortController | null>(null)
  const answerRef = useRef<HTMLDivElement>(null)
  const editRef = useRef<HTMLTextAreaElement>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const { refs, floatingStyles, isPositioned } = useFloating({
    open: true,
    placement: 'bottom-start',
    strategy: 'fixed',
    middleware: [offset(6), flip(), shift({ padding: 8, crossAxis: true })],
    whileElementsMounted: autoUpdate,
  })

  useLayoutEffect(() => {
    refs.setPositionReference({
      contextElement: view.contentDOM,
      getBoundingClientRect() {
        const { from, to } = view.state.selection.main
        const start = view.coordsAtPos(from)
        const end = view.coordsAtPos(to, -1)
        const edge = view.scrollDOM.getBoundingClientRect()
        if (!start && !end) return edge
        const left = Math.max(
          edge.left,
          Math.min(start?.left ?? end!.left, edge.right)
        )
        const top = Math.max(
          edge.top,
          Math.min(start?.top ?? end!.top, edge.bottom)
        )
        const bottom = Math.min(
          edge.bottom,
          Math.max(top, end?.bottom ?? start!.bottom)
        )
        return new DOMRect(left, top, 0, Math.max(0, bottom - top))
      },
    })
  }, [refs, view])

  useLayoutEffect(() => {
    if (!isPositioned) return
    if (editing) editRef.current?.focus({ preventScroll: true })
    else if (!action)
      menuRef.current
        ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        ?.focus({ preventScroll: true })
    else menuRef.current?.focus({ preventScroll: true })
  }, [action, isPositioned, editing])

  useEffect(() => {
    if (action) return
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose()
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [action, onClose])

  useEffect(
    () => () => {
      request.current?.abort()
    },
    []
  )
  function close() {
    request.current?.abort()
    onClose()
    view.focus()
  }

  async function choose(preset: Action) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setAction(preset)
    setError(false)
    try {
      const projectId = getMeta('ol-project_id')
      const response = await fetch(
        `/project/${projectId}/llm/selection-action`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': getMeta('ol-csrfToken'),
          },
          credentials: 'same-origin',
          signal: controller.signal,
          body: JSON.stringify({
            action: preset.key,
            text: target.text,
          }),
        }
      )
      if (!response.ok) throw new Error(String(response.status))
      const data = await response.json()
      if (typeof data.text !== 'string')
        throw new Error('Invalid editor action response')
      if (!controller.signal.aborted) setResult(data.text)
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  function accept() {
    if (result !== null && replaceSelection(target, result)) close()
    else setError(true)
  }

  async function copy() {
    if (result === null || !answerRef.current) return
    try {
      await navigator.clipboard.writeText(result)
      setCopied(true)
    } catch {
      // On HTTP installations leave the answer selected for the native copy command.
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(answerRef.current)
      selection?.removeAllRanges()
      selection?.addRange(range)
      setCopied(document.execCommand('copy'))
    }
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (action) return
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        'button:not(:disabled)'
      )
    )
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    switch (event.key) {
      case 'ArrowDown':
        buttons[(index + 1) % buttons.length]?.focus()
        break
      case 'ArrowUp':
        buttons[(index - 1 + buttons.length) % buttons.length]?.focus()
        break
      case 'Home':
        buttons[0]?.focus()
        break
      case 'End':
        buttons[buttons.length - 1]?.focus()
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <FloatingPortal>
      <div
        ref={node => {
          menuRef.current = node
          refs.setFloating(node)
        }}
        style={floatingStyles}
        className={action ? 'llm-selection-result' : 'llm-selection-menu'}
        role={action ? 'dialog' : 'menu'}
        tabIndex={-1}
        aria-label={
          action
            ? actionLabels[action.key]
            : t('llm_ask_ai')
        }
        onKeyDown={keyDown}
        onBlur={event => {
          if (
            !action &&
            event.relatedTarget &&
            !event.currentTarget.contains(event.relatedTarget)
          )
            onClose()
        }}
      >
        {!action ? (
          selectionActions.map((preset, index) => (
            <div key={preset.key} role="none">
              {index > 0 && selectionActions[index - 1].kind !== preset.kind && <div role="separator" />}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={
                  preset.kind === 'edit' &&
                  (view.state.readOnly ||
                    !view.state.facet(EditorView.editable))
                }
                onClick={() => choose(preset)}
              >
                <MaterialIcon type={preset.icon} />
                {actionLabels[preset.key]}
              </button>
            </div>
          ))
        ) : (
          <>
            <header>
              <MaterialIcon type={action.icon} />
              {actionLabels[action.key]}
            </header>
            {error ? (
              <p role="alert">
                {result === null
                  ? t('something_went_wrong_server')
                  : t('llm_selection_edit_unavailable')}
              </p>
            ) : result === null ? (
              <LLMPopupThinking />
            ) : action.kind === 'edit' ? (
              <>
                <LLMSelectionDiff original={target.text} replacement={result} />
                {editing && (
                  <textarea
                    ref={editRef}
                    value={result}
                    aria-label={t('suggestion')}
                    onChange={event => setResult(event.target.value)}
                    rows={5}
                  />
                )}
              </>
            ) : (
              <div
                ref={answerRef}
                className="llm-selection-answer"
                dangerouslySetInnerHTML={{ __html: renderPopupMarkdown(result) }}
              />
            )}
            <footer>
              {!error && result !== null && action.kind === 'edit' ? (
                <>
                  <OLButton size="sm" variant="secondary" onClick={close}>
                    {t('reject')}
                  </OLButton>
                  {!editing && (
                    <OLButton
                      size="sm"
                      variant="secondary"
                      onClick={() => setEditing(true)}
                    >
                      {t('edit')}
                    </OLButton>
                  )}
                  <OLButton size="sm" variant="primary" onClick={accept}>
                    {t('accept')}
                  </OLButton>
                </>
              ) : (
                <>
                  <OLButton size="sm" variant="secondary" onClick={close}>
                    {t('close')}
                  </OLButton>
                  {!error && result !== null && action.kind === 'info' && (
                    <OLButton size="sm" variant="primary" onClick={copy}>
                      {copied ? t('copied') : t('copy')}
                    </OLButton>
                  )}
                </>
              )}
            </footer>
          </>
        )}
      </div>
    </FloatingPortal>
  )
}
