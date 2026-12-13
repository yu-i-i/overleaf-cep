# Agent handoff — initial repository review

This file records the initial public-repository handoff. It contains no production configuration or private user data.

## What was observed

- The repository contains the CE+ codebase and upstream history.
- Branches `develop`, `stable`, `ext-ce`, `main` and `upstream-tracking` were visible at the initial review. Their commit pointers are recorded in [START-HERE.md](START-HERE.md).
- There were no open issues or pull requests at the time of the initial check.
- `AGENTS.md` and `docs/START-HERE.md` were absent from the checked development baseline before this handoff.
- No custom feature implementation, full security audit, staging migration or production deployment is claimed by this documentation change.

## What this pull request contributes

- A short repository-wide contract for human and AI contributors.
- A first-reading document that captures the intended product boundaries, initial branch snapshot and safe workflow.
- A prioritized set of engineering tasks and an explicit production safety boundary.

## Immediate maintainer actions

1. Review this documentation PR and merge it only if it matches the intended branch strategy.
2. Confirm whether the desired public repository name should remain `overleaf-cep` or become `overleaf-ce-plus`. Preserve the real GitHub fork relationship if renaming.
3. Confirm the fork parent and remotes in a local clone.
4. Pin the intended CE+ baseline and official Overleaf tracking commit.
5. Continue implementation in small pull requests, with tests and English documentation.
6. Keep the existing Overleaf/MCP production installation untouched until a full staging migration and rollback are proven.

## Compatibility and privacy

The existing deployment has a per-user MCP integration. Preserve that architecture, but document only its generic contract in this public repository. All live user identifiers, email addresses, project names, cookies, tokens, host addresses, private paths and credentials belong only in the maintainer's private operations vault.

The private Obsidian handoff contains the operator-specific infrastructure context and the exact checklist for the coding agent. Public contributors should work from the safe generic documentation in this repository.
