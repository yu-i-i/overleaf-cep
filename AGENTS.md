# Agent and maintainer guide

## Purpose

Maintain an independent, lightweight Overleaf CE+ fork without breaking upstream behavior, account data, project data or existing integrations. Private deployment operations belong only in the operator's private runbooks, never here.

## Architecture in brief

The source is the Overleaf monorepo plus CE+ extensions. The web service handles users, projects and editor workflows; real-time, document, history and filestore services provide collaboration and persistence; CLSI performs compilation. CE+ adds modules including Nextcloud synchronization, browser-side Pyodide, project inspection, template gallery and a Docker-backed compile runner. Estcool9-specific compiler services and integration adapters must remain optional and sit behind explicit interfaces.

## Important paths

| Path | Responsibility |
|---|---|
| `services/web/` | Web application, auth, UI modules and routes |
| `services/clsi/` | Compile API, runners, compile/output directories and tests |
| `services/nextcloud-sync/` | Nextcloud synchronization service |
| `services/web/modules/python-runner/` | Browser-side Python/Pyodide UI and worker |
| `services/web/modules/sandboxed-compiles/` | TeX Live image configuration |
| `server-ce/` | Community image build, settings and service startup |
| `libraries/` | Shared libraries; changes can affect many services |
| `tools/` | Monorepo tooling and migrations |
| `docs/` | Estcool9 design, operations and test contracts |

## Non-negotiable safety rules

- Never run schema migrations against production during development.
- Never point staging at production MongoDB, Redis, storage, SMTP or credentials.
- Never change password hashes, user IDs, project IDs or collaborator records to simplify a test.
- Never mount an unrestricted Docker socket into the web application.
- Never execute Python or LaTeX user code in the web process.
- Never make TeXres the default without a passing compatibility matrix and tested fallback.
- Never weaken MCP authorization or replace the existing identity-binding architecture.
- Never commit private hostnames, internal addresses, emails, tokens, cookies, project data or backups.
- Preserve `LICENSE`, `CREDITS.md` and inherited notices.

## Development and tests

The root workspace uses Node.js >=24.18.1 and Yarn 4.18.0. Enable Corepack, then use scripts declared in the relevant workspace `package.json`. Root commands include:

```bash
corepack yarn format:monorepo-check
corepack yarn lint
```

Run service-specific unit tests for every touched package; run the documented CLSI, browser and multi-user integration tests for relevant changes. Do not assume one monorepo-wide test command covers every service. See [Testing](docs/TESTING.md).

## Image build

The inherited CE+ entry points are `make build-base` and `make build-community` from `server-ce/`. The base image installs TeX Live and is large. Use a disposable builder with sufficient disk; do not build on the production Docker host without a reviewed space plan. Record base and application image digests.

## How to change features safely

1. Read the upstream implementation and its tests.
2. Write a decision note before altering an upstream contract.
3. Prefer a new module, worker or adapter over changes to core editor/auth paths.
4. Add unit and negative tests; test permission boundaries.
5. Record changed upstream files, rationale, tests, limitations and rollback.
6. Keep default workflows unchanged unless a migration explicitly opts in.

## Upstream synchronization

Use `origin` for this fork, `upstream-cep` for `yu-i-i/overleaf-cep`, and `upstream-ce` for `overleaf/overleaf`. The `upstream-tracking` branch is the official source line; `develop` integrates CE+; `stable` is reserved for tested releases. Never merge upstream changes directly into `stable`. See [Upstream sync](docs/UPSTREAM-SYNC.md).

## Release gate

Before a release, require format/lint; affected unit and integration tests; image digest and SBOM; dependency and secret scans; account/password/project preservation tests on a production copy; two-user MCP checks; compile compatibility matrix; sandbox adversarial tests; restore and rollback drill; docs and changelog review. Untested criteria remain **not verified**.

## First reading

Start at [docs/START-HERE.md](docs/START-HERE.md). Detailed design is in [Architecture](docs/ARCHITECTURE.md); operational acceptance is in [Migration](docs/MIGRATION.md), [Security](docs/SECURITY.md) and [Testing](docs/TESTING.md).
