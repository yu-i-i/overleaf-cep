const tags = ['server-ce']

// Keep these definitions in the migration, independent of the runtime stores.
const indexes = {
  users: [
    {
      key: { 'nextcloud.server': 1, 'nextcloud.uid': 1 },
      name: 'nextcloud.server_1_nextcloud.uid_1',
      unique: true,
      partialFilterExpression: {
        'nextcloud.server': { $type: 'string' },
        'nextcloud.uid': { $type: 'string' },
      },
    },
  ],
  nextcloudProjects: [
    {
      key: { linkId: 1, projectId: 1 },
      name: 'linkId_1_projectId_1',
      unique: true,
    },
    {
      key: { server: 1, due: 1 },
      name: 'nextcloud_enabled_due',
      partialFilterExpression: { enabled: true, due: { $exists: true } },
    },
    {
      key: { projectId: 1 },
      name: 'projectId_1',
    },
    {
      key: { unlinkAfter: 1 },
      name: 'unlinkAfter_1',
      expireAfterSeconds: 0,
    },
    {
      key: { server: 1, folderId: 1 },
      name: 'server_1_folderId_1',
      unique: true,
      partialFilterExpression: { folderId: { $type: 'string' } },
    },
  ],
}

// Use the supplied collection handles so acceptance tests can run the exact
// migration against a disposable database without opening another connection.
const migrate = async ({ db }) => {
  for (const [collection, definitions] of Object.entries(indexes)) {
    for (const { key, ...options } of definitions) {
      await db[collection].createIndex(key, options)
    }
  }
}

const rollback = async ({ db }) => {
  for (const [collection, definitions] of Object.entries(indexes)) {
    for (const { name } of definitions) {
      try {
        await db[collection].dropIndex(name)
      } catch (err) {
        if (err.code !== 26 && err.code !== 27) throw err
      }
    }
  }
}

export default { tags, migrate, rollback }
