import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  Dispatch,
  MutableRefObject,
  PropsWithChildren,
  SetStateAction,
} from 'react'
import { FixHistoryProvider } from './llm-fix-history'
import CompileFixCard from '../components/llm-compile-fix-card'
import type { EditorView } from '@codemirror/view'
import { useRailContext } from '@/features/ide-react/context/rail-context'
import {
  type AttachedSelection,
  setSelectionAttached,
} from '../extensions/llm-selection'

type Composer = {
  chatModel?: string
  setChatModel: (model: string) => void
  editor: EditorView | null
  setEditor: Dispatch<SetStateAction<EditorView | null>>
  selection: AttachedSelection | null
  readSelection: MutableRefObject<() => AttachedSelection | null>
  setSelection: Dispatch<SetStateAction<AttachedSelection | null>>
  detach: () => void
  draft: string
  setDraft: Dispatch<SetStateAction<string>>
  focusRequest: number
  pdfReviewRequest: { page: number } | null
  requestPdfReview: (page: number) => void
  consumePdfReviewRequest: (request: { page: number }) => void
}

const ComposerContext = createContext<Composer | null>(null)

export default function LLMComposerProvider({ children }: PropsWithChildren) {
  const { openTab } = useRailContext()
  const [chatModel, setChatModel] = useState<string>()
  const [editor, setEditor] = useState<EditorView | null>(null)
  const [selection, setSelection] = useState<AttachedSelection | null>(null)
  const [draft, setDraft] = useState('')
  const [focusRequest, setFocusRequest] = useState(0)
  const [pdfReviewRequest, setPdfReviewRequest] = useState<{ page: number } | null>(null)
  const active = useRef(selection)
  const readSelection = useRef<() => AttachedSelection | null>(() => null)

  useLayoutEffect(() => {
    active.current = selection
    return () => {
      active.current = null
    }
  }, [selection])

  const detach = useCallback(() => {
    if (active.current?.view.dom.isConnected) {
      active.current.view.dispatch({ effects: setSelectionAttached.of(false) })
    }
    active.current = null
    setSelection(null)
  }, [])

  const requestPdfReview = useCallback((page: number) => {
    setPdfReviewRequest({ page })
    setFocusRequest(n => n + 1)
    openTab('llm-chat')
  }, [openTab])

  const consumePdfReviewRequest = useCallback((request: { page: number }) => {
    setPdfReviewRequest(current => current === request ? null : current)
  }, [])

  const value = useMemo(
    () => ({
      editor, setEditor, chatModel, setChatModel,
      selection,
      readSelection,
      setSelection,
      detach,
      draft,
      setDraft,
      focusRequest, pdfReviewRequest, requestPdfReview, consumePdfReviewRequest,
    }),
    [editor, chatModel, selection, detach, draft, focusRequest, pdfReviewRequest, requestPdfReview, consumePdfReviewRequest]
  )

  return (
    <ComposerContext.Provider value={value}>
      <FixHistoryProvider editor={editor} chatModel={chatModel} render={fix => (
        <CompileFixCard key={fix.entry.key} entry={fix.entry} projectId={fix.projectId} retained={fix} />
      )}>
        {children}
      </FixHistoryProvider>
    </ComposerContext.Provider>
  )
}

export function useOptionalLLMComposer() {
  return useContext(ComposerContext)
}

export function useLLMComposer() {
  const context = useOptionalLLMComposer()
  if (!context) throw new Error('LLM composer requires LLMComposerProvider')
  return context
}
