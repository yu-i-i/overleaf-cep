# Upstream synchronization

## Remotes

In a local clone, configure the three remotes:

```bash
git remote add origin https://github.com/Estcool9/overleaf-cep.git
git remote add upstream-cep https://github.com/yu-i-i/overleaf-cep.git
git remote add upstream-ce https://github.com/overleaf/overleaf.git
git fetch --all --tags
```

If `origin` already exists, verify its URL instead of adding it again.

## Branch policy

- `upstream-tracking`: official Overleaf `main` lineage.
- `develop`: CE+ `ext-ce` plus Estcool9 integration.
- `stable`: last accepted Estcool9 release only.
- Feature branches should be short-lived and merged through review.

The CE+ `main` branch was observed at the same commit as official Overleaf `main` during the initial audit. This is a snapshot observation, not a guarantee of future synchronization.

## Update procedure

1. Fetch both upstreams and tags.
2. Compare official Overleaf and CE+ commits, release tags, migrations and security advisories.
3. Update `upstream-tracking` from official Overleaf only after reviewing history.
4. Rebase or merge CE+ updates into `develop` with conflict review; do not overwrite CE+ extensions.
5. Record changed upstream files and reasons in a source-delta report.
6. Run service tests, security scans, build and staging migration.
7. Promote to `stable` only after release gates pass.

Never push unreviewed upstream updates directly to `stable`.
