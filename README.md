# Estcool9 Overleaf CE

**An independently maintained, security-focused Overleaf Community Edition fork.**

Estcool9 Overleaf CE starts from [Overleaf Extended Community Edition (CE+)](https://github.com/yu-i-i/overleaf-cep), while tracking the [official Overleaf source](https://github.com/overleaf/overleaf). The aim is to retain the familiar editor and collaboration workflow while making multi-user compilation, compatibility, operations and long-term maintenance easier to reason about.

> [!WARNING]
> **Engineering bootstrap — not production-ready.** This repository currently contains inherited CE+ source and project documentation. No Estcool9 production image has been published, no complete staging migration has passed, and no production cutover has occurred. Do not deploy this fork against an existing Overleaf database or data volume.

This project is independent and is **not affiliated with, endorsed by, or supported by Overleaf**.

## Priorities

1. Preserve existing users, passwords, projects, history and permissions.
2. Keep the native Overleaf interface and workflow.
3. Preserve external integrations, including existing MCP clients.
4. Isolate compilation and optional code execution.
5. Keep native pdfLaTeX/latexmk reliable; experiment with alternatives only behind explicit fallback.
6. Keep optional integrations optional and keep the deployment small.

A working daily service matters more than a long feature list.

## Starting point and branches

| Item | Current baseline |
|---|---|
| CE+ parent | [yu-i-i/overleaf-cep](https://github.com/yu-i-i/overleaf-cep) |
| CE+ integration branch | `ext-ce` at `282bc7c565ac` |
| CE+ release tag | `v6.3.4-ext-v5.2` at `800e1e18c24b` |
| Official source | [overleaf/overleaf](https://github.com/overleaf/overleaf) |
| Official source snapshot | `main` at `e039ad26c5bf` |
| `upstream-tracking` | Official-source snapshot |
| `develop` | CE+ `ext-ce` integration baseline |
| `stable` | Bootstrap baseline only; not a tested release |

The GitHub repository is named **Estcool9/overleaf-cep** because GitHub's fork operation preserves the parent repository name. Keeping the genuine fork relationship is more important than creating a disconnected repository named `overleaf-ce-plus`. The current fork parent is CE+; official Overleaf is tracked as a second upstream.

## Feature status

| Capability | Inherited baseline | Estcool9 status |
|---|---|---|
| Native editor, collaboration and projects | Overleaf CE | Inherited; regression suite not yet run |
| Sandboxed compile support and TeX Live image choice | CE+ CLSI Docker runner | Source reviewed; deployment and threat model not accepted |
| Native latexmk | Overleaf CLSI | Remains the reference/default compiler |
| TeXres adapter and fallback | Separate experiment, not part of baseline | Not integrated |
| Python | CE+ browser-side Pyodide worker | Not a server-side Python service |
| Nextcloud synchronization | CE+ module | Optional; known server-selection edge case needs resolution |
| Git/GitHub integration | CE+ modules | Optional; credentials and backup semantics need testing |
| Existing MCP bridge | External deployment component | Preserve contract; full acceptance tests outstanding |
| Template gallery | CE+ module | Defer publishing until upstream security report is resolved |

See [Features](docs/FEATURES.md), [Compilation](docs/COMPILATION.md), [Python](docs/PYTHON.md) and [MCP compatibility](docs/MCP-COMPATIBILITY.md).

## Security model

Compilation of user-controlled LaTeX must be treated as execution of untrusted code. CE+'s sandbox implementation uses sibling Docker containers and a Docker API connection. The CLSI runner sets network isolation, drops capabilities, applies `no-new-privileges`, uses a seccomp profile and sets a memory limit; however, Docker API access is itself a host control plane. An unrestricted socket mounted into a broadly privileged application is not an acceptable default boundary.

Estcool9 will prefer a dedicated compile-worker boundary with narrowly scoped control, fixed image allow-lists, per-build storage, quotas, non-root execution and explicit cleanup. Until independently implemented and tested, the inherited runner must not be described as a validated Estcool9 isolation guarantee.

The CE+ template gallery has an upstream security report awaiting private disclosure. Gallery publishing is excluded from production enablement until the issue is disclosed, reviewed and fixed.

Read [Security](SECURITY.md) and [the security design](docs/SECURITY.md).

## Build from source

This is a large Yarn workspaces monorepo. The source declares Yarn 4.18.0 and Node.js 24.18.1 or later. A first build also creates a large TeX Live base image.

```bash
git clone https://github.com/Estcool9/overleaf-cep.git
cd overleaf-cep
corepack enable
corepack prepare yarn@4.18.0 --activate

cd server-ce
make build-base
make build-community
```

These are inherited CE+ build commands; they have **not yet been verified as a reproducible Estcool9 release pipeline**. Review [Installation](docs/INSTALLATION.md) and [Testing](docs/TESTING.md). Do not point a test build at production MongoDB, Redis, volumes or credentials.

No Estcool9 production Docker image or versioned release is currently published.

## Documentation

Start with [docs/START-HERE.md](docs/START-HERE.md) or [AGENTS.md](AGENTS.md).

| Area | Guide |
|---|---|
| Architecture and design decisions | [Architecture](docs/ARCHITECTURE.md) · [Decisions](docs/DECISIONS.md) |
| Install and configure | [Installation](docs/INSTALLATION.md) · [Configuration](docs/CONFIGURATION.md) |
| Upgrade, migration and rollback | [Upgrading](docs/UPGRADING.md) · [Migration](docs/MIGRATION.md) · [Rollback](docs/ROLLBACK.md) |
| Users and security | [Multi-user](docs/MULTIUSER.md) · [Security](docs/SECURITY.md) |
| Compilation | [Compilation](docs/COMPILATION.md) · [TeXres](docs/TEXRES.md) |
| Optional integrations | [Python](docs/PYTHON.md) · [Nextcloud](docs/NEXTCLOUD.md) · [GitHub](docs/GITHUB.md) |
| External automation | [MCP compatibility](docs/MCP-COMPATIBILITY.md) |
| Maintenance | [Testing](docs/TESTING.md) · [Upstream sync](docs/UPSTREAM-SYNC.md) · [Roadmap](docs/ROADMAP.md) |

## Contributing

Small, isolated, tested changes are preferred. Preserve upstream attribution and licensing, document every upstream modification, and never submit private documents, credentials, cookies, database dumps or infrastructure-specific configuration. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## License and attribution

This repository inherits GNU AGPL v3.0 from Overleaf CE/CE+ and retains upstream notices and `CREDITS.md`. Third-party components may have additional license and attribution requirements; review those before redistribution. See [LICENSE](LICENSE) and [CREDITS.md](CREDITS.md).
