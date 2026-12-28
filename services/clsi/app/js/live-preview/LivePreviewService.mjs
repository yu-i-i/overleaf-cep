import logger from '@overleaf/logger'

// One engine manager per clsi process, created on first use so that clsi
// without OVERLEAF_TEXPRESSO_IMAGE never starts its timers or loads dockerode
// for live previews. It shares the Docker daemon that DockerRunner uses for
// sandboxed compiles (dockerode's default connection, e.g. DOCKER_HOST).
let managerPromise = null

export const isEnabled = () => Boolean(process.env.OVERLEAF_TEXPRESSO_IMAGE)

export function getManager() {
  managerPromise ??= import('./LivePreviewManager.mjs').then(
    ({ createLivePreviewManager }) => createLivePreviewManager()
  )
  return managerPromise
}

/** Removes engine containers left by a previous clsi process. */
export async function init() {
  if (!isEnabled()) return
  try {
    const manager = await getManager()
    await manager.reapOrphans()
    logger.debug('live preview enabled')
  } catch (err) {
    logger.error({ err }, 'live preview: could not remove orphaned engines')
  }
}

export async function shutdown() {
  if (!managerPromise) return
  const manager = await managerPromise
  managerPromise = null
  await manager.close()
}
