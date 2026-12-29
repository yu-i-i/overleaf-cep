import { ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEditorManagerContext } from '@/features/ide-react/context/editor-manager-context'
import { useProjectSettingsContext } from '@/features/ide-settings/context/project-settings-context'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import { useDetachCompileContext as useCompileContext } from '@/shared/context/detach-compile-context'
import { useLayoutContext } from '@/shared/context/layout-context'
import useEventListener from '@/shared/hooks/use-event-listener'
import { claimViewerNavigation } from '@/features/pdf-preview/util/viewer-navigation'
import { useLivePreviewFollowCursor } from '../hooks/use-live-preview-switch'
import { useTexpressoSession } from '../hooks/use-texpresso-session'
import OLButton from '@/shared/components/ol/ol-button'
import Notification from '@/shared/components/notification'
import PdfViewerControlsToolbar from '@/features/pdf-preview/components/pdf-viewer-controls-toolbar'
import {
  CursorFollower,
  TexpressoPageList,
  ZOOM_FACTOR,
  clampZoom,
  type PageBounds,
  type PageHighlight,
  type PageRequestOptions,
  type ShownImage,
  type TexpressoPageListHandle,
  type ZoomMode,
} from './texpresso-viewer'
import {
  showFileErrorToast,
  showSynctexNoFileToast,
  showSynctexRequestErrorToast,
} from '@/features/pdf-preview/components/synctex-toasts'
import { isStaleError } from './texpresso-viewer/types'

/** Without a page or an error this long after start, say so instead of showing "Starting" forever. */
const START_TIMEOUT_MS = 60_000
const HIGHLIGHT_MS = 5000
const FOLLOW_DEBOUNCE_MS = 150
const FOLLOW_SUSPEND_MS = 1500

function toBounds(rect: unknown): PageBounds | null {
  if (Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite)) {
    return rect as PageBounds
  }
  const r = rect as Record<string, number> | null
  if (r && Number.isFinite(r.x) && Number.isFinite(r.y)) {
    const w = r.width ?? r.w
    const h = r.height ?? r.h
    if (Number.isFinite(w) && Number.isFinite(h)) {
      return [r.x, r.y, r.x + w, r.y + h]
    }
  }
  return null
}

const RETRY_DELAYS_MS = [250, 600]

/**
 * The engine has a single request slot, so a forward search can be superseded
 * by a page render (HTTP 409). Retry shortly instead of failing.
 */
async function forwardWithRetry<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send()
    } catch (error) {
      const status = (error as { status?: number } | null)?.status
      if (status !== 409 || attempt >= RETRY_DELAYS_MS.length) throw error
      await new Promise(resolve =>
        window.setTimeout(resolve, RETRY_DELAYS_MS[attempt])
      )
    }
  }
}

function findAuxBuild(
  pdfFile: { build?: string } | null | undefined,
  fileList: { top?: any[]; other?: any[] } | undefined
): string | undefined {
  const build = pdfFile?.build
  if (!build || !fileList) return undefined
  const files = [...(fileList.top ?? []), ...(fileList.other ?? [])]
  const has = files.some(
    file =>
      (file.path === 'output.bbl' || file.path === 'output.aux') &&
      (!file.build || file.build === build)
  )
  return has ? build : undefined
}

/**
 * The live viewer. LivePreviewViewer mounts it lazily, only while the feature
 * is enabled and switched on. It owns the session and, while it is visible and
 * ready, claims navigation of the PDF pane.
 */
