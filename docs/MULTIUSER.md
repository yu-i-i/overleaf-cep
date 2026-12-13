# Multi-user reliability

The editor's project permissions and real-time collaboration do not by themselves isolate arbitrary compilation code. A compile process may read files and environment available to its execution container. Use a dedicated sandbox for mutually untrusted users.

## Required scenarios

- Two existing users log in independently and access only their own and explicitly shared projects.
- Project owner, editor, reviewer and read-only collaborator permissions are enforced in the UI, API and MCP.
- Two users edit different projects concurrently.
- Two collaborators edit one shared project concurrently; document updates converge and no acknowledged write is lost.
- Simultaneous compiles have unique project/user/build directories and do not read another build's files.
- User session expiry, logout and revocation immediately remove access.
- Project archive/trash/restore preserves correct visibility.
- Worker, Redis, app and host restarts do not corrupt file trees or history.
- A timed-out or killed worker is cleaned up and cannot publish partial artifacts.

## Compile isolation tests

Create two synthetic users with distinct private test projects. Put a unique non-secret marker file in each workspace. Run concurrent adversarial builds attempting to list parent directories, read sibling paths, inspect environment, open network connections and exhaust resources. Each build must fail to access the other's files and internal services. Verify output and SyncTeX paths remain isolated.

## Queue and capacity

Measure queue depth, running jobs, p50/p95 latency, timeout/failure rate, CPU, RSS, swap, disk I/O, workspace size and cleanup lag. Derive concurrency from real load tests and resource headroom. Do not inherit a high compileConcurrencyLimit blindly.

## Status

Historical TeXres staging notes cover limited API/compile exercises only. No complete browser-session, permission, failover or adversarial cross-user test has been passed by this fork.
