import { useCallback, useContext, useLayoutEffect, useRef } from 'react'
import type { EditorView } from '@codemirror/view'
import { EditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import { documentId } from '../extensions/llm-selection'

// Opening a document can resolve before React has attached the new editor.
// Wait for both identities. Never dispatch against a previous or interim view.
export function useLLMTargetDocument(editor?: EditorView | null, activeId?: string | null) {
  const manager = useContext(EditorManagerContext)
  const current = useRef({ editor, activeId, manager })
  const pending = useRef<{ check: () => void; cancel: () => void }>()
  useLayoutEffect(() => {
    current.current = { editor, activeId, manager }
    pending.current?.check()
  }, [editor, activeId, manager])
  useLayoutEffect(() => () => pending.current?.cancel(), [])

  return useCallback((id: string, signal?: AbortSignal): Promise<EditorView | undefined> => {
    const ready = () => {
      const { editor, activeId } = current.current
      return editor?.dom.isConnected && activeId === id && editor.state.facet(documentId) === id ? editor : undefined
    }
    const { manager } = current.current
    if (!id || signal?.aborted || pending.current) return Promise.resolve(undefined)
    const view = ready()
    if (view || !manager || manager.isLoading) return Promise.resolve(view)
    return new Promise(resolve => {
      let opened = false
      const finish = (view?: EditorView) => {
        if (pending.current?.cancel !== cancel) return
        clearTimeout(timeout)
        signal?.removeEventListener('abort', cancel)
        pending.current = undefined
        resolve(view)
      }
      const cancel = () => finish()
      const check = () => {
        const view = ready()
        if (opened && view) finish(view)
      }
      const timeout = setTimeout(cancel, 15000)
      pending.current = { check, cancel }
      signal?.addEventListener('abort', cancel, { once: true })
      async function open() {
        const doc = await manager?.openDocWithId(id, { keepCurrentView: true })
        if (!doc) return cancel()
        opened = true
        check()
      }
      void open().catch(cancel)
    })
  }, [])
}
