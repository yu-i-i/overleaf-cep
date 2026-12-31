import type { ZoomMode } from './types'

export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const
/** Same range as the PDF.js viewer's custom zoom field. */
export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 9.99
/** CSS pixels per PDF point at 100% zoom (96dpi / 72). */
export const CSS_PX_PER_POINT = 96 / 72
/** Engine limit for `preview-render` width. */
export const MAX_PIXEL_WIDTH = 4096
export const PAGE_GAP_PX = 12
export const PAGE_PADDING_PX = 12

/** CSS px per point for a zoom mode. */
export function resolveScale(
  mode: ZoomMode,
  containerWidth: number,
  widestPagePoints: number,
  containerHeight = 0,
  tallestPagePoints = 0
): number {
  if (mode === 'fit-width') {
    const available = Math.max(containerWidth - 2 * PAGE_PADDING_PX, 50)
    return available / widestPagePoints
  }
  if (mode === 'fit-height') {
    if (!containerHeight || !tallestPagePoints) {
      return resolveScale('fit-width', containerWidth, widestPagePoints)
    }
    const available = Math.max(containerHeight - 2 * PAGE_PADDING_PX, 50)
    return available / tallestPagePoints
  }
  return clampZoom(mode) * CSS_PX_PER_POINT
}

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
}

/** The zoom factor (1 = 100%) equivalent to a css scale. */
export function scaleToZoom(scale: number): number {
  return scale / CSS_PX_PER_POINT
}

export function zoomIn(current: number): number {
  return (
    ZOOM_STEPS.find(step => step > current + 1e-6) ??
    ZOOM_STEPS[ZOOM_STEPS.length - 1]
  )
}

export function zoomOut(current: number): number {
  const smaller = ZOOM_STEPS.filter(step => step < current - 1e-6)
  return smaller.length ? smaller[smaller.length - 1] : ZOOM_STEPS[0]
}

export function pixelWidthFor(cssWidth: number, devicePixelRatio: number) {
  return Math.min(
    MAX_PIXEL_WIDTH,
    Math.max(1, Math.round(cssWidth * (devicePixelRatio || 1)))
  )
}

/** Links are untrusted TeX output: only these schemes may be followed. */
export function isSafeLinkUri(uri: string): boolean {
  if (uri.startsWith('#')) return true
  try {
    const { protocol } = new URL(uri)
    return (
      protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:'
    )
  } catch {
    return false
  }
}

/** Factor of one zoom step from the toolbar or keyboard, as in the PDF.js viewer. */
export const ZOOM_FACTOR = 1.25

/** Wheel and pinch zoom sensitivity, matching the PDF.js viewer. */
const MAX_WHEEL_FACTOR = 1.2
const WHEEL_DIVISOR = 20

export function wheelZoomFactor(deltaY: number): number {
  const magnitude = Math.min(
    1 + Math.abs(deltaY) / WHEEL_DIVISOR,
    MAX_WHEEL_FACTOR
  )
  return deltaY < 0 ? magnitude : 1 / magnitude
}
