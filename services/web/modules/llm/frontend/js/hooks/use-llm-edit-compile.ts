import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { DetachCompileContext } from '@/shared/context/detach-compile-context'

type CompilePhase = 'idle' | 'ready' | 'running' | 'unavailable'

// Applying an edit only makes compilation available. Start the ordinary
// editor compiler exclusively in response to an explicit button click.
export function useLLMEditCompile(rootPath: string | null | undefined) {
  const compile = useContext(DetachCompileContext)
  const [phase, setPhase] = useState<CompilePhase>('idle')
  const [target, setTarget] = useState<string>()
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const prepare = useCallback((path: string | null | undefined) => {
    setTarget(path || undefined)
    setPhase(path ? 'ready' : 'unavailable')
  }, [])
  const canCompile = !!compile && !!target && target === rootPath && !compile.isNetworkStalled && !compile.compiling && phase !== 'running'
  const request = useCallback(async () => {
    if (!compile || !canCompile || running.current) return
    running.current = true
    setPhase('running')
    try {
      await compile.startCompile()
      // The PDF/log viewer reports the compilation result, not this promise.
      if (mounted.current) setPhase('ready')
    } catch {
      if (mounted.current) setPhase('unavailable')
    } finally {
      running.current = false
    }
  }, [compile, canCompile])

  return { phase, prepare, request, canCompile, busy: phase === 'running' }
}
