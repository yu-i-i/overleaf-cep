# Rollback runbook

## Preconditions

Keep the previous production image digest, Compose configuration, runtime environment, MongoDB backup, filesystem backup, Redis snapshot where required, and reverse-proxy configuration. Store encrypted copies off-host. Record the exact point-in-time and checksums.

## Rollback sequence

1. Declare the rollback and stop new traffic to the candidate instance.
2. Stop writes to the candidate application using the reviewed maintenance procedure.
3. Preserve candidate logs and data for diagnosis; do not delete the candidate volumes.
4. Restore the previous application image and configuration.
5. If any schema/data migration ran, restore the matching pre-upgrade MongoDB and filesystem snapshots as one consistent recovery set. Do not point an old application at an incompatible post-migration database.
6. Restore Redis only according to the verified recovery design; determine whether Redis state can be safely rebuilt.
7. Restore reverse-proxy routing to the previous service.
8. Verify login, project listing, file read/write, compilation, permissions and MCP access.
9. Keep the candidate and evidence until root cause is understood.

Never drop the live database, reuse staging secrets, mount an old app against unknown new data, delete original volumes, or assume a successful container start means the data is healthy.

Rollback has not yet been exercised on an isolated restored production copy. No production cutover has occurred.
