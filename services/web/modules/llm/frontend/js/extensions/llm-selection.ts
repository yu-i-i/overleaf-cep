import {
  type ChangeDesc,
  type Text,
  EditorState,
  Facet,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import getMeta from '@/utils/meta'

export const documentId = Facet.define<string, string | undefined>({
  combine: values => values[0],
})

type Range = { from: number; to: number; text: string; id: object }
export type AttachedSelection = Range & { view: EditorView; location: string }

export const setSelectionAttached = StateEffect.define<boolean>()

function selectedRange(state: EditorState): Range | null {
  const { from, to, empty } = state.selection.main
  return empty ? null : { from, to, text: state.sliceDoc(from, to), id: {} }
}

type Bounds = { from: number; to: number; strictPoint?: boolean }

function mapBounds(range: Bounds, changes: ChangeDesc): Bounds | null {
  if (range.from === range.to) {
    let removed = false
    changes.iterChangedRanges((from, to) => {
      if (from <= range.from && (range.strictPoint ? range.from <= to : range.from < to)) removed = true
    })
    if (removed) return null
    const pos = changes.mapPos(range.from, 1)
    return { ...range, from: pos, to: pos }
  }
  let touched = false
  changes.iterChangedRanges((from, to) => {
    if (from < range.to && to > range.from) touched = true
  })
  return touched
    ? null
    : {
        from: changes.mapPos(range.from, 1),
        to: changes.mapPos(range.to, -1),
      }
}

export const attachedRange = StateField.define<Range | null>({
  create: selectedRange,
  update(previous, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSelectionAttached)) {
        return effect.value ? (previous ?? selectedRange(tr.state)) : null
      }
    }
    if (!tr.docChanged && !tr.selection) return previous
    const { from, to, empty } = tr.newSelection.main
    if (empty) return null

    // A CodeMirror popup dismissal can re-dispatch exactly the same selection.
    if (
      !previous &&
      tr.newSelection.eq(tr.startState.selection.map(tr.changes))
    ) {
      return null
    }
    if (previous) {
      const mapped = tr.docChanged ? mapBounds(previous, tr.changes) : previous
      if (mapped && from === mapped.from && to === mapped.to) {
        return from === previous.from && to === previous.to
          ? previous
          : { ...previous, from, to }
      }
    }
    return selectedRange(tr.state)
  },
})

// A chat card may outlive the editor highlight. Track its original range
// independently, dropping it if an intervening edit touches the excerpt.
const reviewSession = StateField.define<symbol>({ create: () => Symbol(), update: value => value })
export type ReviewTarget = {
  view: EditorView
  key: symbol
  saved?: { docId: string; doc: Text; bounds: Bounds; session: symbol }
}
const track = StateEffect.define<{ key: symbol; bounds: Bounds }>()
const forget = StateEffect.define<symbol>()
const reviewRanges = StateField.define<ReadonlyMap<symbol, Bounds>>({
  create: () => new Map(),
  update(value, tr) {
    if (!tr.docChanged && !tr.effects.some(e => e.is(track) || e.is(forget)))
      return value
    if (!value.size && !tr.effects.some(e => e.is(track))) return value
    const next = new Map(value)
    if (tr.docChanged) {
      for (const [key, bounds] of value) {
        const mapped = mapBounds(bounds, tr.changes)
        if (mapped) next.set(key, mapped)
        else next.delete(key)
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(track)) next.set(effect.value.key, effect.value.bounds)
      else if (effect.is(forget)) next.delete(effect.value)
    }
    return next
  },
})

export function releaseReview({ view, key }: ReviewTarget) {
  if (view.dom.isConnected && view.state.field(reviewRanges, false)?.has(key)) {
    view.dispatch({ effects: forget.of(key) })
  }
}

const insertionListeners = new WeakMap<EditorView, Set<() => void>>()

