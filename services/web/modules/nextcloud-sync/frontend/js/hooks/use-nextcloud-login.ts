import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { FetchError, postJSON } from '@/infrastructure/fetch-json'

type Flow = { id: string; url: string }

function openLoginPopup(url: string) {
  try {
    return window.open(url, '_blank', 'width=600,height=700')
  } catch {
    return null
  }
}

export default function useNextcloudLogin(refresh: () => unknown) {
  const { t } = useTranslation()
  const [flow, setFlow] = useState<Flow | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const popup = useRef<Window | null>(null)
  const request = useRef<AbortController | null>(null)
  const polling = useRef<AbortController | null>(null)

  const closePopup = useCallback(() => {
    try {
      popup.current?.close()
    } catch (err) {
      console.error(err)
    }
    popup.current = null
  }, [])

  useEffect(() => {
    return () => {
      request.current?.abort()
      polling.current?.abort()
      closePopup()
    }
  }, [closePopup])

  useEffect(() => {
    if (!flow) return
    const id = flow.id
    const controller = new AbortController()
    polling.current = controller
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        // Poll once more after closure in case authorization just completed.
        const closedPopup = popup.current?.closed ? popup.current : null
        const reply = await postJSON<{ linked: boolean }>(
          '/user/nextcloud/poll',
          { body: { id }, signal: controller.signal }
        )
        if (controller.signal.aborted) return
        if (reply.linked || (closedPopup && popup.current === closedPopup)) {
          closePopup()
          setFlow(null)
          if (reply.linked) await refresh()
        } else {
          timer = setTimeout(poll, 2000)
        }
      } catch (err) {
        if (controller.signal.aborted) return
        if (err instanceof FetchError && err.response?.status === 429) {
          timer = setTimeout(poll, 10_000)
          return
        }
        closePopup()
        setFlow(null)
        if (err instanceof FetchError && err.response?.status === 410)
          setError(t('nextcloud_login_expired'))
        else if (
          err instanceof FetchError &&
          err.data?.reason === 'different-account'
        )
          setError(t('nextcloud_different_account'))
        else if (
          err instanceof FetchError &&
          err.data?.reason === 'already-linked'
        )
          setError(t('nextcloud_already_linked'))
        else setError(t('nextcloud_connection_error'))
        await refresh()
      }
    }
    timer = setTimeout(poll, 1000)
    return () => {
      clearTimeout(timer)
      controller.abort()
      if (polling.current === controller) polling.current = null
    }
  }, [flow, refresh, t, closePopup])

  function cancel() {
    request.current?.abort()
    request.current = null
    polling.current?.abort()
    closePopup()
    setFlow(null)
    setBusy(false)
    setError('')
  }

  async function login(server: string | undefined, openPopup = false) {
    if (!server || request.current || flow) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      if (openPopup) {
        // Open synchronously from the click, before awaiting the login request.
        popup.current = openLoginPopup('about:blank')
      }
      const result = await postJSON<Flow>('/user/nextcloud/login', {
        body: { server },
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (popup.current?.closed) {
        closePopup()
        return
      }
      if (popup.current) {
        try {
          popup.current.location.replace(result.url)
        } catch {
          // The authorization link remains available if navigation is blocked.
          closePopup()
        }
      }
      setFlow(result)
    } catch {
      if (!controller.signal.aborted) {
        closePopup()
        setError(t('nextcloud_connection_error'))
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  function openAuthorization(event: MouseEvent<HTMLAnchorElement>) {
    if (!flow) return
    if (!popup.current || popup.current.closed) {
      popup.current = openLoginPopup(flow.url)
    }
    if (!popup.current) return
    event.preventDefault()
    try {
      popup.current.focus()
    } catch {
      // The popup may no longer be accessible.
    }
  }

  return { flow, busy, error, login, cancel, openAuthorization }
}
