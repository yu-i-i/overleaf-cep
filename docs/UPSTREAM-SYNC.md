# Upstream synchronization policy

Overleaf CE+ maintained by Estcool9 tracks two upstream codebases independently. Upstream repositories are read-only inputs. Never push to either upstream.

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

Two independent GitHub Actions workflows run weekly, on pushes to `develop`, and on manual dispatch:

- `.github/workflows/check-upstream-official.yml`
- `.github/workflows/check-upstream-cep.yml`

Each workflow:
1. Fetches the selected source branch and tags, plus the other upstream branch for overlap analysis.
2. Compares its source history with `origin/develop`.
3. Uses `git cherry` to identify patch-distinct commits and patch-equivalent commits already inherited through the other upstream.
4. Reports commit SHAs, changed files, tag names, likely security-relevant commit subjects and a non-mutating merge-tree conflict preview.
5. Creates an immutable `sync/upstream-official-*` or `sync/upstream-cep-*` branch at the upstream source SHA and opens or updates a PR into `develop` when patch-distinct commits are missing.

The GitHub token is scoped to repository contents, pull requests and issue fallback. The workflows never push to upstreams, force-push, merge PRs, deploy or touch production. If no merge base is found, the job attempts to open a tracking issue; if Issues are disabled or issue creation fails, the workflow fails visibly and retains its comparison report as an artifact.

A synchronization PR is a review proposal, not an instruction to merge. A merge-tree preview does not prove runtime compatibility. The PR must be reviewed file-by-file and pass the application CI plus the relevant isolated staging checks.

## Human review protocol

For every source range:

1. Record source URL, branch, common ancestor, start/end SHAs and date.
2. Review full patches, release notes, tags, security advisories and dependency changes.
3. Identify upstream changes already inherited through the other upstream. Do not duplicate them.
4. Classify each change as applicable, already present, incompatible, deferred or rejected. Explain exclusions.
5. Inspect conflicts against CE+ extensions and Estcool9-specific authentication, per-user identity, project permissions, compilation, MCP, Nextcloud, Git/GitHub and email integrations.
6. Run the required application CI and focused unit/integration tests. Use an isolated staging environment and synthetic data for operational validation.
7. Record conflicts and rejected changes in the PR.
8. Require human approval before integration.

## Branch policy

- `develop`: integration branch for reviewed features and upstream synchronization.
- `main`: stable, validated project releases.
- `stable`: retained compatibility branch during the transition; do not assume it is releasable until CI and staging evidence exist.
- `feature/*`, `fix/*`: scoped project changes.
- `sync/upstream-official-*`, `sync/upstream-cep-*`: independent upstream review branches.

Do not force-push shared branches or promote experimental work automatically.

## Production and security boundary

Treat upstream code, dependency changes and build scripts as untrusted until reviewed. Do not expose secrets in reports. Never deploy from these workflows. Never point validation at production databases, volumes, containers, credentials, DNS or proxy settings.

## Baseline (2026-12-13)

- Estcool9 `develop`: `03a567997768b35ba21111309ba1971832429d38`
- CE+ `ext-ce`: `282bc7c565acfa3647e46e988d026491aaf9d9bf`
- Official `main`: `e039ad26c5bf5422eb57b89fc7e57c75055e631d`

The two upstreams are not interchangeable. The CE+ integration baseline and official source snapshot shared the same reported SHA in the initial inventory, but their branches have different governance and may diverge. Confirm ancestry and patches before integration.