export function subscribeInsertionChanges(view: EditorView, listener: () => void) {
  const listeners = insertionListeners.get(view) || new Set<() => void>()
  listeners.add(listener)
  insertionListeners.set(view, listeners)
  return () => { listeners.delete(listener) }
}

export function extension({
  currentDoc,
}: {
  currentDoc: { currentDoc: { doc_id: string } }
}) {
  if (!getMeta('ol-ExposedSettings')?.llmEnabled) return []
  return [
    documentId.of(currentDoc.currentDoc.doc_id),
    attachedRange,
    reviewSession,
    reviewRanges,
    EditorView.updateListener.of(update => {
      if (update.docChanged || update.selectionSet) insertionListeners.get(update.view)?.forEach(listener => listener())
    }),
  ]
}

export function selectionLocation(
  state: EditorState,
  range: Range,
  path: string
) {
  const first = state.doc.lineAt(range.from).number
  const last = state.doc.lineAt(range.to - 1).number
  return `${path}: ${first === last ? first : `${first}-${last}`}`
}

export function replaceSelection(
  target: AttachedSelection,
  replacement: string
) {
  const { view } = target
  const range = view.state.field(attachedRange, false)
  return (
    !!range &&
    range.id === target.id &&
    replaceRange(view, range, target.text, replacement)
  )
}

export function trackInsertion(view: EditorView, line?: number): ReviewTarget | undefined {
  if (!view.dom.isConnected || !view.state.field(reviewRanges, false)) return
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1 || line > view.state.doc.lines)) return
  const pos = line === undefined ? view.state.selection.main.head : view.state.doc.line(line).from
  return trackBounds(view, { from: pos, to: pos })
}

// The range was chosen by the model after reading a request-time snapshot.
// Never anchor its coordinates in a different or already changed document.
export function trackSnapshotReview(view: EditorView, docId: string, snapshot: Text, from: number, to: number): ReviewTarget | undefined {
  if (!view.dom.isConnected || view.state.facet(documentId) !== docId ||
      !view.state.field(reviewRanges, false) || !view.state.doc.eq(snapshot) ||
      !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to || to > snapshot.length) return
  const bounds = { from, to, strictPoint: from === to }
  return savedTarget(view, trackBounds(view, bounds).key, bounds)
}

export type TrackedEdit = { target?: ReviewTarget; original: string; replacement: string }

// A closed editor loses its mapped ranges. Only the exact post-edit document
// can restore them. Within a live session an invalidated range stays invalid.
function savedTarget(view: EditorView, key: symbol, bounds: Bounds): ReviewTarget {
  const docId = view.state.facet(documentId)
  const session = view.state.field(reviewSession, false)
  return { view, key, saved: docId && session ? { docId, doc: view.state.doc, bounds, session } : undefined }
}

function reviewBounds(view: EditorView, target: ReviewTarget) {
  const live = target.view === view && trackedBounds(target)
  if (live) return live
  const saved = target.saved
  const session = view.state.field(reviewSession, false)
  if (saved && session && session !== saved.session &&
      view.state.facet(documentId) === saved.docId && view.state.doc.eq(saved.doc)) return saved.bounds
}

function resolveTrackedEdits(view: EditorView, docId: string, edits: TrackedEdit[]) {
  const state = view.state
  if (!view.dom.isConnected || state.facet(documentId) !== docId || state.readOnly || !state.facet(EditorView.editable) || !edits.length) return undefined
  const resolved: (Bounds & { insert: Text })[] = []
  for (const edit of edits) {
    const range = edit.target && reviewBounds(view, edit.target)
    if (!range || state.sliceDoc(range.from, range.to) !== edit.original) return undefined
    resolved.push({ ...range, insert: state.toText(edit.replacement) })
  }
  // The mapped ranges must remain in original order and non-overlapping.
  if (resolved.some((range, i) => i > 0 && range.from <= resolved[i - 1].to)) return undefined
  return resolved
}

export function canReplaceTrackedEdits(view: EditorView, docId: string, edits: TrackedEdit[]) {
  return !!resolveTrackedEdits(view, docId, edits)
}

