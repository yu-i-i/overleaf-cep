import { useCallback, useEffect, useRef, useState } from 'react'
import { getJSON } from '@/infrastructure/fetch-json'
import { useConnectionContext } from '@/features/ide-react/context/connection-context'
import useSocketListener from '@/features/ide-react/hooks/use-socket-listener'
import type { Status } from '../utils/project-sync-status'

export default function useProjectSyncStatus(url: string) {
  const { socket, isConnected } = useConnectionContext()
  const [status, setStatus] = useState<Status | null>(null)
  const [readError, setReadError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const wasConnected = useRef(isConnected)
  const request = useRef<AbortController | null>(null)

  const refreshStatus = useCallback(() => {
    // Invalidate an outstanding response immediately, before React runs cleanup.
    request.current?.abort()
    setRefresh(value => value + 1)
  }, [])

  useSocketListener(socket, 'nextcloudSyncStatusChanged', refreshStatus)

  useEffect(() => {
    // ConnectionContext becomes connected only after joinProjectResponse.
    // Read again after joining the room so missed events cannot leave stale data.
    if (isConnected && !wasConnected.current) refreshStatus()
    wasConnected.current = isConnected
  }, [isConnected, refreshStatus])

  useEffect(() => {
    function visible() {
      if (!document.hidden) refreshStatus()
    }
    document.addEventListener('visibilitychange', visible)
    return () => document.removeEventListener('visibilitychange', visible)
  }, [refreshStatus])

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    async function check() {
      try {
        const result = await getJSON<Status>(url, { signal: controller.signal })
        if (!controller.signal.aborted) {
          setStatus(result)
          setReadError(false)
        }
      } catch {
        if (!controller.signal.aborted) setReadError(true)
      }
    }
    check()
    return () => {
      controller.abort()
      if (request.current === controller) request.current = null
    }
  }, [url, refresh])

  return { status, setStatus, readError, refreshStatus }
}
