import Settings from '@overleaf/settings'
import {
  serverConfiguration,
  serverNames,
  syncIntervalMs,
} from '@overleaf/nextcloud-sync/protocol'

// Deletion can also happen while an administrator has disabled the integration.
async function purgeMappings(filter) {
  const { getCollectionInternal } =
    await import('../../app/src/infrastructure/mongodb.mjs')
  const projects = await getCollectionInternal('nextcloudProjects')
  await projects.deleteMany(filter)
}

const purgeUser = (id) => purgeMappings({ userId: String(id) })
const cleanup = {
  projectExpired: (id) => purgeMappings({ projectId: String(id) }),
  expireDeletedUser: purgeUser,
  deleteUser: purgeUser,
}

let NextcloudModule = { hooks: { promises: cleanup } }

if (process.env.NEXTCLOUD_SYNC_ENABLED?.toLowerCase() === 'true') {
  const config = serverConfiguration(
    process.env.NEXTCLOUD_SYNC_SERVERS,
    process.env.NEXTCLOUD_SYNC_GRANTED_SERVERS
  )
  Settings.nextcloudSync = {
    ...config,
    serverNames: serverNames(config.servers, process.env.NEXTCLOUD_SYNC_SERVER_NAMES),
    interval: syncIntervalMs(
      process.env.NEXTCLOUD_SYNC_INTERVAL_SECONDS ?? 300
    ),
  }
  const [{ default: router }, { store }, { unlink }] =
    await Promise.all([
      import('./app/src/NextcloudRouter.mjs'),
      import('./app/src/NextcloudStore.mjs'),
      import('./app/src/NextcloudAccount.mjs'),
    ])
  NextcloudModule = {
    router,
    hooks: {
      promises: {
        ...cleanup,
        deleteUser: (id) => unlink(String(id), { forgetProjects: true }),
        projectContentChangedForSync: (id) => store.changed(String(id)),
      },
    },
  }
}

export default NextcloudModule
