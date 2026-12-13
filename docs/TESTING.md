# Testing and release validation

## Developer checks

The monorepo declares Node.js >=24.18.1 and Yarn 4.18.0. Use Corepack. Root checks include:

```bash
corepack yarn format:monorepo-check
corepack yarn lint
```

Run workspace-specific unit tests from the workspace package scripts. Record exact commands and output. Run affected service integration tests and browser tests separately.

## Pull request automation

The `Application validation` workflow runs for pull requests targeting `develop`, pushes to `develop`, and manual dispatches. It installs the exact Node.js and Yarn versions declared by the repository, uses an immutable lockfile install, checks monorepo formatting, runs the root linter, and executes each workspace's explicitly declared `test:ci` script.

The workflow runs only unit-test scripts marked for CI by their workspace maintainers. It does not imply that service acceptance tests, browser tests, database/Redis integrations, compiler compatibility tests, Docker image builds, or deployment smoke tests have passed. Those remain separate release and staging gates.

## Test layers

1. Static: formatting, lint, type checks, docs links, YAML validation.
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
