// The acceptance image contains the same web source under test/ rather than
// installing the entire web workspace. Local tests use the monorepo source.
export const { WebProjectStore } = await import(
  process.env.NEXTCLOUD_TEST_WEB_STORE ||
    '../../web/modules/nextcloud-sync/app/src/WebProjectStore.mjs'
)
