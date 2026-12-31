import { useCallback, useEffect, useRef, useState } from 'react'
import {
  isStaleError,
  type PageBounds,
  type PageImage,
  type PageLink,
  type RequestPage,
} from './types'

export type LoadedPage = {
  /** `blob:` (or same-origin) URL for the <img>. */
  src: string
  mime: string
  bounds: PageBounds
  links: PageLink[]
  revision: number
  pixelWidth: number
  dark: boolean
  /** The (session, generation) that the image was rendered in. An image of another epoch is only a placeholder. */
  epoch: string
  /** Content id from the server, sent back as `have` so that an unchanged page is not transferred again. */
  etag?: string
}

/** Waits before a transient page failure (429, 5xx, network) is requested again. */
export const PAGE_RETRY_DELAYS_MS = [500, 1500, 4000]

const ALLOWED_MIME = new Set(['image/svg+xml', 'image/png'])

function isAllowedUrl(url: string) {
  return (
    url.startsWith('blob:') || (url.startsWith('/') && !url.startsWith('//'))
  )
}

type Options = {
  pageCount: number
  /** Pages currently in the viewport. A prefetch margin is excluded because every page costs the engine a render per edit. */
  visible: ReadonlySet<number>
  revision: number
  /** The (session, engine generation) that `revision` belongs to. Cached images of another epoch are never current. */
  epoch?: string
  dark: boolean
  /** Device pixel width for a page, from layout. */
  pixelWidthOf: (page: number) => number
  requestPage: RequestPage
  /** The engine serves one request at a time. Keep this at 1 unless that changes. */
  maxConcurrent?: number
  /** Keeps decoded pages within this many pages of the visible range. */
  keepWindow?: number
  /** Ask the server to probe the exact page count together with this page request. */
  discover?: (page: number) => boolean
  /** Delays of the bounded retries of transient failures (default {@link PAGE_RETRY_DELAYS_MS}). */
  retryDelaysMs?: number[]
}

function isTransient(error: unknown) {
  const status = (error as { status?: number } | null)?.status
  if (typeof status === 'number') return status === 429 || status >= 500
  return error instanceof TypeError // fetch: network failure
}

/**
 * Lazy page loader. Renders visible pages, nearest the top first, and serializes
 * requests. It re-requests PNGs when the target width changes, keeps SVGs across
 * zoom changes (they are vector), and shows stale images until a newer revision
 * arrives.
 *
 * Only visible pages are refreshed for a new revision, always for the newest one:
 * a revision that is superseded before its fetch starts is never requested. One
 * neighbour below the last visible page is prefetched once and refreshed only
 * when it scrolls into view. Each fetch tells the server which image is already
 * shown (`have`), so an unchanged page costs no transfer and no new decode.
 */
