# Contributing

Thank you for helping improve Estcool9 Overleaf CE.

## Before opening a change

- Read [AGENTS.md](AGENTS.md), [docs/START-HERE.md](docs/START-HERE.md) and [docs/DECISIONS.md](docs/DECISIONS.md).
- Check whether behavior is inherited from Overleaf or CE+ before modifying it.
- Keep patches small and isolated. Prefer adapters and optional services over core rewrites.
- Preserve upstream license headers, notices and `CREDITS.md`.
- Never include real user projects, database dumps, private logs, emails, internal hostnames, secrets, cookies or production configuration.

## Required change description

Every pull request should state: reason; affected paths; upstream files changed; expected behavior; tests run (with exact commands); security impact; known limitations; rollback; and whether a database or configuration migration is involved.

## Tests

Run formatting and lint checks plus relevant workspace unit tests. Changes to compilation, authentication, project storage, permissions, browser code execution or MCP boundaries need negative and integration tests. A passing Docker build alone is insufficient.

## Compatibility

Preserve the default Overleaf workflow. New features should be optional and disableable. Compiler and integration defaults must not change without a migration plan and operator approval.

## Review

Security-sensitive changes require maintainer review. Do not publish exploit details for an unpatched vulnerability; follow [SECURITY.md](SECURITY.md).
