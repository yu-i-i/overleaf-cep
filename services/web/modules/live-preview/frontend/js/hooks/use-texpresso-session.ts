import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import getMeta from '@/utils/meta'
import { useFileTreeData } from '@/shared/context/file-tree-data-context'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import {
  type SessionFile,
  type SessionState,
  TexpressoSession,
} from '../components/texpresso-viewer/texpresso-session'
import { setTexpressoEditSink } from '../components/texpresso-viewer/edit-bus'
import type { Folder } from '../../../../../types/folder'

export function listProjectFiles(root: Folder): SessionFile[] {
  const files: SessionFile[] = []
  const walk = (folder: Folder, prefix: string) => {
    for (const doc of folder.docs ?? [])
      files.push({ path: prefix + doc.name, kind: 'doc', id: doc._id })
    for (const ref of folder.fileRefs ?? [])
      files.push({ path: prefix + ref.name, kind: 'binary', hash: ref.hash })
    for (const sub of folder.folders ?? []) walk(sub, `${prefix}${sub.name}/`)
  }
  walk(root, '')
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

const IDLE_STATE: SessionState = {
  status: 'connecting',
  revision: 0,
  sequence: 0,
  generation: 0,
  epoch: '',
  pageCount: 0,
  complete: false,
  invalidated: false,
}
const noopSubscribe = () => () => {}

/**
 * Owns one streaming live preview session while `active`. Opens the event
 * stream, keeps the file tree and edits in sync, and closes the session when
 * it is deactivated, unmounted or the page goes away.
 */
export function useTexpressoSession(
  active: boolean,
  generation = 0,
  rootDocId?: string,
  /** The PDF pane is not visible: the session does no work until it is shown again. */
  hidden = false
) {
  const { fileTreeData } = useFileTreeData()
  const { pathInFolder } = useFileTreePathContext()
  const [session, setSession] = useState<TexpressoSession | null>(null)

  const filesRef = useRef<SessionFile[]>([])
  filesRef.current = fileTreeData ? listProjectFiles(fileTreeData) : []
  const pathInFolderRef = useRef(pathInFolder)
  pathInFolderRef.current = pathInFolder
  const rootRef = useRef(rootDocId)
  rootRef.current = rootDocId
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden

  useEffect(() => {
    if (!active) return
    const created = new TexpressoSession({
      projectId: getMeta('ol-project_id') as string,
      csrfToken: getMeta('ol-csrfToken') as string,
      getFiles: () => filesRef.current,
      getRootDocId: () => rootRef.current,
    })
    created.setHidden(hiddenRef.current)
    created.start()
    setSession(created)
    setTexpressoEditSink(({ docId, edits, doc, before, ack, remote }) => {
      const path = pathInFolderRef.current(docId)
      if (path) {
        created.sendEdits(path, edits, doc, before, { ack, remote, docId })
      }
    })
    // A page that enters the back/forward cache keeps its session object, because the
    // browser may restore it without remounting. The server's engine is freed in the meantime.
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) created.suspendForPageCache()
      else created.close()
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) created.resumeFromPageCache()
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      setTexpressoEditSink(null)
      created.close()
      setSession(null)
    }
  }, [active, generation])

  useEffect(() => {
    session?.setHidden(hidden)
  }, [session, hidden])

  // File tree changes (add, remove, rename, upload): resync, debounced.
  // The root document is part of the key: switching roots changes no file but needs a new snapshot.
  const filesKey = JSON.stringify(filesRef.current)
  useEffect(() => {
    session?.scheduleFilesSync()
  }, [session, filesKey, rootDocId])

  const state = useSyncExternalStore(
    session ? listener => session.subscribe(listener) : noopSubscribe,
    () => (session ? session.getState() : IDLE_STATE)
  )

  return { session, state }
}
