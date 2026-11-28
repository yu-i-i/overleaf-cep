import { applyRoutes } from './Router.mjs'
import express from 'express'
import logger from '@overleaf/logger'
import Metrics from '@overleaf/metrics'
import Settings from '@overleaf/settings'
import { client, redisClient, store } from './Store.mjs'
import { run } from './Worker.mjs'

export async function start(signal) {
  const app = express()
  Metrics.injectMetricsRoute(app)
  app.use(Metrics.http.monitor(logger))
  applyRoutes(app, store, Settings.apis.web)

  let server
  try {
    await client.connect()
    await redisClient.connect()
    if (signal.aborted) return
    const { host, port } = Settings.internal.nextcloudSync
    await new Promise((resolve, reject) => {
      server = app.listen(port, host, resolve)
      server.once('error', reject)
    })
    logger.info({ host, port }, 'Nextcloud sync service listening')
    await run(signal)
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    redisClient.disconnect()
    await client.close()
  }
}
