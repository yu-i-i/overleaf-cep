import { useEffect, type PropsWithChildren } from 'react'
import { useConnectionContext } from '@/features/ide-react/context/connection-context'
import { useProjectContext } from '@/shared/context/project-context'
import { postJSON } from '@/infrastructure/fetch-json'

import getMeta from '@/utils/meta'

export default function NextcloudProjectActivity({
  children,
}: PropsWithChildren) {
  const { projectId, joinedOnce } = useProjectContext()
  const { isConnected } = useConnectionContext()

  useEffect(() => {
    if (
      !getMeta('ol-ExposedSettings').nextcloudSyncEnabled ||
      !joinedOnce ||
      !isConnected
    )
      return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let pending = false
    let joined = true

    async function pulse() {
      if (pending || controller.signal.aborted) return
      clearTimeout(timer)
      pending = true
      let delay = 60_000
      try {
        const { interval } = await postJSON<{ interval: number }>(
          '/project/' + projectId + '/nextcloud/activity',
          { body: { joined }, signal: controller.signal }
        )
        joined = false
        delay = interval
      } catch {
        // The next pulse can recover a temporarily unreachable web service.
      } finally {
        pending = false
        if (!controller.signal.aborted) timer = setTimeout(pulse, delay)
      }
    }

    function visible() {
      if (!document.hidden) pulse()
    }
    pulse()
    document.addEventListener('visibilitychange', visible)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [isConnected, joinedOnce, projectId])
  return <>{children}</>
}