// Validate every hunk before changing anything. Apply once, with one editor
// history event, and create tracked undo ranges in the same transaction.
export function replaceTrackedEdits(view: EditorView, docId: string, edits: TrackedEdit[]): ReviewTarget[] | undefined {
  const resolved = resolveTrackedEdits(view, docId, edits)
  if (!resolved) return undefined
  const state = view.state
  const changes = state.changes(resolved)
  const expected = changes.apply(state.doc)
  let delta = 0
  const targets = resolved.map(range => {
    const from = range.from + delta
    const to = from + range.insert.length
    delta += range.insert.length - (range.to - range.from)
    return { key: Symbol(), bounds: { from, to, strictPoint: from === to } }
  })
  view.dispatch({ changes, effects: targets.map(target => track.of(target)), annotations: [Transaction.userEvent.of('input.replace'), isolateHistory.of('full')] })
  if (!view.state.doc.eq(expected)) {
    targets.forEach(({ key }) => releaseReview({ view, key }))
    return undefined
  }
  return targets.map(({ key, bounds }) => savedTarget(view, key, bounds))
}

function trackBounds(view: EditorView, bounds: Bounds): ReviewTarget {
  const key = Symbol()
  view.dispatch({ effects: track.of({ key, bounds }) })
  return { view, key }
}

export function trackedBounds(target: ReviewTarget) {
  if (!target.view.dom.isConnected) return undefined
  return target.view.state.field(reviewRanges, false)?.get(target.key)
}

export function insertionPosition(target: ReviewTarget, view = target.view) {
  return reviewBounds(view, target)?.from
}

// Use the same physical lines as the editor. A whole-line insertion needs
// no removed line; a mid-line insertion shows the original and new line(s).
export function insertionDiff(state: EditorState, pos: number, text: string) {
  const line = state.doc.lineAt(pos)
  const normalized = state.toText(text).toString()
  if (pos === line.from && normalized.endsWith('\n')) {
    return { startLine: line.number, originalLines: [], replacementLines: normalized.slice(0, -1).split('\n') }
  }
  return {
    startLine: line.number,
    originalLines: [line.text],
    replacementLines: (line.text.slice(0, pos - line.from) + normalized + line.text.slice(pos - line.from)).split('\n'),
  }
}

export function insertTracked(target: ReviewTarget, text: string): ReviewTarget | undefined {
  const pos = insertionPosition(target)
  if (pos === undefined || !text || !replaceRange(target.view, { from: pos, to: pos }, '', text, true)) return
  const length = target.view.state.toText(text).length
  target.view.focus()
  const bounds = { from: pos, to: pos + length }
  return savedTarget(target.view, trackBounds(target.view, bounds).key, bounds)
}

export function undoTracked(target: ReviewTarget, text: string, view = target.view) {
  const range = reviewBounds(view, target)
  if (!range || !replaceRange(view, range, text, '')) return false
  releaseReview(target)
  return true
}

function replaceRange(
  view: EditorView,
  range: Bounds,
  original: string,
  replacement: string,
  placeCursor = false
) {
  const state = view.state
  if (
    !view.dom.isConnected ||
    state.readOnly ||
    !state.facet(EditorView.editable) ||
    state.sliceDoc(range.from, range.to) !== original
  )
    return false

  const insert = state.toText(replacement)
  if (insert.eq(state.doc.slice(range.from, range.to))) return true
  const changes = state.changes({ from: range.from, to: range.to, insert })
  const expected = changes.apply(state.doc)
  view.dispatch({
    changes,
    selection: placeCursor ? { anchor: range.from + insert.length } :
      state.selection.main.from === range.from &&
      state.selection.main.to === range.to
        ? { anchor: range.from, head: range.from + insert.length }
        : undefined,
    annotations: [
      Transaction.userEvent.of('input.replace'),
      isolateHistory.of('full'),
    ],
  })
  return view.state.doc.eq(expected)
}
