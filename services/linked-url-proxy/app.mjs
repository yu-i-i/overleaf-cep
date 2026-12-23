import '@overleaf/metrics/initialize.js'

import express from 'express'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import Metrics from '@overleaf/metrics'
import { restrictedWebFetch } from './app/js/RestrictedWebFetch.mjs'
import LinkedUrlProxyController from './app/js/LinkedUrlProxyController.mjs'

Metrics.open_sockets.monitor(true)
Metrics.memory.monitor(logger)
Metrics.leaked_sockets.monitor(logger)

const app = express()

Metrics.injectMetricsRoute(app)
app.use(Metrics.http.monitor(logger))

app.get('/', LinkedUrlProxyController.proxy)
// Explicitly enable only on the private proxy service. The ordinary linked-file
// route and its administrator exceptions retain their existing semantics.
if (process.env.LLM_WEB_FETCH_ENABLED === 'true') {
  const allowedHosts = (process.env.LLM_WEB_FETCH_ALLOWED_HOSTS || '').split(/[\s,]+/).filter(Boolean).map(host => host.toLowerCase().replace(/\.$/, ''))
  app.post('/llm', express.json({ limit: '8kb' }), restrictedWebFetch({ blockedNetworks: Settings.blockedNetworks, allowedHosts }))
}
app.get('/status', (req, res) => res.send({ status: 'linked-url-proxy is up' }))

const host = Settings.internal.linkedUrlProxy.host
const port = Settings.internal.linkedUrlProxy.port

logger.debug('Listening at', { host, port })

const server = app.listen(port, host, function (error) {
  if (error) {
    throw error
  }
  logger.info({ host, port }, 'linked-url-proxy HTTP server starting up')
})

process.on('SIGTERM', () => {
  server.close(() => {
    logger.info({ host, port }, 'linked-url-proxy HTTP server closed')
    Metrics.close()
  })
})