export default function TeXpressoPreview({
  fallback = null,
}: {
  /** The stock PDF viewer, shown (with a retry) while the live preview is unusable. */
  fallback?: ReactNode
}) {
  const { t } = useTranslation()
  const { view, pdfLayout } = useLayoutContext()
  // The host hides the PDF pane without unmounting it (history view, collapsed pane): no work then.
  const hidden = view === 'history' || (pdfLayout === 'flat' && view !== 'pdf')
  const { rootDocId } = useProjectSettingsContext()
  const { getCurrentDocumentId, openDocWithId } = useEditorManagerContext()
  const { findEntityByPath, pathInFolder } = useFileTreePathContext()
  const { darkModePdf, activeOverallTheme, pdfFile, fileList, clsiServerId } =
    useCompileContext()
  const [generation, setGeneration] = useState(0)
  const { session, state } = useTexpressoSession(
    true,
    generation,
    rootDocId,
    hidden
  )
  // Terminal failure: the regular viewer takes over, including navigation, until the user retries.
  const failed = state.status === 'error' || state.status === 'replaced'
  const errorDetail =
    state.errorCode === 'capacity'
      ? t('texpresso_capacity_reached')
      : state.errorCode === 'user-capacity'
        ? t('texpresso_too_many_previews')
        : state.errorCode === 'start-rate-limited'
          ? t('texpresso_starting_too_fast')
          : state.error

  // No page and no error yet: after a while say so instead of spinning forever.
  const texError = state.texStopped === true && state.status !== 'error'
  const waiting =
    state.status !== 'error' &&
    state.status !== 'replaced' &&
    state.status !== 'suspended' &&
    state.pageCount === 0
  const [startTimedOut, setStartTimedOut] = useState(false)
  const timerActive = waiting && !texError && !hidden
  useEffect(() => {
    if (!timerActive) {
      setStartTimedOut(false)
      return
    }
    const timer = setTimeout(() => setStartTimedOut(true), START_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [timerActive, generation])

  // Pass 2 of the bibliography: give the .bbl/.aux of the latest successful compile to the live session.
  const auxBuildId = findAuxBuild(pdfFile, fileList)
  useEffect(() => {
    if (session && state.status === 'ready' && auxBuildId) {
      session.refreshAux({ buildId: auxBuildId, clsiServerId })
    }
  }, [session, state.status, auxBuildId, clsiServerId])

  const [zoom, setZoom] = useState<ZoomMode>('fit-width')
  const [rawScale, setRawScale] = useState<number | null>(null)
  const rawScaleRef = useRef(1)
  const [currentPage, setCurrentPage] = useState(0)
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const [highlights, setHighlights] = useState<PageHighlight[]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const listHandle = useRef<TexpressoPageListHandle>(null)
  const cursor = useRef<{ row: number; column: number } | null>(null)
  const highlightTimer = useRef<number | undefined>(undefined)
  const dark = Boolean(darkModePdf) && activeOverallTheme === 'dark'
  const { follow } = useLivePreviewFollowCursor()

  useEffect(() => () => window.clearTimeout(highlightTimer.current), [])

  const handleScale = useCallback((value: number) => {
    rawScaleRef.current = value
    setRawScale(value)
  }, [])

  const requestPage = useCallback(
    (page: number, pixelWidth: number, options: PageRequestOptions) => {
      if (!session) return Promise.reject(new Error('No session'))
      return session.requestPage(page, pixelWidth, options)
    },
    [session]
  )

  const goToCode = useCallback(
    (file: string, line: number, word?: string) => {
      const entity = findEntityByPath(file.replace(/^\.?\/+/, ''))
      if (entity?.type === 'doc') {
        openDocWithId(entity.entity._id, {
          gotoLine: line,
          selectText: word || undefined,
        })
      } else {
        showFileErrorToast()
      }
    },
    [findEntityByPath, openDocWithId]
  )

  // Forward sync. Automatic syncs (cursor following) scroll only when the target
  // is not fully visible. A manual sync always scrolls.
  const forwardToken = useRef(0)
  const inverseToken = useRef(0)
  const forwardSync = useCallback(
    (following: boolean): Promise<unknown> => {
      const docId = getCurrentDocumentId()
      const path = docId ? pathInFolder(docId) : null
      if (!session || !path || !cursor.current) {
        if (!following) showSynctexNoFileToast()
        return Promise.resolve()
      }
      const { row, column } = cursor.current
      const token = ++forwardToken.current
      return forwardWithRetry(() => session.forward(path, row + 1, column))
        .then(result => {
          // Superseded by a newer search, or the session was replaced meanwhile.
          if (
            token !== forwardToken.current ||
            sessionRef.current !== session
          ) {
            return
          }
          if (!result || !Number.isFinite(result.page)) return
          const rects = (result.rects ?? [])
            .map(toBounds)
            .filter((r): r is PageBounds => r !== null)
          const onPage = rects.length ? rects : []
          const top = onPage.length
            ? Math.min(...onPage.map(r => r[1]))
            : result.y
          const bottom = onPage.length
            ? Math.max(...onPage.map(r => r[3]))
            : result.y
          listHandle.current?.scrollToPage(result.page, top, {
            ifHidden: following,
            height: Math.max(0, bottom - top),
          })
          setHighlights(rects.length ? [{ page: result.page, rects }] : [])
          window.clearTimeout(highlightTimer.current)
          highlightTimer.current = window.setTimeout(
            () => setHighlights([]),
            HIGHLIGHT_MS
          )
        })
        .catch(error => {
          if (
            isStaleError(error) ||
            token !== forwardToken.current ||
            sessionRef.current !== session
          ) {
            return
          }
          if (!following) showSynctexRequestErrorToast()
          else throw error
        })
    },
    [session, getCurrentDocumentId, pathInFolder]
  )
  const forwardSyncRef = useRef(forwardSync)
  forwardSyncRef.current = forwardSync

  // Cursor following: debounced, coalesced and suspended while the user drives the preview.
  const followerRef = useRef<CursorFollower | null>(null)
  useEffect(() => {
    const follower = new CursorFollower({
      debounceMs: FOLLOW_DEBOUNCE_MS,
      suspendMs: FOLLOW_SUSPEND_MS,
      run: () => forwardSyncRef.current(true),
    })
    followerRef.current = follower
    return () => {
      follower.dispose()
      followerRef.current = null
    }
  }, [])
  const suspendFollowing = useCallback(() => followerRef.current?.suspend(), [])
  // The user is working in the preview: a session that the server closed for inactivity reopens (if visible).
  const sessionForDemand = useRef(session)
  sessionForDemand.current = session
  const userInteracted = useCallback(() => {
    followerRef.current?.suspend()
    sessionForDemand.current?.demand()
  }, [])

  const followEnabled = follow && state.status === 'ready' && !hidden
  const followEnabledRef = useRef(followEnabled)
  followEnabledRef.current = followEnabled
  // Hidden, or no longer following: a queued cursor position must not turn into a forward search.
  useEffect(() => {
    if (!followEnabled) followerRef.current?.cancel()
  }, [followEnabled])
  const getCurrentDocumentIdRef = useRef(getCurrentDocumentId)
  getCurrentDocumentIdRef.current = getCurrentDocumentId
  const pathInFolderRef = useRef(pathInFolder)
  pathInFolderRef.current = pathInFolder
  const sessionRef = useRef(session)
  sessionRef.current = session

  useEventListener(
    'cursor:editor:update',
    useCallback((event: CustomEvent) => {
      cursor.current = event.detail
      // Edit prewarming: the engine prepares for an edit at the caret once it rests.
      const docId = getCurrentDocumentIdRef.current()
      const docPath = docId ? pathInFolderRef.current(docId) : null
      if (event.detail && docPath) {
        sessionRef.current?.notifyCursor(
          docPath,
          event.detail.row,
          event.detail.column
        )
      }
      if (followEnabledRef.current && event.detail) {
        followerRef.current?.notify({
          row: event.detail.row,
          column: event.detail.column,
          docId: getCurrentDocumentIdRef.current(),
        })
      }
    }, [])
  )

  const onInverseSync = useCallback(
    (page: number, x: number, y: number, shown: ShownImage) => {
      suspendFollowing() // the editor is about to jump: do not scroll back
      if (!session) return
      const token = ++inverseToken.current
      session
        .inverse(page, x, y, shown)
        .then(result => {
          // An older answer must not move the editor, and neither must one from a replaced session.
          if (
            token !== inverseToken.current ||
            sessionRef.current !== session
          ) {
            return
          }
          if (result?.file && result.line) {
            suspendFollowing()
            goToCode(result.file, result.line, result.word)
          }
        })
        .catch(error => {
          if (
            isStaleError(error) ||
            (error as { status?: number } | null)?.status === 409 ||
            token !== inverseToken.current ||
            sessionRef.current !== session
          ) {
            // The image changed under the click and the page is re-fetched: ask again then.
            return
          }
          showSynctexRequestErrorToast()
        })
    },
    [session, goToCode, suspendFollowing]
  )

  const syncToPdf = useCallback(() => {
    void forwardSync(false)
  }, [forwardSync])

  // The core routes forward search here while this viewer is mounted. The claim is
  // taken on mount and released on cleanup, so there is only ever one handler for
  // `cursor:editor:syncToPdf`.
  const syncToPdfRef = useRef(syncToPdf)
  syncToPdfRef.current = syncToPdf
  // Held only while this viewer can answer: it is visible, has an engine (a suspended session
  // keeps its pages and wakes on use) and has a page to show. Otherwise the host falls back to
  // the stock SyncTeX behavior.
  const usable =
    !failed &&
    !hidden &&
    !!session &&
    (state.status === 'ready' || state.status === 'suspended') &&
    state.pageCount > 0
  useEffect(() => {
    if (!usable) return // hidden or not ready yet: no claim, stock behaviour
    return claimViewerNavigation({
      syncToPdf: () => syncToPdfRef.current(),
      supportsSyncToCode: false, // the preview syncs back with a double click
    })
  }, [usable])

  // Adapters for the regular PdfViewerControlsToolbar.
  const setZoomFromToolbar = useCallback(
    (value: string) => {
      suspendFollowing()
      switch (value) {
        case 'zoom-in':
          setZoom(clampZoom(rawScaleRef.current * ZOOM_FACTOR))
          break
        case 'zoom-out':
          setZoom(clampZoom(rawScaleRef.current / ZOOM_FACTOR))
          break
        case 'page-width':
          setZoom('fit-width')
          break
        case 'page-height':
        case 'page-fit':
          setZoom('fit-height')
          break
        default: {
          const numeric = Number(value)
          if (Number.isFinite(numeric) && numeric > 0) {
            setZoom(clampZoom(numeric))
          }
        }
      }
    },
    [suspendFollowing]
  )

  const setPageFromToolbar = useCallback(
    (page: number) => {
      suspendFollowing()
      listHandle.current?.scrollToPage(page - 1, 0, { align: 'top' })
      setCurrentPage(page - 1)
    },
    [suspendFollowing]
  )

  // Presentation mode: shows the preview fullscreen, one page per screen.
  const zoomBeforePresentation = useRef<ZoomMode | null>(null)
  const requestPresentationMode = useCallback(() => {
    void rootRef.current?.requestFullscreen?.()
  }, [])
  useEffect(() => {
    const onChange = () => {
      if (document.fullscreenElement === rootRef.current) {
        zoomBeforePresentation.current = zoom
        setZoom('fit-height')
      } else if (zoomBeforePresentation.current !== null) {
        setZoom(zoomBeforePresentation.current)
        zoomBeforePresentation.current = null
      }
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [zoom])

  if (failed) {
    return (
      <>
        <div className="live-preview-failed" data-testid="texpress-preview">
          {state.status === 'error' && (
            <Notification
              type="error"
              content={
                <>
                  <p>{t('texpresso_preview_could_not_update')}</p>
                  {errorDetail && <p>{errorDetail}</p>}
                </>
              }
              action={
                <OLButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setGeneration(value => value + 1)}
                >
                  {t('texpresso_retry_preview')}
                </OLButton>
              }
            />
          )}
          {state.status === 'replaced' && (
            <Notification
              type="info"
              content={<p>{t('texpresso_active_in_another_tab')}</p>}
              action={
                <OLButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setGeneration(value => value + 1)}
                >
                  {t('texpresso_use_here')}
                </OLButton>
              }
            />
          )}
        </div>
        {fallback}
      </>
    )
  }

  return (
    <div
      className="texpress-preview"
      data-testid="texpress-preview"
      ref={rootRef}
    >
      {state.status === 'error' && (
        <Notification
          type="error"
          content={
            <>
              <p>{t('texpresso_preview_could_not_update')}</p>
              {errorDetail && <p>{errorDetail}</p>}
            </>
          }
          action={
            <OLButton
              variant="secondary"
              size="sm"
              onClick={() => setGeneration(value => value + 1)}
            >
              {t('texpresso_retry_preview')}
            </OLButton>
          }
        />
      )}
      {state.auxError && state.status !== 'error' && (
        <Notification
          type="warning"
          content={<p>{t('texpresso_aux_unavailable')}</p>}
        />
      )}
      {state.status === 'replaced' && (
        <Notification
          type="info"
          content={<p>{t('texpresso_active_in_another_tab')}</p>}
          action={
            <OLButton
              variant="secondary"
              size="sm"
              onClick={() => setGeneration(value => value + 1)}
            >
              {t('texpresso_use_here')}
            </OLButton>
          }
        />
      )}
      {state.status === 'suspended' && (
        <Notification
          type="info"
          content={<p>{t('texpresso_preview_paused')}</p>}
          action={
            <OLButton
              variant="secondary"
              size="sm"
              onClick={() => session?.demand()}
            >
              {t('texpresso_resume_preview')}
            </OLButton>
          }
        />
      )}
      {texError && (
        <Notification
          type="error"
          className="texpress-preview-tex-error"
          content={
            <>
              <p>{t('texpresso_tex_error_title')}</p>
              {state.texError && (
                <pre
                  className="texpress-preview-tex-error-text"
                  data-testid="texpress-tex-error"
                >
                  {state.texError}
                </pre>
              )}
              <p>{t('texpresso_tex_error_hint')}</p>
            </>
          }
        />
      )}
      {waiting && !texError && startTimedOut && (
        <Notification
          type="warning"
          content={<p>{t('texpresso_start_timeout')}</p>}
        />
      )}
      {waiting && !texError && !startTimedOut && (
        <span className="texpress-preview-status">
          {t('texpresso_starting_preview')}
        </span>
      )}
      {state.pageCount > 0 && (
        <div className="texpress-preview-pages">
          <TexpressoPageList
            ref={listHandle}
            pageCount={state.pageCount}
            complete={state.complete}
            pageSizes={state.pageSizes?.map(([width, height]) => ({
              width,
              height,
            }))}
            requestPage={requestPage}
            revision={state.revision}
            epoch={state.epoch}
            invalidated={state.invalidated}
            zoom={zoom}
            dark={dark}
            highlights={highlights}
            syncOn="dblclick"
            onInverseSync={onInverseSync}
            onCurrentPageChange={setCurrentPage}
            onZoomChange={setZoom}
            onScaleChange={handleScale}
            onContainer={setContainer}
            onUserInteract={userInteracted}
          />
        </div>
      )}
      {state.pageCount > 0 && rawScale !== null && (
        <PdfViewerControlsToolbar
          requestPresentationMode={requestPresentationMode}
          setZoom={setZoomFromToolbar}
          rawScale={rawScale}
          setPage={setPageFromToolbar}
          page={Math.min(currentPage, state.pageCount - 1) + 1}
          totalPages={state.pageCount}
          pdfContainer={container ?? undefined}
        />
      )}
    </div>
  )
}
