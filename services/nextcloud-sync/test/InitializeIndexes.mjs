import migration from '../../../tools/migrations/20261127060000_create_nextcloud_indexes.mjs'

export async function initializeIndexes(db) {
  await migration.migrate({
    db: {
      users: db.collection('users'),
      nextcloudProjects: db.collection('nextcloudProjects'),
    },
  })
}
