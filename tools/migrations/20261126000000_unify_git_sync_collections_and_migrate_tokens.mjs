import { db, getCollectionNames, getCollectionInternal } from './lib/mongodb.mjs'
import createAccessTokenEncryptor from '../../services/web/modules/git-sync/common/app/src/AccessTokenEncryptorHelper.mjs'

const tags = ['server-ce']

async function migrate() {
  const collections = new Set(await getCollectionNames())

  const renames = [
    ['githubSyncProjectStates', 'gitSyncProjectStates'],
    ['githubSyncUserCredentials', 'gitSyncUserCredentials'],
  ]

  for (const [oldName, newName] of renames) {
    if (collections.has(oldName) && collections.has(newName)) {
      throw new Error(
        `Both ${oldName} and ${newName} exist; resolve this before migrating`
      )
    }
  }

  // Migrate legacy project states.
  if (collections.has('githubSyncProjectStates')) {
    const states = db.githubSyncProjectStates
    const unexpectedProvider = await states.findOne({
      provider: { $exists: true, $nin: ['github', null] },
    })

    if (unexpectedProvider) {
      throw new Error('githubSyncProjectStates contains non-GitHub states')
    }

    await states.updateMany(
      { provider: null },
      { $set: { provider: 'github' } }
    )

    await states.createIndex(
      { projectId: 1, provider: 1 },
      { unique: true }
    )

    for (const index of await states.indexes()) {
      if (
        index.unique &&
        Object.keys(index.key).length === 1 &&
        index.key.projectId === 1
      ) {
        await states.dropIndex(index.name)
      }
    }

    await states.rename('gitSyncProjectStates')
  }

  // Migrate credentials from either legacy or ext-ce installations.
  const legacy = collections.has('githubSyncUserCredentials')

  if (!legacy && !collections.has('gitSyncUserCredentials')) {
    return
  }

  const collectionName = legacy
    ? 'githubSyncUserCredentials'
    : 'gitSyncUserCredentials'

  const providers = legacy
    ? ['github']
    : ['github', 'gitlab', 'gitea']

  const credentials = await getCollectionInternal(collectionName)
  const users = await getCollectionInternal('users')
  const encryptor = legacy
    ? createAccessTokenEncryptor('github')
    : null

  const projection = { userId: 1 }
  for (const provider of providers) {
    projection[provider] = 1
  }

  const cursor = credentials.find({}, { projection })

  try {
    for await (const record of cursor) {
      const update = {}

      for (const provider of providers) {
        let encrypted = record[provider]

        if (encrypted == null) {
          continue
        }

        if (typeof encrypted !== 'string' || encrypted.length === 0) {
          throw new Error(
            `Invalid ${provider} credentials for record ${record._id}`
          )
        }

        // Only legacy GitHub credentials require token conversion.
        if (legacy) {
          let stored

          try {
            stored = await encryptor.decryptToJson(encrypted)
          } catch {
            throw new Error(
              `Cannot decrypt GitHub credentials for record ${record._id}`
            )
          }

          if (typeof stored === 'string' && stored.length > 0) {
            try {
              encrypted = await encryptor.encryptJson({ token: stored })
            } catch {
              throw new Error(
                `Cannot encrypt GitHub credentials for record ${record._id}`
              )
            }
          } else if (
            !stored ||
            typeof stored !== 'object' ||
            typeof stored.token !== 'string' ||
            stored.token.length === 0
          ) {
            throw new Error(
              `Invalid GitHub credentials for record ${record._id}`
            )
          }
        }

        update[`gitSync.${provider}`] = encrypted
      }

      if (Object.keys(update).length === 0) {
        continue
      }

      const result = await users.updateOne(
        { _id: record.userId },
        { $set: update }
      )

      if (result.matchedCount !== 1) {
        throw new Error(
          `User not found for credential record ${record._id}`
        )
      }
    }
  } finally {
    await cursor.close()
  }

  await credentials.drop()
}

// The legacy collections and credentials cannot be reconstructed by a rollback.
async function rollback() {
  throw new Error('The Git synchronization data migration is irreversible')
}

export default { tags, migrate, rollback }
