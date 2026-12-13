# Upstream synchronization policy

This project tracks two independent source repositories. Upstream repositories are read-only inputs; never push to either.

| Remote | Repository | Branch | Role |
|---|---|---|---|
| `origin` | `Estcool9/overleaf-cep` | `develop`, `main`, `stable` | Project of record |
| `upstream-official` | `overleaf/overleaf` | `main` | Official Community Edition source |
| `upstream-cep` | `yu-i-i/overleaf-cep` | `ext-ce` | Extended CE+ integration |

## Local setup

```bash
git remote -v
git remote add upstream-official https://github.com/overleaf/overleaf.git
git remote add upstream-cep https://github.com/yu-i-i/overleaf-cep.git
git fetch origin --prune --tags
git fetch upstream-official main --tags
git fetch upstream-cep ext-ce --tags
```

If a remote already exists, verify its URL and update it rather than adding a duplicate. Never push to upstream remotes.

## Automated checks

Two independent GitHub Actions workflows run weekly and on manual dispatch:

- `.github/workflows/check-upstream-official.yml`
- `.github/workflows/check-upstream-cep.yml`

Each fetches its designated branch, compares it with `develop`, uploads a commit/diff-stat report, and attempts to open a source-specific review PR when commits are pending. The workflows do not merge, deploy, modify production, or write to upstream. GitHub token permissions are limited to read contents and create PRs/issues. If the branch cannot be created or the comparison has no merge base, inspect the report and create a manual tracking issue.

**Important limitation:** the initial automation is a comparison/reporting gate, not a semantic code port. A PR must contain a dedicated synchronization branch with the reviewed source changes before it can be merged. Do not treat a report-only PR or a raw merge-base comparison as proof that a source change is compatible. If branch creation from the workflow is unavailable, create the branch manually after reviewing the report.

## Review protocol

For every source range:

1. Record the upstream URL, branch, starting SHA, ending SHA, and date.
2. Review commit messages, full patches, release notes, security advisories and dependency changes.
3. Identify changes already inherited through the other upstream. Do not duplicate them.
4. Classify changes as applicable, already present, incompatible, deferred or rejected. Explain each exclusion.
5. Inspect conflicts against CE+ extensions and Estcool9-specific authentication, per-user identity, project permissions, compilation, MCP, Nextcloud, Git/GitHub and email integrations.
6. Prepare one isolated `sync/upstream-official-*` or `sync/upstream-cep-*` branch. Never combine both sources into one opaque merge.
7. Run focused unit/integration tests, repository CI, security checks and isolated staging validation.
8. Open a PR to `develop` with the exact source range and test evidence. Require human review.
9. Record conflicts and rejected changes in the PR and maintenance log.

## Security and production boundary

Treat upstream code, dependency changes and build scripts as untrusted until reviewed. Do not expose secrets in reports. Never deploy from these workflows. Never point validation at production databases, volumes, containers, credentials, DNS or proxy settings.

## Baseline (2026-12-13)

- Estcool9 `develop`: `03a567997768b35ba21111309ba1971832429d38`
- CE+ `ext-ce`: `282bc7c565acfa3647e46e988d026491aaf9d9bf`
- Official `main`: `e039ad26c5bf5422eb57b89fc7e57c75055e631d`

The two upstreams are not interchangeable. The current CE+ integration baseline and official source snapshot share the same reported SHA in this inventory, but the branches have different governance and may diverge. Confirm ancestry and patches before integration.
