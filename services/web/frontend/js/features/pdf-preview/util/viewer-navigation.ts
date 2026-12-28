import { useSyncExternalStore } from 'react'

/**
 * A mounted PDF viewer replacement (see the `pdfPreviewViewers` module slot)
 * can claim navigation. While it holds the claim, forward search (editor to
 * PDF) goes to it instead of the stock SyncTeX request. Without a claim,
 * behavior is stock.
 */
export type ViewerNavigation = {
  /** Called for `cursor:editor:syncToPdf` and the "go to PDF" button. */
  syncToPdf: () => unknown
  /** Whether the viewer supports PDF -> code (the stock button is shown). */
  supportsSyncToCode?: boolean
}

type Claim = { navigation: ViewerNavigation }

let current: Claim | null = null
const listeners = new Set<() => void>()

const emit = () => listeners.forEach(listener => listener())

/**
 * Claims navigation and returns the release function. Call it in an effect and
 * release it in the cleanup. A newer claim replaces an older one (there is only
 * ever one holder), and releasing a replaced claim is a no-op.
 */
export function claimViewerNavigation(navigation: ViewerNavigation) {
  const claim: Claim = { navigation }
  current = claim
  emit()
  return () => {
    if (current === claim) {
      current = null
      emit()
    }
  }
}

export function getViewerNavigation(): ViewerNavigation | null {
  return current?.navigation ?? null
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useViewerNavigation(): ViewerNavigation | null {
  return useSyncExternalStore(subscribe, getViewerNavigation)
}
