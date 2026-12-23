import { useLayoutEffect, useRef, useState } from 'react'

// Allow for rounding and small changes in the layout near the bottom.
const BOTTOM_TOLERANCE = 24

export function useLLMChatScroll(visible: boolean, isLoading: boolean) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const jumpToEnd = () => {
    following.current = true
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    setShowJump(false)
  }

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!visible || !scroll || !content) return

    const followBottom = () => {
      if (following.current) scroll.scrollTop = scroll.scrollHeight
      else onScroll()
    }
    const onScroll = () => {
      following.current = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= BOTTOM_TOLERANCE
      setShowJump(!following.current)
    }
    jumpToEnd()
    scroll.addEventListener('scroll', onScroll, { passive: true })
    // Streaming text, expanded reasoning, rendered Markdown and panel resizing
    // all affect the layout, even when the message count does not change.
    const observer = new ResizeObserver(followBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => {
      observer.disconnect()
      scroll.removeEventListener('scroll', onScroll)
    }
  }, [visible])

  useLayoutEffect(() => {
    // Start following again for a new request, but do not reset the user's
    // scroll position when the current request finishes.
    if (!visible || !isLoading || !scrollRef.current) return
    jumpToEnd()
  }, [visible, isLoading])

  return { scrollRef, contentRef, showJump, jumpToEnd }
}
