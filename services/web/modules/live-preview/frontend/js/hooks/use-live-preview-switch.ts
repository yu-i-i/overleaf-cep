import getMeta from '@/utils/meta'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import localStorage from '@/infrastructure/local-storage'
import { useProjectSettingsContext } from '@/features/ide-settings/context/project-settings-context'

/**
 * A boolean persisted per project in localStorage and shared by all components
 * of this window. The `storage` listener (for other tabs) is attached only
 * while something subscribes.
 */
function createStoredFlag(prefix: string, read: (stored: unknown) => boolean) {
  const key = () => `${prefix}:${getMeta('ol-project_id')}`
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach(listener => listener())
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key()) emit()
  }
  return {
    subscribe(listener: () => void) {
      if (listeners.size === 0) window.addEventListener('storage', onStorage)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          window.removeEventListener('storage', onStorage)
        }
      }
    },
    get: () => read(localStorage.getItem(key())),
    set(value: boolean, defaultValue: boolean) {
      if (value === defaultValue) localStorage.removeItem(key())
      else localStorage.setItem(key(), value)
      emit()
    },
  }
}

const switchFlag = createStoredFlag('texpresso_live_preview', v => v === true)
const followFlag = createStoredFlag('texpresso_follow_cursor', v => v !== false)

const restartListeners = new Set<() => void>()

/** Asks the live preview, if it is mounted, to start a fresh session. */
export function restartLivePreview() {
  restartListeners.forEach(listener => listener())
}

/** Calls `callback` when {@link restartLivePreview} is called. */
export function useLivePreviewRestartListener(callback: () => void) {
  const ref = useRef(callback)
  ref.current = callback
  useEffect(() => {
    const listener = () => ref.current()
    restartListeners.add(listener)
    return () => {
      restartListeners.delete(listener)
    }
  }, [])
}

/**
 * "Follow cursor": when on, the preview scrolls to the editor cursor (forward
 * sync on selection). Persisted per project, on by default.
 */
export function useLivePreviewFollowCursor() {
  const follow = useSyncExternalStore(followFlag.subscribe, followFlag.get)
  const setFollow = useCallback(
    (value: boolean) => followFlag.set(value, true),
    []
  )
  return { follow, setFollow }
}

/**
 * The on/off switch of the live preview, persisted per project. Call it only
 * from components that render when the feature is enabled and outside the
 * detached PDF window, because it needs the project settings.
 */
export function useLivePreviewSwitch() {
  const stored = useSyncExternalStore(switchFlag.subscribe, switchFlag.get)
  const { compiler } = useProjectSettingsContext()
  const available = compiler === 'xelatex'
  const setEnabled = useCallback(
    (value: boolean) => switchFlag.set(value, false),
    []
  )
  return { enabled: available && stored, setEnabled, available }
}
