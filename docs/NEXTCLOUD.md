# Nextcloud integration

## Design

Nextcloud is optional. Normal Overleaf editing and compilation must work when the integration is disabled. Start with explicit import/export and versioned backup/archive operations. Do not make two-way synchronization the default.

## Conflict and deletion policy

Use stable file identity, revision/ETag checks, explicit direction, idempotency keys and conflict copies. Do not silently overwrite a newer side. A deletion should be represented as a tombstone or queued confirmation until both sides agree; document restore behavior. Avoid synchronization loops by tracking origin and revision. Make recovery possible from immutable/versioned archives.

## CE+ issue to resolve

CE+ issue #282 documents a federated Nextcloud gateway/child-instance case: the OAuth grant can return a child server different from the configured gateway URL, so strict URL equality rejects an otherwise valid login and WebDAV must target the issuing child server. Any support for this behavior must validate the granted server against an administrator-configured allow-list and bind the app password only to that validated server. Never trust an arbitrary callback-provided host; validate scheme, DNS/IP ranges and redirects to prevent SSRF.

## Credentials and tests

Use per-user app passwords stored encrypted, scoped to only required WebDAV/OCS operations and omitted from logs. Test import, export, interrupted sync, duplicate events, conflicts, renames, deletes, restore, multiple accounts, expired/revoked tokens, gateway-to-child mapping and disabled mode.

## Status

Inherited service exists. Estcool9 compatibility and conflict recovery are unverified. Keep disabled until the security and acceptance tests pass.
