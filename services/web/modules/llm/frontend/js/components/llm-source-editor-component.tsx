import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
import {
  useCodeMirrorStateContext,
  useCodeMirrorViewContext,
} from '@/features/source-editor/components/codemirror-context'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import { useEditorOpenDocContext } from '@/features/ide-react/context/editor-open-doc-context'
import getMeta from '@/utils/meta'
import { EditorView } from '@codemirror/view'
import { useLLMComposer } from '../context/llm-composer-context'
import {
  attachedRange,
  documentId,
  selectionLocation,
  setSelectionAttached,
} from '../extensions/llm-selection'
import { useLLMFeatures } from '../hooks/use-llm-features'
import { openSelectionMenuEvent } from './llm-selection-action'
import LLMToolbar from './llm-toolbar'

export default function LLMSourceEditorComponent() {
  const view = useCodeMirrorViewContext()
  const state = useCodeMirrorStateContext()
  const { currentDocumentId, openDocName } = useEditorOpenDocContext()
  const { pathInFolder } = useFileTreePathContext()
  const { loaded, chatEnabled } = useLLMFeatures()
  const { setSelection, readSelection, setEditor } = useLLMComposer()
  const [menuTarget, setMenuTarget] = useState<object | null>(null)

  const docId = state.facet(documentId)
  const path = useMemo(
    () =>
      docId &&
      docId === currentDocumentId &&
      (pathInFolder(docId) || openDocName),
    [docId, currentDocumentId, pathInFolder, openDocName]
  )
  const enabled =
    !!getMeta('ol-ExposedSettings')?.llmEnabled && loaded && chatEnabled
  const range = state.field(attachedRange, false)
  const writable = enabled && !!path && !state.readOnly && state.facet(EditorView.editable)
  useLayoutEffect(() => {
    if (!writable) return
    setEditor(view)
    return () => setEditor(current => current === view ? null : current)
  }, [view, writable, docId, setEditor])
  const location = path && range && selectionLocation(state, range, path)

  // A Send click may precede React's next CodeMirror render. Resolve the
  // actual range in the current file at submission time.
  const currentSelection = useCallback(() => {
    const live = view.state
    const selected = live.field(attachedRange, false)
    if (
      !enabled ||
      !path ||
      !selected ||
      !view.dom.isConnected ||
      live.facet(documentId) !== docId
    )
      return null
    return {
      ...selected,
      view,
      location: selectionLocation(live, selected, path),
    }
  }, [view, enabled, docId, path])

  useLayoutEffect(() => {
    readSelection.current = currentSelection
    return () => {
      if (readSelection.current === currentSelection)
        readSelection.current = () => null
    }
  }, [currentSelection, readSelection])

  // Chat can retain the editor selection while focus is in the composer.
  useLayoutEffect(() => {
    setSelection(
      enabled && range && location ? { ...range, view, location } : null
    )
  }, [view, location, range, enabled, setSelection])

  useLayoutEffect(
    () => () => {
      setSelection(previous => (previous?.view === view ? null : previous))
    },
    [view, setSelection]
  )

  useEffect(() => {
    if (!enabled || !path) return
    const open = () => {
      if (view.state.selection.main.empty) return
      view.dispatch({
        effects: setSelectionAttached.of(true),
        selection: view.state.selection,
      })
      setMenuTarget(view.state.field(attachedRange, false)?.id ?? null)
    }
    view.dom.addEventListener(openSelectionMenuEvent, open)
    return () => view.dom.removeEventListener(openSelectionMenuEvent, open)
  }, [view, path, enabled])

  if (!enabled || !location || !range || range.id !== menuTarget) return null
  return (
    <LLMToolbar
      target={{ ...range, view, location }}
      onClose={() => setMenuTarget(null)}
    />
  )
}