export function usePageImages({
  pageCount,
  visible,
  revision,
  epoch = '',
  dark,
  pixelWidthOf,
  requestPage,
  maxConcurrent = 1,
  keepWindow = 6,
  discover,
  retryDelaysMs = PAGE_RETRY_DELAYS_MS,
}: Options) {
  const [pages, setPages] = useState<ReadonlyMap<number, LoadedPage>>(new Map())
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map())
  const inflight = useRef(
    new Map<number, { abort: AbortController; key: string }>()
  )
  // Pages whose SVG failed to display: page -> revision to serve as PNG for.
  const pngFor = useRef(new Map<number, number>())
  const [, bump] = useState(0)
  const failedKey = useRef(new Map<number, string>())
  const attempts = useRef(new Map<number, { key: string; count: number }>())
  const retryTimers = useRef(new Set<ReturnType<typeof setTimeout>>())
  const created = useRef(new Set<string>())
  const requestRef = useRef(requestPage)
  requestRef.current = requestPage
  const discoverRef = useRef(discover)
  discoverRef.current = discover

  const revoke = useCallback((src: string) => {
    if (created.current.delete(src)) URL.revokeObjectURL(src)
  }, [])

  const retry = useCallback((page: number) => {
    failedKey.current.delete(page)
    attempts.current.delete(page)
    setErrors(prev => {
      const next = new Map(prev)
      next.delete(page)
      return next
    })
  }, [])

  /** The browser could not decode the image of `page`: refetches it as PNG. */
  const succeeded = useCallback((page: number) => {
    failedKey.current.delete(page)
    attempts.current.delete(page)
    setErrors(prev => {
      if (!prev.has(page)) return prev
      const next = new Map(prev)
      next.delete(page)
      return next
    })
  }, [])

  const imageFailed = useCallback((page: number) => {
    setPages(prev => {
      const loaded = prev.get(page)
      if (!loaded || loaded.mime !== 'image/svg+xml') return prev
      pngFor.current.set(page, loaded.revision)
      return new Map(prev)
    })
    bump(n => n + 1)
  }, [])

  useEffect(() => {
    const running = inflight.current
    return () => {
      for (const { abort } of running.values()) abort.abort()
      running.clear()
      for (const timer of retryTimers.current) clearTimeout(timer)
      retryTimers.current.clear()
      for (const src of created.current) URL.revokeObjectURL(src)
      created.current.clear()
    }
  }, [])

  useEffect(() => {
    if (!visible.size) return
    const sorted = [...visible]
      .filter(p => p >= 0 && p < pageCount)
      .sort((a, b) => a - b)
    if (!sorted.length) return

    // The visible pages, then one neighbour below them.
    const last = sorted[sorted.length - 1]
    const neighbour = last + 1 < pageCount ? last + 1 : null
    const targets = neighbour === null ? sorted : [...sorted, neighbour]

    // Drop far-away pages and in-flight requests for them.
    const lo = sorted[0] - keepWindow
    const hi = last + keepWindow
    for (const [page, entry] of inflight.current) {
      if (!targets.includes(page)) {
        entry.abort.abort()
        inflight.current.delete(page)
      }
    }
    setPages(prev => {
      let changed = false
      const next = new Map(prev)
      for (const [page, loaded] of prev) {
        if (page < lo || page > hi || page >= pageCount) {
          revoke(loaded.src)
          next.delete(page)
          changed = true
        }
      }
      return changed ? next : prev
    })

    for (const page of targets) {
      if (inflight.current.size >= maxConcurrent) break
      const pixelWidth = pixelWidthOf(page)
      const asPng = pngFor.current.get(page) === revision
      const key = `${epoch}:${revision}:${dark}:${pixelWidth}:${asPng}`
      const loaded = pages.get(page)
      // The neighbour is only prefetched. It is refreshed when it becomes visible.
      if (page === neighbour && loaded && loaded.dark === dark) continue
      const upToDate =
        loaded &&
        loaded.epoch === epoch &&
        loaded.revision >= revision &&
        loaded.dark === dark &&
        (asPng
          ? loaded.mime === 'image/png' && loaded.pixelWidth === pixelWidth
          : loaded.mime === 'image/svg+xml' || loaded.pixelWidth === pixelWidth)
      if (upToDate) continue
      if (failedKey.current.get(page) === key) continue
      const current = inflight.current.get(page)
      if (current) {
        if (current.key === key) continue
        current.abort.abort()
        inflight.current.delete(page)
        if (inflight.current.size >= maxConcurrent) break
      }

      const abort = new AbortController()
      inflight.current.set(page, { abort, key })
      // The displayed image may be answered with "unchanged" (the etag covers codec and bytes).
      // An image of an older epoch is a placeholder that may be kept only when the server confirms its etag.
      const have =
        loaded?.etag &&
        loaded.dark === dark &&
        (loaded.mime === 'image/svg+xml' || loaded.pixelWidth === pixelWidth)
          ? loaded.etag
          : undefined
      requestRef
        .current(page, pixelWidth, {
          signal: abort.signal,
          revision,
          epoch,
          dark,
          ...(asPng ? { format: 'png' as const } : {}),
          ...(have ? { have } : {}),
          ...(discoverRef.current?.(page) ? { discover: true } : {}),
        })
        .then((image: PageImage) => {
          if (abort.signal.aborted) return
          // An answer from another epoch than the one asked for must not become current.
          if (image.epoch !== undefined && image.epoch !== epoch) {
            failedKey.current.set(page, key)
            return
          }
          const shown = Math.max(revision, image.revision ?? revision)
          if (
            image.unchanged &&
            have &&
            (image.etag === undefined || image.etag === have)
          ) {
            // Same picture: keep the decoded image and only move its revision (and metadata) forward.
            setPages(prev => {
              const old = prev.get(page)
              if (!old || old.etag !== have) return prev
              return new Map(prev).set(page, {
                ...old,
                epoch,
                revision: shown,
                bounds: image.bounds,
                links: image.links ?? old.links,
              })
            })
            succeeded(page)
            return
          }
          const next = toLoaded(image, {
            revision: shown,
            epoch,
            dark,
            pixelWidth,
          })
          if (next.src.startsWith('blob:')) created.current.add(next.src)
          setPages(prev => {
            const old = prev.get(page)
            if (old) revoke(old.src)
            return new Map(prev).set(page, next)
          })
          succeeded(page)
        })
        .catch((error: unknown) => {
          if (abort.signal.aborted) return
          failedKey.current.set(page, key)
          // The session or generation changed under the request: the new epoch asks again.
          if (isStaleError(error)) return
          const tries = attempts.current.get(page)
          const count = tries?.key === key ? tries.count : 0
          if (isTransient(error) && count < retryDelaysMs.length) {
            attempts.current.set(page, { key, count: count + 1 })
            const timer = setTimeout(() => {
              retryTimers.current.delete(timer)
              if (failedKey.current.get(page) === key) {
                failedKey.current.delete(page)
                bump(n => n + 1)
              }
            }, retryDelaysMs[count])
            retryTimers.current.add(timer)
            return
          }
          setErrors(prev =>
            new Map(prev).set(
              page,
              error instanceof Error ? error.message : 'Failed to render page'
            )
          )
        })
        .finally(() => {
          if (inflight.current.get(page)?.abort === abort) {
            inflight.current.delete(page)
            // Re-run the scheduling effect: another page may be waiting.
            setPages(prev => new Map(prev))
          }
        })
    }
  })

  return { pages, errors, retry, imageFailed }
}

function toLoaded(
  image: PageImage,
  meta: { revision: number; epoch: string; dark: boolean; pixelWidth: number }
): LoadedPage {
  if (!ALLOWED_MIME.has(image.mime)) {
    throw new Error(`Unsupported preview image type: ${image.mime}`)
  }
  let src: string
  if (image.bytes) {
    // Always an isolated image resource: never inject SVG markup into the DOM.
    const part = image.bytes as BlobPart
    src = URL.createObjectURL(new Blob([part], { type: image.mime }))
  } else if (image.url && isAllowedUrl(image.url)) {
    src = image.url
  } else {
    throw new Error('Preview image has neither bytes nor a safe url')
  }
  return {
    src,
    mime: image.mime,
    bounds: image.bounds,
    links: image.links ?? [],
    ...(image.etag ? { etag: image.etag } : {}),
    ...meta,
  }
}
