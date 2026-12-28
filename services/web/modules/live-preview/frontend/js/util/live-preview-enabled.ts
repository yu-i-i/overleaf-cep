import getMeta from '@/utils/meta'

/**
 * The server enables the live preview with `ol-livePreviewEnabled`. Every
 * entry point of this module checks this first and does nothing when it is
 * false or missing: no requests, timers, listeners or transaction processing.
 */
export const isLivePreviewEnabled = () =>
  getMeta('ol-livePreviewEnabled') === true
