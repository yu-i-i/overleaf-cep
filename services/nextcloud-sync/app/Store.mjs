import { MongoClient } from 'mongodb'
import Settings from '@overleaf/settings'
import RedisWrapper from '@overleaf/redis-wrapper'
import { createFolderLocker } from './FolderReservations.mjs'
import { SyncStore } from './SyncStore.mjs'

export const client = new MongoClient(Settings.mongo.url, {
  ...Settings.mongo.options,
  appName: 'nextcloud-sync',
})
export const redisClient = RedisWrapper.createClient({
  ...Settings.redis.lock,
  lazyConnect: true,
  enableOfflineQueue: false,
  autoResendUnfulfilledCommands: false,
  commandTimeout: 5000,
})
const db = client.db()
const { servers, interval } = Settings.nextcloudSync
export const store = new SyncStore(
  db.collection('users'),
  db.collection('nextcloudProjects'),
  servers,
  interval,
  db.collection('projects'),
  createFolderLocker(redisClient)
)
