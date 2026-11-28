import {
  connectionPromise,
  db,
  getCollectionInternal,
} from '../../../../app/src/infrastructure/mongodb.mjs'
import createEncryptor from '../../../git-sync/common/app/src/AccessTokenEncryptorHelper.mjs'
import { WebProjectStore } from './WebProjectStore.mjs'
import Settings from '@overleaf/settings'

const { servers, interval } = Settings.nextcloudSync
export const encryptor = createEncryptor('nextcloud')
export const store = new WebProjectStore(
  db.users,
  await getCollectionInternal('nextcloudProjects'),
  servers,
  interval,
  await connectionPromise
)
