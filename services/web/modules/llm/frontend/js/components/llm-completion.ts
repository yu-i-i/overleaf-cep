// LLM Inline Completion for CodeMirror
// Adapted from lcpu-club/overleaf — provides ghost text inline suggestions
// Uses the module's /project/:id/llm/completion endpoint

import {
  Extension,
  StateEffect,
  StateField,
  Prec,
} from '@codemirror/state'
import {
  EditorView,
  ViewPlugin,
  ViewUpdate,
  Decoration,
  DecorationSet,
  WidgetType,
  keymap,
} from '@codemirror/view'
import getMeta from '@/utils/meta'
import { DEFAULT_LIMITS } from '../../../common/advanced-limits.mjs'
import { loadLLMFeatures } from '../hooks/use-llm-features'

type Suggestion = {
  from: number
  text: string
}

async function requestCompletion(
  leftContext: string,
  rightContext: string,
  language: string,
  signal: AbortSignal
): Promise<string | undefined> {
  try {
    const projectId = getMeta('ol-project_id')
    const res = await fetch(`/project/${projectId}/llm/completion`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': getMeta('ol-csrfToken'),
      },
      credentials: 'same-origin',
      body: JSON.stringify({ leftContext, rightContext, language, maxLength: 60 }),
      signal,
    })
    if (!res.ok) return
    const result = await res.json()
    if (result?.success === true && typeof result.data === 'string') return result.data
  } catch {
    // Cancellation, unavailable service or malformed reply. Leave the editor unchanged.
  }
}

const setSuggestionEffect = StateEffect.define<Suggestion | null>()

const suggestionField = StateField.define<Suggestion | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setSuggestionEffect)) return e.value
    }

    if (!value) return value
    if (tr.docChanged) {
      let changeCount = 0
      let isSimpleInsertion = true
      let insertedText = ''
      let changeFrom = -1

      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        changeCount++
        const text = inserted.toString()
        if (fromA !== toA || text.includes('\n')) {
          isSimpleInsertion = false
        }
        insertedText += text
        if (changeFrom === -1) changeFrom = fromA
      })

      const shouldUpdate =
        isSimpleInsertion &&
        changeCount === 1 &&
        changeFrom === value.from &&
        insertedText.length > 0 &&
        value.text.startsWith(insertedText)

      if (shouldUpdate) {
        const newText = value.text.slice(insertedText.length)
        if (newText.length > 0) {
          const newFrom = value.from + insertedText.length
          return {
            from: newFrom,
            text: newText,
          }
        }
      }
      return null
    }

    if (
      tr.selection &&
      (!tr.selection.main.empty || tr.selection.main.from !== value.from)
    ) {
      return null
    }

    return value
  },
  provide: f => [
    EditorView.decorations.compute([f], state => {
      const suggestion = state.field(f)
      return suggestion
        ? renderGhostDecorations(suggestion)
        : Decoration.none
    }),
  ],
})

// =================================================================================
// UI Widgets & Decorations
// =================================================================================

class GhostTextWidget extends WidgetType {
  private static readonly MAX_PREVIEW_LINES = 3

  constructor(readonly text: string) {
    super()
  }

  eq(other: GhostTextWidget) {
    return this.text === other.text
  }

  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-ghostText'

    let text = this.text
    const lines = text.split('\n')
    if (lines.length > GhostTextWidget.MAX_PREVIEW_LINES) {
      text = lines.slice(0, GhostTextWidget.MAX_PREVIEW_LINES).join('\n') + '\n...'
    }

    span.textContent = text
    return span
  }
}

function renderGhostDecorations(s: Suggestion): DecorationSet {
  return Decoration.set([
    Decoration.widget({
      widget: new GhostTextWidget(s.text),
      side: 1,
    }).range(s.from),
  ])
}

// =================================================================================
// Core Plugin Logic
// =================================================================================

class InlineCompletionPlugin {
  private view: EditorView

  private config = {
    language: 'latex',
    debounceMs: DEFAULT_LIMITS.completionDelayMs,
    maxLeftLines: 10,
    maxRightLines: 2,
  }

  private debounceTimer: number | null = null
  private requestAbortController: AbortController | null = null

  private isComposing = false
  private readonly compositionStartHandler: () => void
  private readonly compositionEndHandler: () => void

  constructor(view: EditorView) {
    this.view = view
    void loadLLMFeatures().then(({ completionDelayMs }) => {
      this.config.debounceMs = completionDelayMs
    })

    this.compositionStartHandler = () => {
      this.isComposing = true
      this.cancel()
    }
    this.compositionEndHandler = () => {
      this.isComposing = false
      // Use the same cancellable timer as typing. An idle callback
      // could otherwise restart a request after Escape or destruction.
      if (this.view.state.selection.main.empty) this.debounceTrigger()
    }
    this.setupCompositionListeners()
  }

  update(update: ViewUpdate) {
    if (this.isComposing || !update.state.selection.main.empty) {
      this.cancelRequest()
      return
    }

    // A superseded request should stop before the next debounce expires.
    // The state field already trims a suggestion when its prefix is typed.
    if (update.docChanged || update.selectionSet) this.cancelRequest()
    if (shouldTriggerOnInsertion(update, 30) && !update.state.field(suggestionField, false)) {
      this.debounceTrigger()
    }
  }

  destroy() {
    this.teardownCompositionListeners()
    this.cancelRequest()
  }

  private setupCompositionListeners() {
    this.view.dom.addEventListener(
      'compositionstart',
      this.compositionStartHandler
    )
    this.view.dom.addEventListener(
      'compositionend',
      this.compositionEndHandler
    )
  }

