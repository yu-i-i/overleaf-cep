# Upgrading

Never upgrade the only copy of a live instance. Test each source, image, database and TeX Live change on an isolated restore first.

## Procedure

1. Read the target CE+ and official Overleaf changelogs, security advisories, migration scripts and release notes.
2. Record current image tags and immutable digests, config, volume names, MongoDB and Redis versions, proxy settings and service topology.
3. Create database and filesystem backups with checksums; encrypt and copy them off-host.
4. Restore the backup to staging with separate networks, secrets, MongoDB, Redis and volumes.
5. Run upgrade migrations only on staging. Record migration logs and collection-level inventory.
6. Validate authentication with existing test accounts, IDs, project trees, permissions, deleted/archived state, history, file hashes, compiles and MCP.
7. Exercise rollback from the upgraded staging copy.
8. Require explicit operator approval before production traffic is switched.

Do not use mutable `:latest` tags for accepted releases. Pin source commit, image digest, base image digest and TeX Live digest. Keep the previous application image and a known-good data backup until acceptance is complete.
