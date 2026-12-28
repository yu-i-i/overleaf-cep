/** [x0, y0, x1, y1] in page space: PDF points (1/72in), origin top-left. */
export type PageBounds = [number, number, number, number]

export type PageLink = {
  bounds: PageBounds
  /** External URI, or `#name` for a named destination. */
  uri: string
}

export type PageImage = {
  /** Only `image/svg+xml` and `image/png` are accepted. */
  mime: string
  /** Raw image bytes. Turned into a blob: URL by the viewer. */
  bytes?: ArrayBuffer | Uint8Array
  /** Alternative to `bytes`: an already-safe `blob:` or same-origin `/` URL. */
  url?: string
  /** Complete page bounds, as reported by the engine. */
  bounds: PageBounds
  links?: PageLink[]
  /** Revision the image actually shows (may be newer than the one requested). */
  revision?: number
  /** Identifies the image content; send it back as `have` to skip an unchanged body. */
  etag?: string
  /** The server confirmed that the image the client already shows is still current (no bytes). */
  unchanged?: boolean
  /** (session, engine generation) the image belongs to; set by the session client. */
  epoch?: string
}

export type PageRequestOptions = {
  signal: AbortSignal
  revision: number
  /** Recolor the page for dark mode (server side; SVG is not recolored). */
  dark: boolean
  /** Ask for a PNG (used when the SVG of a page cannot be displayed). */
  format?: 'png'
  /** etag of the image the client displays for this page and width: unchanged pages come back without a body. */
  have?: string
  /**
   * The (session, engine generation) that the caller's revision belongs to. The
   * request is refused (stale error) when the session has moved on, so revisions
   * are never mixed across restarts.
   */
  epoch?: string
  /** Also ask the server to probe the exact page count (first load, near the end of the document). */
  discover?: boolean
}

/**
 * Injected data source. `pixelWidth` is in device pixels (CSS width *
 * devicePixelRatio), already clamped to the engine limit of 4096.
 */
export type RequestPage = (
  page: number,
  pixelWidth: number,
  options: PageRequestOptions
) => Promise<PageImage>

/** Which image a SyncTeX hit test was made on. */
export type ShownImage = { revision: number; epoch: string }

/** Rejected because the session or generation changed, or the session was suspended. Not a failure to report. */
export function isStaleError(error: unknown): boolean {
  return (error as { stale?: boolean } | null)?.stale === true
}

export type PageSize = { width: number; height: number }

export type ZoomMode = 'fit-width' | 'fit-height' | number

export type PageHighlight = { page: number; rects: PageBounds[] }

export type TexpressoPageListHandle = {
  /** Scrolls so that the page-space point `y` of `page` is near the top third. */
  scrollToPage: (
    page: number,
    y?: number,
    options?: ScrollToPageOptions
  ) => void
}

export type ScrollToPageOptions = {
  /** `top` puts the page (or point) at the top edge, default `third` at the top third. */
  align?: 'top' | 'third'
  /** Only scroll when the box [y, y + height] (page space) is not fully visible. */
  ifHidden?: boolean
  /** Height of the box in page-space points (default 0). */
  height?: number
}
