# Repository instructions for AI and human contributors

## Project intent

This repository is a community-maintained derivative based on Overleaf Extended Community Edition (CE+). It is not an official Overleaf product. Keep the platform lightweight, reliable, easy to upgrade and understandable to maintainers using both large and small language models.

## Read first

1. Read [docs/START-HERE.md](docs/START-HERE.md).
2. Read the upstream project documentation and the CE+ README before changing build, runtime, authentication or compilation behavior.
3. Inspect the current branch, working tree and commit history before modifying anything. Do not assume branch names or references still point to the same commits as an earlier session.

## Non-negotiable constraints

- Preserve upstream copyright notices, AGPL-3.0 licensing and all third-party notices. Review `CREDITS.md` before moving or replacing code.
- Never commit secrets, credentials, cookies, tokens, private project files, user exports, production database data or private infrastructure identifiers.
- Do not use production systems or production data for experiments.
- Never run database migrations against a live instance while developing.
- Never delete, reset or rewrite user accounts, password hashes, project IDs, project files or collaboration metadata to make a test pass.
- A production cutover requires an explicit approval from the operator after a verified staging restore and rollback test.
- Do not expose the Docker socket or grant privileged execution to compilation or Python workers without a reviewed and documented threat model.
- Treat TeX compilation and user-supplied scripts as untrusted workloads. Validate isolation boundaries with tests; do not infer safety from a container name alone.

## Product scope

Prioritize:

1. Existing Overleaf editor and collaboration behavior.
2. Reliable CE+ sandboxed compilation and administrator-controlled TeX Live images.
3. Compatibility with existing projects and authentication.
4. Existing external MCP integration compatibility without introducing shared credentials or cookies.
5. Optional, isolated Python execution.
6. Optional Nextcloud and GitHub synchronization/backup.
7. Reproducible upgrades, backups, observability and rollback.

Keep latexmk as the reference compiler. TeXres is experimental until a documented compatibility matrix and safe fallback pass. Do not make it the global default based only on benchmark results.

Do not spend time on unnecessary AI review panels, AI comments, AI-specific collaboration history or agent approval workflows. MCP compatibility is required; a new AI collaboration platform is not.

## Engineering rules

- Prefer small, isolated, reversible patches over large rewrites.
- Preserve upstream history and make upstream synchronization explicit.
- Keep optional workers and integrations disableable.
- Pin dependencies and container images for reproducible releases.
- Add tests for behavior changed; do not claim a test passed unless it was actually run.
- Record known limitations and failed tests instead of hiding them.
- Use professional English in public documentation and generic examples.
- Keep private operational detail in the maintainer's private documentation, not in this public repository.

## Required documentation for every meaningful change

A change is not complete until the relevant documentation is updated. Record:
- Why the change is needed.
- Files and interfaces changed.
- Tests executed and their actual results.
- Compatibility implications.
- Known limitations and security considerations.
- Rollback or disable procedure.

Keep `docs/START-HERE.md` current. Update architecture, installation, upgrade, migration, security, compilation and MCP documentation as the implementation evolves.

## Before proposing a release

Check formatting, lint, focused unit tests, the relevant integration tests, container build, dependency/security scans and documentation links where available. Clearly label each capability as implemented, tested, staging-only, production-deployed, not implemented or unverified.

Never mark the project production-ready until user/project preservation, authentication, collaboration, MCP isolation, sandboxing, backup restoration and rollback have all been verified in staging.
