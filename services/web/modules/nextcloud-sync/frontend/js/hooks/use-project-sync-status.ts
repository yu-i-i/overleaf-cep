import { useCallback, useEffect, useState } from 'react'
import { getJSON } from '@/infrastructure/fetch-json'
import type { Status } from '../utils/project-sync-status'

export default function useProjectSyncStatus(url: string) {
  const [status, setStatus] = useState<Status | null>(null)
  const [readError, setReadError] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        const result = await getJSON<Status>(url, { signal: controller.signal })
        if (!controller.signal.aborted) {
          setStatus(result)
          setReadError(false)
        }
      } catch {
        if (!controller.signal.aborted) setReadError(true)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(check, 4000)
      }
    }
    check()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [url, refresh])

  const refreshStatus = useCallback(
    () => setRefresh((value) => value + 1),
    []
  )
  return { status, setStatus, readError, refreshStatus }
}