  private teardownCompositionListeners() {
    this.view.dom.removeEventListener(
      'compositionstart',
      this.compositionStartHandler
    )
    this.view.dom.removeEventListener(
      'compositionend',
      this.compositionEndHandler
    )
  }

  private debounceTrigger() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = window.setTimeout(() => {
      this.trigger().catch(err => {
        console.error('[LLM-Completion] Unhandled error in trigger:', err)
      })
    }, this.config.debounceMs)
  }

  triggerManual() {
    this.trigger().catch(err => {
      console.error('[LLM-Completion] Unhandled error in manual trigger:', err)
    })
  }

  private async trigger() {
    this.cancel()

    if (this.isComposing || !this.view.state.selection.main.empty) return

    const pos = this.view.state.selection.main.head
    const { leftContext, rightContext } = computeContexts(
      this.view,
      pos,
      this.config.maxLeftLines,
      this.config.maxRightLines
    )

    const controller = new AbortController()
    this.requestAbortController = controller
    const text = await requestCompletion(
      leftContext, rightContext, this.getCurrentFileLanguage(), controller.signal
    )

    // Every document or selection change invalidates this controller.
    if (controller !== this.requestAbortController) return
    this.requestAbortController = null
    if (!text || this.view.state.selection.main.head !== pos) return

    this.view.dispatch({
      effects: setSuggestionEffect.of({ from: pos, text }),
    })
  }

  accept(): boolean {
    const suggestion = this.view.state.field(suggestionField, false)
    if (!suggestion) return false

    if (this.view.state.selection.main.head !== suggestion.from) {
      this.cancel()
      return false
    }

    this.view.dispatch({
      changes: { from: suggestion.from, insert: suggestion.text },
      selection: { anchor: suggestion.from + suggestion.text.length },
      effects: setSuggestionEffect.of(null),
    })
    return true
  }

  private cancelRequest() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }

    if (this.requestAbortController) {
      this.requestAbortController.abort()
      this.requestAbortController = null
    }
  }

  cancel() {
    this.cancelRequest()
    if (this.view.state.field(suggestionField, false)) {
      this.view.dispatch({ effects: setSuggestionEffect.of(null) })
    }
  }

  private getCurrentFileLanguage(): string {
    if (typeof document === 'undefined') return this.config.language
    try {
      const selectedItem = document.querySelector(
        '.file-tree li.selected span'
      )
      const fileName = selectedItem?.textContent?.trim() || ''
      const parts = fileName.split('.')
      if (parts.length > 1) {
        return parts.pop()!
      }
    } catch {
      // ignore
    }
    return this.config.language
  }
}

// =================================================================================
// Helpers
// =================================================================================

function computeContexts(
  view: EditorView,
  pos: number,
  maxLeftLines: number,
  maxRightLines: number
) {
  const doc = view.state.doc
  const currentLine = doc.lineAt(pos)

  const leftStartLine = Math.max(1, currentLine.number - maxLeftLines)
  const leftStartPos = doc.line(leftStartLine).from
  const leftContext = doc.sliceString(leftStartPos, pos)

  const rightEndLine = Math.min(
    doc.lines,
    currentLine.number + maxRightLines
  )
  const rightEndPos = doc.line(rightEndLine).to
  const rightContext = doc.sliceString(pos, rightEndPos)

  return { leftContext, rightContext }
}

function shouldTriggerOnInsertion(
  update: ViewUpdate,
  maxInsertThreshold: number
): boolean {
  if (!update.docChanged) return false

  let insertedTextLength = 0
  let isSimpleInsertion = true

  update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const ins = inserted.toString()
    if (fromA !== toA || ins.includes('\n')) {
      isSimpleInsertion = false
    }
    insertedTextLength += ins.length
  })

  return (
    isSimpleInsertion &&
    insertedTextLength > 0 &&
    insertedTextLength <= maxInsertThreshold
  )
}

// =================================================================================
// Export
// =================================================================================

const INLINE_COMPLETION_PLUGIN = ViewPlugin.define(
  view => new InlineCompletionPlugin(view)
)

export function inlineCompletionExtension(): Extension {
  return [
    suggestionField,
    INLINE_COMPLETION_PLUGIN,
    Prec.highest(
      keymap.of([
        {
          key: 'Tab',
          run: view => view.plugin(INLINE_COMPLETION_PLUGIN)?.accept() ?? false,
        },
        {
          key: 'Mod-Enter',
          run: view => view.plugin(INLINE_COMPLETION_PLUGIN)?.accept() ?? false,
        },
        {
          key: 'Escape',
          run: view => {
            const plugin = view.plugin(INLINE_COMPLETION_PLUGIN)
            if (plugin) {
              plugin.cancel()
              return true
            }
            return false
          },
        },
        {
          key: 'Mod-\\',
          run: view => {
            const plugin = view.plugin(INLINE_COMPLETION_PLUGIN)
            if (plugin) {
              plugin.triggerManual()
              return true
            }
            return false
          },
        },
      ])
    ),
    EditorView.baseTheme({
      '.cm-ghostText': {
          opacity: '0.45',
          color: 'var(--cm-ghost-foreground, #888)',
          pointerEvents: 'none',
          fontFamily: 'inherit',
          fontSize: 'inherit',
          lineHeight: 'inherit',
          fontWeight: 'inherit',
          whiteSpace: 'pre-wrap',
          wordWrap: 'break-word',
          maxWidth: '100%',
          verticalAlign: 'baseline',
      },
  }),
  ]
}
