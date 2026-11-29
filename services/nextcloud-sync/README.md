# Overleaf Nextcloud sync service

`nextcloud-sync` transfers changed files over WebDAV, compares revisions and processes the durable MongoDB queue. The web module links accounts and checks project permissions. During an import, the service streams the file to the private web API, which applies the edit under the Overleaf project lock. Project-history serves file downloads directly to the sync service.

## Run

The rebuilt CE image runs the service under runit when `NEXTCLOUD_SYNC_ENABLED=true`. Its internal address defaults to `http://127.0.0.1:3067`. Check it with `curl http://127.0.0.1:3067/status` or `sv status /etc/service/nextcloud-sync-overleaf`. Prometheus metrics are available at `GET /metrics`.

- set `NEXTCLOUD_SYNC_ENABLED=true`, the comma-separated public HTTPS installation URLs in `NEXTCLOUD_SYNC_SERVERS` (first is the default), and the same `NEXTCLOUD_SYNC_INTERVAL_SECONDS` (default 300).
- Optionally set `NEXTCLOUD_SYNC_SERVERS` to comma-separated display names in server-list order. Missing or empty names use the server URL. The worker does not need these display names.
- Set `NEXTCLOUD_SYNC_WORKER_CONCURRENCY` to the number of synchronization jobs that may run in parallel within one service process (default `4`, range `1`–`32`). Different project–user mappings may run together, including multiple projects of the same user. Each mapping retains its own MongoDB lease and folder protections. Raising concurrency increases simultaneous WebDAV requests and memory use.
- To decrypt existing Nextcloud app passwords, mount web's cipher file read-only at `/var/lib/overleaf/data/.token-cipher.json`, readable by the service user. If web already uses `NEXTCLOUD_TOKEN_CIPHER_PASSWORD` and a cipher label, pass the same values to the service. Set `NEXTCLOUD_TOKEN_CIPHER_FILE` for a different mount path.

## Requests and persistence

Each active mapping renews its MongoDB lease every 45 seconds. A failed renewal cancels that mapping’s HTTP requests. On shutdown the worker stops claiming jobs, cancels active requests and lets database checkpoints finish. The next pass sends unacknowledged file writes to review. If the project was disabled during such a write, its folder reservation remains until the existing expiry.

Web submits manual requests to the authenticated internal endpoint `POST /project/:projectId/sync`. A `202` response means the job is queued or already running. Editor lifecycle hooks record work directly in MongoDB, including during a service restart. The private web API checks the job lease and the user's access before applying an import. Web and the sync service share the existing `users.nextcloud` and `nextcloudProjects` data. Temporary folder reservations use the Overleaf Redis locker, with a five-minute TTL and ownership-checked renewal and release. The common database operations, HTTP helpers and protocol are exported by the service workspace from `services/nextcloud-sync/shared/`.

Unlinking and relinking update both collections in a MongoDB transaction. Detached projects have no lease or due date. A new login reattaches mappings only for the same Overleaf user, canonical server URL and authenticated Nextcloud UID. Every relink after unlink gets a fresh active link ID. A file operation already sent can finish. Its recorded intent survives unlink, so an interrupted transfer can be reviewed after relink. Account deletion purges the user's mappings.

Before changing a file in either system, the integration records its path in MongoDB. Acknowledging the resulting revision clears that path in the same database write. After an interruption, **Resume after review** compares the two copies. Matching content or two deletions advance the checkpoint. A difference requires a choice for that file. An explicit WebDAV refusal keeps the usual retry, authentication or quota handling.

For an already-linked flat project, a full pass reuses its initial directory listing. Ordinary uploads use conditional PUT and imports use conditional GET; unchanged ETags allow the worker to reuse recorded file hashes. Unchanged conflicts do not require repeated downloads. A pass that writes files does not establish a clean root ETag: the next pass checks the directory again. Nested trees, file deletions, directory creation, and destructive folder operations retain their additional verification. Read-only worker authorization checks are reused for up to five seconds; mutations still require fresh checks.

Before recursively overwriting a destination folder, the worker verifies its descendants for existing synchronization mappings. This inspection is limited to 60 seconds and 20,000 entries. If it times out, the overwrite is refused. Move the destination folder aside in Nextcloud or rename the Overleaf project before trying again.

## License

GNU Affero General Public License, version 3. See [LICENSE](LICENSE).

Copyright (c) yu-i-i, 2026. [Overleaf Extended CE](https://github.com/yu-i-i/overleaf-cep)
