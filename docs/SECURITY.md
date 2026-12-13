# Security design and audit notes

## Threat model

Treat project files, archives, uploaded assets, LaTeX source, build scripts and Python code as attacker-controlled. Relevant assets include sessions, other users' source files, private binaries, service credentials, host files, internal network services and the Docker control plane.

## Initial findings

- CE+ documents that unsandboxed compilation has access to the application container filesystem, network and environment.
- CE+ CLSI includes a Docker runner. It sets `NetworkDisabled`, a 1 GiB memory cap, CPU-time ulimit, `CapDrop: ALL`, `no-new-privileges` and a bundled seccomp profile. It supports an allow-list of images and runs as the configured TeX user (code default: `www-data`).
- The runner still depends on a Docker API socket, bind mounts and host-level container creation. This is powerful host control and requires careful placement, authorization, mount validation and lifecycle control.
- The runner does not set every desired control in its base options (for example pids and explicit Docker CPU quota). Readonly root is configurable rather than inherently mandatory.
- The inherited template-gallery module has an open upstream report requesting a private channel for a security issue in template publishing. Do not enable template publishing until the maintainer has privately disclosed and fixed the issue.
- Runtime review identified a root application container and no explicit app-level CPU/memory limits. Cookie, registration, network exposure and database binding require context-specific validation.

## Target compile boundary

Prefer a dedicated worker service or narrowly scoped broker/daemon on an isolated host/network. Do not provide the web container an unrestricted Docker socket. Use fixed image digests, allow-listed compiler images, non-root UID/GID, read-only root, ephemeral per-build filesystem, read-only project inputs where practical, separate output, network disabled, capability drop, seccomp/AppArmor, no-new-privileges, pids limit, CPU/memory/disk/log/output quotas, hard timeouts and deterministic cleanup.

If the worker is unavailable, fail closed for untrusted compilation. A native in-process fallback would remove the isolation boundary and is not an acceptable silent fallback.

## Other boundaries

Python runs in the inherited CE+ browser-side Pyodide worker. Evaluate resource exhaustion, browser-origin access, dependency availability and output path validation separately. A server-side worker must have its own container and quotas.

Nextcloud and Git credentials must be scoped, encrypted, access-controlled and excluded from logs. MCP authorization must be tested per user; a valid session is not permission to enumerate another user's projects.

## Required audit work

Run dependency inventory, OSV/npm/yarn scans, Trivy/Grype, secret scanning and SBOM generation. Manually review auth/session code, CSRF, XSS, upload and archive extraction, URL fetching/SSRF, path traversal, template publishing, Git remotes, OAuth callbacks, API permissions, Docker configuration and cross-user compile output.

A clean scanner result is not proof of security. No Estcool9 security certification is claimed.
