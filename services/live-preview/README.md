# TeXpresso live preview

Live preview is an opt-in feature. For each user and project, it starts a
[TeXpresso](https://github.com/let-def/texpresso) engine in a container and
streams page images to the editor as the user types. TeXpresso is by Frédéric
Bour. The image builds the
[fork by Dominik Peters](https://github.com/DominikPeters/texpresso), which his
VS Code extension also uses. The engine compiles the whole project, including
includes and images. It also uses the `.bbl` and `.aux` files of a normal
project compile, which the client sends with `POST /aux`. The normal project
compile stays available.

This file covers building, configuring, operating and testing the feature.
[VIEWER.md](VIEWER.md) is the protocol and design reference: the HTTP and SSE
API, session semantics, and the client contract.

## Components

- `Dockerfile` builds the engine image. It pins the Dominik Peters TeXpresso fork
  at commit `89c61f4074790e39cb87fb31d236a6e568b9b83d`.
- The engine code runs in clsi, in `services/clsi/app/js/live-preview`:
  - `LivePreviewSession.mjs` runs one engine container for a user and project.
  - `LivePreviewManager.mjs` caps and evicts sessions and exposes the public
    manager API.
  - `LivePreviewRouter.mjs` serves the internal API under `/live-preview` that
    web calls (see "Internal web to clsi API").
  - `LivePreviewService.mjs` creates the manager on first use and removes
    leftover engine containers at startup.
- The web module `services/web/modules/live-preview` contains the controllers,
  the viewer and the clsi client. It has no Docker access.
  - `LivePreviewStreamController.mjs` serves the streaming routes under
    `/project/:id/live-preview/:sessionId/*`.
  - `LivePreviewController.mjs` serves the single-file endpoint described below.
  - `LivePreviewClsiClient.mjs` implements the manager API over HTTP, by calling
    clsi.
  - `frontend` is the viewer.

## Build and enable

From the repository root, build on the TeX Live image that your instance uses
for compiles (the value of `TEX_LIVE_DOCKER_IMAGE`):

```sh
docker build --build-arg TEXLIVE_IMAGE=<TEX_LIVE_DOCKER_IMAGE> \
  -t overleaf-texpresso services/live-preview
```

The preview image is that compile image plus TeXpresso, so the preview has the
same TeX packages as normal compiles. Both images share their TeX Live layers
on the same Docker daemon, so the second copy costs little disk space. Rebuild
the preview image whenever the compile image changes. The base image must be
Debian or Ubuntu based, because the build installs packages with `apt`. Without
the build argument, the base is `docker.io/texlive/texlive:latest-full`.

The image has no ENTRYPOINT. The preview manager sets the entrypoint
`/usr/local/bin/texpresso` and the arguments
`-headless -json -stream -texlive <root file>` itself. The build also warms the
format and fontconfig caches into a read-only directory, so engines start
without a writable cache.

Set `OVERLEAF_TEXPRESSO_IMAGE` to the image name on both the web service and
clsi to enable live preview. Web uses it as the on/off switch (the single-file
endpoint answers 404 when it is unset, and the editor hides the feature), and
clsi uses it to start engines. When clsi does not have it, its `/live-preview`
API answers 503 `disabled`. In the all-in-one Community Edition container, web
and clsi share one environment, so a single variable is enough. In a deployment
with separate containers, set it on both.

### Docker access

clsi runs the engines. It uses the same Docker daemon as for sandboxed
compiles: its engine client is created like the one in `DockerRunner`, so the
same `DOCKER_HOST` or socket applies. Web has no Docker access and does not load
`dockerode`. On an instance that already has sandboxed compiles, the admin only
builds the engine image (on that daemon) and sets `OVERLEAF_TEXPRESSO_IMAGE` for
web and clsi.

Engine containers have no network and mount no host paths, so they work when
clsi itself runs in a container and reaches the daemon through a mounted socket.
Without sandboxed compiles, clsi needs access to a Docker daemon for the
engines. Use a dedicated, isolated daemon in that case and make the image
available on it. Whoever can reach the daemon controls its containers and the
host, so provision its connection securely. For a local development daemon,
point the Docker client at it, for example with
`export DOCKER_HOST=unix:///run/user/1000/podman/podman.sock` for rootless
Podman. Socket paths and UIDs are host-specific.

## Settings

clsi reads these variables (web reads only `OVERLEAF_TEXPRESSO_IMAGE`), so
restart clsi after changing them. In the all-in-one container, they go in the
shared environment.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OVERLEAF_TEXPRESSO_IMAGE` | unset | Image name. Set it on web and clsi. Unset disables live preview. |
| `OVERLEAF_TEXPRESSO_MAX_SESSIONS` | `8` | Maximum number of active engine sessions. |
| `OVERLEAF_TEXPRESSO_MAX_SESSIONS_PER_USER` | `2` | Maximum number of engine sessions one user may hold at once (one per project). `0` means no per-user cap. |
| `OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE` | `6` | Engine starts per user and minute, with a burst of the same size. Counts new sessions and automatic engine restarts. `0` means unlimited. |
| `OVERLEAF_TEXPRESSO_GLOBAL_STARTS_PER_MINUTE` | `60` | The same limit for all users together, to protect the Docker daemon. `0` means unlimited. |
| `OVERLEAF_TEXPRESSO_IDLE_MS` | `300000` | Time without a command before a session is closed. |
| `OVERLEAF_TEXPRESSO_EVICT_GRACE_MS` | `30000` | Minimum idle time before a session can be evicted to make room for a new one. |
| `OVERLEAF_TEXPRESSO_TIMEOUT_MS` | `30000` | Render timeout. |
| `OVERLEAF_TEXPRESSO_STDIN_TIMEOUT_MS` | `10000` | Time an engine write may take before the engine is treated as stalled and restarted. |
| `OVERLEAF_TEXPRESSO_PIDS_LIMIT` | `8192` | Process limit per engine container. `0` means unlimited. |
| `OVERLEAF_TEXPRESSO_MEMORY_MB` | `1024` | Memory and swap limit per engine container. |
| `OVERLEAF_TEXPRESSO_CPUS` | `4` | CPU quota per engine container. `0` means no quota. |
| `OVERLEAF_TEXPRESSO_CPU_SHARES` | `2048` | CPU weight (the Docker default is 1024). `0` means the runtime default. |
| `OVERLEAF_TEXPRESSO_CPU_FALLBACK` | on | Set to `0`, `false` or `off` to fail instead of starting engines without CPU options (see below). |

For `MAX_SESSIONS_PER_USER`, `STARTS_PER_MINUTE`, `GLOBAL_STARTS_PER_MINUTE`, `PIDS_LIMIT`, `MEMORY_MB`, `CPUS` and `CPU_SHARES`, an unset, empty or
whitespace-only value means the default. Any other value must be a plain
non-negative number: a whole number, except for `CPUS`, which may be
fractional. Values such as `1e3`, `-1` or text are rejected with a log line,
and the default is used. For `MEMORY_MB`, `0` is also invalid, because engines
never run without a memory limit.

- **Process limit.** TeXpresso keeps one forked checkpoint process per typeset
  page position and edit, so a long document needs thousands of live processes.
  A low limit such as 128 stops the preview from updating after a few edits. The memory
  limit still bounds a fork bomb.
- **CPU.** A hard quota of one CPU throttles an engine under fast typing. The
  default weight gives engines priority over compiles when CPU is contended.
- **CPU fallback.** If the runtime rejects the CPU options with a known
  "unsupported controller" error (for example rootless Podman without the cpu
  controller delegated, or a kernel without CFS quota), the engine starts
  without CPU quota and weight, and a warning is logged. The manager remembers
  this for that runtime for 10 minutes. Other errors, such as transient cgroup
  errors, a missing image or a full disk, fail the start. Memory and process
  limits are never dropped.

## Isolation

Each engine container has no network access, all capabilities dropped, a
read-only root filesystem, a 256 MiB `noexec` tmpfs at `/tmp`, and a non-root
user (UID 10001). The project files live in a per-session volume that is
mounted read-only at `/proj`. Together with the limits above, the manager
applies per-user and global session caps, idle eviction, and rate limits on
edits and page requests. Every endpoint requires a logged-in user with read
access to the project. Session IDs are UUIDs scoped to a user and project, and
state-changing requests need a CSRF token.

A user at their session cap first loses their own least recently used idle
session, and gets 429 `user-capacity` if none is idle. When the global cap is
full, the requesting user's idle sessions are evicted before anyone else's.
Creating a session or restarting an engine uses one token of the user's start
bucket and one of the global bucket. When either is empty, the request gets
429 `start-rate-limited` with a `Retry-After` header.

These controls only help if the daemon and its host enforce them. Use an
isolated daemon for untrusted documents.

An engine that dies, fails to fork (`Resource temporarily unavailable` on its
stderr) or reaches 75 % of its process limit is restarted inside the same
session (see section 2.3 of VIEWER.md). More than three restarts in
two minutes end the session with an `engine-exited` error.

## Single-file endpoint

`POST /project/:id/live-preview` renders one page of a source text sent in the
request body, with no project context. It accepts a source of at most 1 MiB, a
UUID `sessionId` and a zero-based `page` up to 10000. Invalid input returns 400
and a full server returns 429. `POST /project/:id/live-preview/close` ends the
session. The viewer uses the streaming API in VIEWER.md instead.

## Internal web to clsi API

Web calls clsi over HTTP at `Settings.apis.clsi.url`, the same address it uses
for compiles. The routes are under `/live-preview` and, like the compile API,
have no authentication: clsi must not be reachable from outside. Web does the
authentication and authorization of users. VIEWER.md, section 2.2 defines the
endpoints, the wire format and the contract version. Web refuses a clsi that
reports an older contract: the affected requests fail with 503
`clsi-incompatible` before any project data is read. Update web and clsi
together.

Things to know when operating it:

- clsi calls `reapOrphans()` at startup. It removes engine containers and
  volumes (label `cep.live-preview=1`) that a crashed clsi left behind. clsi
  has no shutdown hook for this, so stopping it leaves engine containers
  running until the next start.
- Engine sessions live in the memory of one clsi process. **Several clsi
  instances behind a load balancer are not supported yet.** Requests of one
  session would reach different instances and fail with 410 or start duplicate
  engines, and `reapOrphans()` of one instance removes the engines of the
  others on a shared daemon. Run a single clsi per daemon for live preview.
- If the stream between web and clsi breaks, web ends each subscription with
  `closed {reason:'clsi-lost'}`, and the client opens a new session. Restarting
  clsi ends all sessions the same way.
- Web times out a render after 95 s and a file upload after 120 s. clsi accepts
  request bodies up to 100 MB on this API.

nginx needs no special setup for SSE, because the response sets
`X-Accel-Buffering: no`. Keep `proxy_read_timeout` above the 15 s heartbeat.

## Tracing

Set `LIVE_PREVIEW_TRACE=1` in the web service and in clsi to record timing telemetry. It is off by default. Only allowlisted
numeric and enum fields are written (event name, command verb, sizes, counts,
timings, revision, sequence, generation), never arguments, document text, paths
or error messages.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIVE_PREVIEW_TRACE_DIR` | `<tmpdir>/live-preview-trace-<uid>` | Private directory. It is created with mode 0700, and the process refuses it if another user owns it. |
| `LIVE_PREVIEW_TRACE_MAX_BYTES` | 8 MiB | Size at which a file is rotated. |
| `LIVE_PREVIEW_TRACE_KEEP` | `5` | Number of files kept per label. |

Files are created exclusively with mode 0600 and named
`<web|clsi>-<ms>-<random>.jsonl`.

## Troubleshooting

If preview is unavailable, check these in order:

1. The live preview toggle and `OVERLEAF_TEXPRESSO_IMAGE` on both web and
   clsi (clsi answers 503 `disabled` without it).
2. The access of clsi to its Docker daemon, and whether the image exists on
   that daemon.
3. The web and clsi logs.

A 429 response means that session capacity was reached or that the session is
busy. Compilation can fail when TeX packages are missing from the image or the
project structure is unsupported.

## Tests

- `node --test services/live-preview/test/*.test.mjs` runs the engine code in
  `services/clsi/app/js/live-preview` against a mock engine and a fake Docker
  client.
- `LivePreviewSession.integration.test.mjs` runs the real engine. It needs
  `OVERLEAF_TEXPRESSO_IMAGE` and `DOCKER_HOST`, and is skipped otherwise. It
  loads `dockerode` from `services/clsi` (override with `DOCKERODE_FROM=<path to
  a package.json>`). With the repo's Yarn PnP install, run it with the PnP
  loader:

  ```sh
  NODE_OPTIONS="--require $PWD/.pnp.cjs --experimental-loader $PWD/.pnp.loader.mjs --no-warnings" \
  DOCKER_HOST=unix:///run/user/1000/podman/podman.sock \
  OVERLEAF_TEXPRESSO_IMAGE=localhost/overleaf-texpresso:latest \
  node --test services/live-preview/test/LivePreviewSession.integration.test.mjs
  ```
- The clsi routes have vitest tests in
  `services/clsi/test/unit/js/LivePreviewRouter.test.js`.
- The web module's own tests: from `services/web`, run `yarn test:unit` for the
  server code (including the clsi client) and `yarn test:frontend` for the viewer. Set
  `TEST_NAME_PATTERN=TexpressoPageList` to select tests.
- `services/live-preview/test/run-e2e.sh [web-container]` runs
  `e2e-example-project.mjs` inside the web container. The script creates a
  project from the example template and compiles it with each compiler. With
  `OVERLEAF_E2E_REQUIRE_PREVIEW=1` it also drives the whole preview stack,
  including SSE. The `OVERLEAF_E2E_*` variables are listed at the top of both
  files.
- `test/browser/` has a real-browser test. See its
  [README](test/browser/README.md).
