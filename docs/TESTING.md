# Testing and release validation

## Reproducible CI

The repository pins Node.js `24.18.1` or later and Yarn `4.18.0`. Use Corepack.

The GitHub Actions workflow `.github/workflows/application-validation.yml` runs for PRs targeting `develop`, `main` or `stable`, pushes to `develop`, and manual dispatch. It performs an immutable lockfile install, monorepo formatting, root ESLint, then unit tests for the CLSI compile service, real-time service, CE+ Nextcloud sync service and Overleaf web application.

Run the same checks locally:

```bash
corepack enable
corepack yarn install --immutable
corepack yarn format:monorepo-check
corepack yarn lint
corepack yarn workspace @overleaf/clsi test:unit
corepack yarn workspace @overleaf/real-time test:unit
corepack yarn workspace @overleaf/nextcloud-sync test:unit
corepack yarn workspace @overleaf/web test:unit
```

These unit tests do not require production MongoDB, Redis, SMTP, storage or MCP credentials. They do not prove that service integration, browser collaboration, compilation isolation, container image builds or migrations work end-to-end.

## Test layers

1. Static: formatting, lint, type checks, docs links and YAML validation.
2. Unit: touched packages, compiler adapters, config parsing and path validation.
3. Service integration: CLSI API, files, artifacts, output validation, locking and cleanup.
4. Browser: independent sessions, collaboration, permission roles and Python worker lifecycle.
5. Security: cross-user path traversal, network denial, resource exhaustion, malicious archives, symlink/mount checks, API authorization, secrets and upload limits.
6. Operations: parallel compile load, restart/failure recovery, backup restore and rollback.
7. Migration: account/password/project/history/file/MCP parity against an isolated production restore.

## Synthetic fixtures

Keep a small synthetic project set for pdfLaTeX, XeLaTeX, LuaLaTeX, BibTeX, Biber, makeindex, TikZ, PGFPlots, local fonts, images, custom classes/styles, SyncTeX, shell escape and custom build rules. No production project content may be committed.

## Release gate

A release must include commit SHA, source and image digests, changelog, SBOM, vulnerability scan results, manual security review, compatibility matrix, multi-user tests, restore proof and rollback report. Missing tests remain **not verified**; a Docker build does not imply production readiness.
