import {
  forwardRef,
  KeyboardEvent,
  MouseEvent,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { usePageImages } from './use-page-images'
import {
  PAGE_GAP_PX,
  PAGE_PADDING_PX,
  ZOOM_FACTOR,
  clampZoom,
  isSafeLinkUri,
  pixelWidthFor,
  resolveScale,
  scaleToZoom,
  wheelZoomFactor,
} from './zoom'
import type {
  PageHighlight,
  PageLink,
  PageSize,
  RequestPage,
  ScrollToPageOptions,
  ShownImage,
  TexpressoPageListHandle,
  ZoomMode,
} from './types'

/** Rendered images are re-requested only this long after the last wheel or pinch event. */
const GESTURE_SETTLE_MS = 200

const LETTER: PageSize = { width: 612, height: 792 }
// Only pages that are really on screen are requested (plus one neighbour, see usePageImages).
// Every requested page is one more render per edit for the engine and 150-500 KB over the wire.
const VISIBILITY_MARGIN = '0px'
/** Probe the exact page count when a requested page is this close to the known end. */
const DISCOVER_NEAR_END = 2

export type TexpressoPageListProps = {
  pageCount: number
  /**
   * `pageCount` is exact. Until the exact count has been seen once, and while the viewer is near the end of
   * a count that is not exact, page requests ask the server to probe the page count.
   */
  complete?: boolean
  /** Known page sizes in points; unknown pages use Letter until rendered. */
  pageSizes?: ReadonlyArray<PageSize | undefined>
  requestPage: RequestPage
  /** Bump to invalidate rendered pages (new engine revision). Old images stay until replaced. */
  revision?: number
  /**
   * The (session, engine generation) that the revision belongs to. Images of another epoch are
   * placeholders: they are replaced, never treated as current, and cannot be hit-tested.
   */
  epoch?: string
  /** An edit was accepted but the engine has not reported the new state yet: images are stale. */
  invalidated?: boolean
  /** Delays of the retries of transient page failures (tests). */
  retryDelaysMs?: number[]
  zoom?: ZoomMode
  dark?: boolean
  highlights?: ReadonlyArray<PageHighlight>
  /** `click` (default) or `dblclick`, matching the PDF.js viewer's behavior. */
  syncOn?: 'click' | 'dblclick'
  /** page is zero-based; x/y are in page-space points, origin top-left */
  onInverseSync?: (
    page: number,
    x: number,
    y: number,
    /** The image that the click was made on. */
    shown: ShownImage
  ) => void
  onNavigateDestination?: (name: string) => void
  onVisiblePagesChange?: (pages: number[]) => void
  /** zero-based page at the top third of the scroll area */
  onCurrentPageChange?: (page: number) => void
  /** Zoom requested by the user inside the list: ctrl/cmd + wheel (pinch) and ctrl/cmd + + - 0 9. */
  onZoomChange?: (zoom: ZoomMode) => void
  /** Zoom factor (1 = 100%) the list currently renders at, also for the fit modes. */
  onScaleChange?: (zoom: number) => void
  /** The scroll container, for keyboard handling and the controls toolbar. */
  onContainer?: (element: HTMLDivElement | null) => void
  /** The user scrolled, zoomed or clicked in the list (not programmatic scrolling). */
  onUserInteract?: () => void
  /** Override for tests / detached windows. Defaults to window.devicePixelRatio. */
  devicePixelRatio?: number
}

const TexpressoPageList = forwardRef<
  TexpressoPageListHandle,
  TexpressoPageListProps
>(function TexpressoPageList(
  {
    pageCount,
    complete = true,
    pageSizes,
    requestPage,
    revision = 0,
    epoch = '',
    invalidated = false,
    retryDelaysMs,
    zoom = 'fit-width',
    dark = false,
    highlights,
    syncOn = 'click',
    onInverseSync,
    onNavigateDestination,
    onVisiblePagesChange,
    onCurrentPageChange,
    onZoomChange,
    onScaleChange,
    onContainer,
    onUserInteract,
    devicePixelRatio,
  },
  ref
) {
  const { t } = useTranslation()
  const scroller = useRef<HTMLDivElement | null>(null)
  const pageEls = useRef(new Map<number, HTMLDivElement>())
  const [containerWidth, setContainerWidth] = useState(800)
  const [containerHeight, setContainerHeight] = useState(0)
  const [visible, setVisible] = useState<ReadonlySet<number>>(new Set())
  const [learnedSizes, setLearnedSizes] = useState<
    ReadonlyMap<number, PageSize>
  >(new Map())

  const sizeOf = useCallback(
    (page: number): PageSize =>
      pageSizes?.[page] ?? learnedSizes.get(page) ?? LETTER,
    [pageSizes, learnedSizes]
  )

  const widest = useMemo(() => {
    let max = 0
    for (let p = 0; p < pageCount; p++) max = Math.max(max, sizeOf(p).width)
    return max || LETTER.width
  }, [pageCount, sizeOf])

  const tallest = useMemo(() => {
    let max = 0
    for (let p = 0; p < pageCount; p++) max = Math.max(max, sizeOf(p).height)
    return max || LETTER.height
  }, [pageCount, sizeOf])

  const scale = resolveScale(
    zoom,
    containerWidth,
    widest,
    containerHeight,
    tallest
  )
  const dpr =
    devicePixelRatio ??
    (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1)

  // container width, tracked with ResizeObserver
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth) setContainerWidth(el.clientWidth)
      setContainerHeight(el.clientHeight)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // keep the reading position when the scale changes
  const lastScale = useRef(scale)
  // pointer position (relative to the scroller) that a wheel zoom keeps fixed
  const anchor = useRef<{ x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && lastScale.current !== scale && lastScale.current > 0) {
      const ratio = scale / lastScale.current
      if (anchor.current) {
        const { x, y } = anchor.current
        el.scrollTop = (el.scrollTop + y) * ratio - y
        el.scrollLeft = (el.scrollLeft + x) * ratio - x
      } else {
        el.scrollTop = el.scrollTop * ratio
      }
    }
    anchor.current = null
    lastScale.current = scale
  }, [scale])

  const onScaleChangeRef = useRef(onScaleChange)
  onScaleChangeRef.current = onScaleChange
  useEffect(() => {
    onScaleChangeRef.current?.(scaleToZoom(scale))
  }, [scale])

  // While a pinch or ctrl+wheel gesture is running, pages stay visible (scaled by CSS) and the
  // requested image width is frozen. This coalesces /page requests into one per page after the
  // gesture settles.
  const [gesturing, setGesturing] = useState(false)
  const frozenScale = useRef(scale)
  if (!gesturing) frozenScale.current = scale
  const renderScale = gesturing ? frozenScale.current : scale
  const gestureTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(gestureTimer.current), [])

  const zoomRef = useRef(scaleToZoom(scale))
  zoomRef.current = scaleToZoom(scale)
  const lastWheelAt = useRef(0)
  const handlers = useRef({ onZoomChange, onUserInteract })
  handlers.current = { onZoomChange, onUserInteract }
  const setContainerRef = useCallback(
    (el: HTMLDivElement | null) => {
      scroller.current = el
      onContainer?.(el)
    },
    [onContainer]
  )

  // ctrl/cmd + wheel (and trackpad pinch, which arrives as wheel + ctrlKey) zooms the preview
  // instead of the browser page. This needs a non-passive native listener.
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      handlers.current.onUserInteract?.()
      const now = performance.now()
      if (!(event.ctrlKey || event.metaKey)) {
        lastWheelAt.current = now
        return
      }
      // Always keep the browser from zooming the page.
      event.preventDefault()
      const zoomChange = handlers.current.onZoomChange
      if (!zoomChange) return
      // Like the PDF.js viewer: ignore ctrl pressed while scroll momentum is running.
      if (now - lastWheelAt.current < 100 && !gestureTimer.current) return
      const next =
        Math.round(
          clampZoom(zoomRef.current * wheelZoomFactor(event.deltaY)) * 100
        ) / 100
      if (next === zoomRef.current) return
      zoomRef.current = next
      const rect = el.getBoundingClientRect()
      anchor.current = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      }
      if (!gestureTimer.current) setGesturing(true)
      window.clearTimeout(gestureTimer.current)
      gestureTimer.current = window.setTimeout(() => {
        gestureTimer.current = undefined
        setGesturing(false)
      }, GESTURE_SETTLE_MS)
      zoomChange(next)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.metaKey || event.ctrlKey) || !onZoomChange) return
    const current = zoomRef.current
    let next: ZoomMode | undefined
    switch (event.key) {
      case '+':
      case '=':
        next = clampZoom(current * ZOOM_FACTOR)
        break
      case '-':
        next = clampZoom(current / ZOOM_FACTOR)
        break
      case '0':
        next = 'fit-width'
        break
      case '9':
        next = 'fit-height'
        break
    }
    if (next === undefined) return
    event.preventDefault()
    onUserInteract?.()
    onZoomChange(next)
  }

  // lazy loading: which pages are near the viewport
  useEffect(() => {
    const root = scroller.current
    if (!root || typeof IntersectionObserver === 'undefined') {
      // no observer support: treat the first pages as visible
      setVisible(
        new Set(Array.from({ length: Math.min(pageCount, 3) }, (_, i) => i))
      )
      return
    }
    const intersecting = new Set<number>()
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const page = Number((entry.target as HTMLElement).dataset.page)
          if (entry.isIntersecting) intersecting.add(page)
          else intersecting.delete(page)
        }
        setVisible(new Set(intersecting))
      },
      { root, rootMargin: VISIBILITY_MARGIN }
    )
    for (const el of pageEls.current.values()) observer.observe(el)
    return () => observer.disconnect()
  }, [pageCount])

  useEffect(() => {
    onVisiblePagesChange?.([...visible].sort((a, b) => a - b))
  }, [visible, onVisiblePagesChange])

  const pixelWidthOf = useCallback(
    (page: number) => pixelWidthFor(sizeOf(page).width * renderScale, dpr),
    [sizeOf, renderScale, dpr]
  )

  const sawComplete = useRef(false)
  if (complete) sawComplete.current = true
  const discover = useCallback(
    (page: number) =>
      !complete &&
      (!sawComplete.current || page >= pageCount - DISCOVER_NEAR_END),
    [complete, pageCount]
  )

  const { pages, errors, retry, imageFailed } = usePageImages({
    pageCount,
    visible,
    revision,
    epoch,
    dark,
    pixelWidthOf,
    requestPage,
    discover,
    retryDelaysMs,
  })

  // Hit testing and links only make sense on the image of the current generation and revision
  const isCurrent = useCallback(
    (loaded: { epoch: string; revision: number } | undefined) =>
      Boolean(loaded) &&
      !invalidated &&
      loaded!.epoch === epoch &&
      loaded!.revision >= revision,
    [invalidated, epoch, revision]
  )

  // learn exact page sizes from what the engine returns
  useEffect(() => {
    let changed = false
    const next = new Map(learnedSizes)
    for (const [page, loaded] of pages) {
      const [x0, y0, x1, y1] = loaded.bounds
      const known = next.get(page)
      const size = { width: x1 - x0, height: y1 - y0 }
      if (
        !known ||
        known.width !== size.width ||
        known.height !== size.height
      ) {
        next.set(page, size)
        changed = true
      }
    }
    if (changed) setLearnedSizes(next)
  }, [pages, learnedSizes])

  useImperativeHandle(
    ref,
    () => ({
      scrollToPage(page, y = 0, options: ScrollToPageOptions = {}) {
        const el = scroller.current
        const pageEl = pageEls.current.get(page)
        if (!el || !pageEl) return
        if (options.ifHidden) {
          const top = pageEl.offsetTop + y * scale
          const bottom = top + (options.height ?? 0) * scale
          if (top >= el.scrollTop && bottom <= el.scrollTop + el.clientHeight) {
            return
          }
        }
        const offset = options.align === 'top' ? 0 : el.clientHeight / 3
        const target = pageEl.offsetTop + y * scale - offset
        el.scrollTop = Math.max(0, target)
      },
    }),
    [scale]
  )

  const handleScroll = useCallback(() => {
    const el = scroller.current
    if (!el || !onCurrentPageChange) return
    const probe = el.scrollTop + el.clientHeight / 3
    let current = 0
    for (const [page, pageEl] of pageEls.current) {
      if (pageEl.offsetTop <= probe && page >= current) current = page
    }
    onCurrentPageChange(current)
  }, [onCurrentPageChange])

  const handleActivate =
    (page: number) => (event: MouseEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest('a')) return
      const loaded = pages.get(page)
      if (!onInverseSync || !loaded || !isCurrent(loaded)) return
      const rect = event.currentTarget.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      const [x0, y0, x1, y1] = loaded.bounds
      const x = x0 + ((event.clientX - rect.left) / rect.width) * (x1 - x0)
      const y = y0 + ((event.clientY - rect.top) / rect.height) * (y1 - y0)
      onInverseSync(page, x, y, {
        revision: loaded.revision,
        epoch: loaded.epoch,
      })
    }

  const handleLink = (event: MouseEvent<HTMLAnchorElement>, link: PageLink) => {
    event.preventDefault()
    if (!isSafeLinkUri(link.uri)) return
    if (link.uri.startsWith('#')) onNavigateDestination?.(link.uri.slice(1))
    else window.open(link.uri, '_blank', 'noopener,noreferrer')
  }

  return (
    <div
      ref={setContainerRef}
      className="texpresso-page-list"
      data-testid="texpresso-page-list"
      tabIndex={0}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
      onPointerDown={onUserInteract}
      style={{
        overflowY: 'auto',
        overflowX: 'auto',
        height: '100%',
        position: 'relative',
        padding: PAGE_PADDING_PX,
        boxSizing: 'border-box',
      }}
    >
      {Array.from({ length: pageCount }, (_, page) => {
        const size = sizeOf(page)
        const width = size.width * scale
        const height = size.height * scale
        const loaded = pages.get(page)
        const error = errors.get(page)
        const current = isCurrent(loaded)
        const bounds = loaded?.bounds ?? [0, 0, size.width, size.height]
        const toCss = (r: [number, number, number, number]) => ({
          left: ((r[0] - bounds[0]) / (bounds[2] - bounds[0])) * 100 + '%',
          top: ((r[1] - bounds[1]) / (bounds[3] - bounds[1])) * 100 + '%',
          width: ((r[2] - r[0]) / (bounds[2] - bounds[0])) * 100 + '%',
          height: ((r[3] - r[1]) / (bounds[3] - bounds[1])) * 100 + '%',
        })
        return (
          <div
            key={page}
            ref={el => {
              if (el) pageEls.current.set(page, el)
              else pageEls.current.delete(page)
            }}
            className="texpresso-page"
            data-page={page}
            data-testid={`texpresso-page-${page}`}
            data-loaded={loaded ? 'true' : 'false'}
            onClick={syncOn === 'click' ? handleActivate(page) : undefined}
            onDoubleClick={
              syncOn === 'dblclick' ? handleActivate(page) : undefined
            }
            style={{
              position: 'relative',
              width,
              height,
              margin: `0 auto ${PAGE_GAP_PX}px`,
              background: dark ? '#1e1e1e' : '#fff',
              boxShadow: '0 1px 4px rgba(0,0,0,.35)',
              overflow: 'hidden',
              cursor: onInverseSync && current ? 'text' : 'default',
            }}
          >
            {loaded && (
              <img
                src={loaded.src}
                alt={t('texpresso_page_n', { page: page + 1 })}
                draggable={false}
                onError={() => imageFailed(page)}
                width={width}
                height={height}
                style={{ display: 'block', userSelect: 'none' }}
              />
            )}
            {error && (
              <div
                role="alert"
                className="texpresso-page-error"
                style={{
                  padding: 8,
                  ...(loaded
                    ? {
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                        background: 'rgba(255,255,255,.9)',
                        color: '#000',
                      }
                    : {}),
                }}
              >
                {loaded ? t('texpresso_page_out_of_date') : error}{' '}
                <button type="button" onClick={() => retry(page)}>
                  {t('texpresso_retry')}
                </button>
              </div>
            )}
            {current &&
              loaded?.links.map((link, i) =>
                isSafeLinkUri(link.uri) ? (
                  <a
                    key={i}
                    href={link.uri.startsWith('#') ? undefined : link.uri}
                    rel="noopener noreferrer"
                    className="texpresso-link"
                    aria-label={link.uri}
                    onClick={event => handleLink(event, link)}
                    style={{ position: 'absolute', ...toCss(link.bounds) }}
                  />
                ) : null
              )}
            {highlights
              ?.filter(h => h.page === page)
              .flatMap(h => h.rects)
              .map((rect, i) => (
                <div
                  key={`h${i}`}
                  className="texpresso-highlight"
                  style={{
                    position: 'absolute',
                    pointerEvents: 'none',
                    background: 'rgba(255,255,0,.45)',
                    ...toCss(rect),
                  }}
                />
              ))}
          </div>
        )
      })}
    </div>
  )
})

export default TexpressoPageList
