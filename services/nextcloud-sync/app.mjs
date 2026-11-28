import '@overleaf/metrics/initialize.js'
import Settings from '@overleaf/settings'
import Metrics from '@overleaf/metrics'
import logger from '@overleaf/logger'

logger.initialize('nextcloud-sync')
if (Settings.nextcloudSync) {
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => stop.abort())
  }
  try {
    const { start } = await import('./app/Service.mjs')
    await start(stop.signal)
  } catch (err) {
    logger.fatal(
      { type: err.name, code: err.code },
      'Nextcloud sync service stopped'
    )
    process.exitCode = 1
  }
}
Metrics.close()
