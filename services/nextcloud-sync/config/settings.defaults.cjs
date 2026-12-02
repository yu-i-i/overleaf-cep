const { serverConfiguration, syncIntervalMs } = require('@overleaf/nextcloud-sync/protocol')

const workerConcurrency = Number(
  process.env.NEXTCLOUD_SYNC_WORKER_CONCURRENCY ?? 4
)
if (
  !Number.isSafeInteger(workerConcurrency) ||
  workerConcurrency < 1 ||
  workerConcurrency > 32
) {
  throw new Error(
    'NEXTCLOUD_SYNC_WORKER_CONCURRENCY must be a whole number between 1 and 32'
  )
}

module.exports = {
  nextcloudSync:
    process.env.NEXTCLOUD_SYNC_ENABLED?.toLowerCase() === 'true'
      ? {
          ...serverConfiguration(
            process.env.NEXTCLOUD_SYNC_SERVERS,
            process.env.NEXTCLOUD_SYNC_GRANTED_SERVERS
          ),
          interval: syncIntervalMs(
            process.env.NEXTCLOUD_SYNC_INTERVAL_SECONDS ?? 300
          ),
        }
      : undefined,
  internal: {
    nextcloudSync: {
      host: process.env.LISTEN_ADDRESS || '127.0.0.1',
      port: Number(process.env.NEXTCLOUD_SYNC_PORT || 3067),
      workerConcurrency,
    },
  },
  mongo: {
    url:
      process.env.OVERLEAF_MONGO_URL ||
      process.env.MONGO_CONNECTION_STRING ||
      process.env.MONGO_URL ||
      `mongodb://${process.env.MONGO_HOST || '127.0.0.1'}/sharelatex`,
  },
  redis: {
    lock: {
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: process.env.REDIS_PORT || '6379',
      password: process.env.REDIS_PASSWORD || '',
      db: process.env.REDIS_DB,
      maxRetriesPerRequest: parseInt(
        process.env.REDIS_MAX_RETRIES_PER_REQUEST || '20'
      ),
    },
  },
  apis: {
    web: {
      url: `http://${process.env.WEB_API_HOST || process.env.WEB_HOST || '127.0.0.1'}:${process.env.WEB_API_PORT || process.env.WEB_PORT || 3000}`,
      user: process.env.WEB_API_USER,
      pass: process.env.WEB_API_PASSWORD,
    },
    realTime: {
      url: `http://${process.env.REALTIME_HOST || '127.0.0.1'}:${process.env.REALTIME_PORT || 3026}`,
    },
    project_history: {
      url: `http://${process.env.PROJECT_HISTORY_HOST || '127.0.0.1'}:${process.env.PROJECT_HISTORY_PORT || 3054}`,
    },
  },
}
