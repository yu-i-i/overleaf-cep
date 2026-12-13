# Roadmap

Status is deliberately conservative; an item is complete only after evidence exists.

## Phase A — Discovery
- [x] Inspect live service and connected documentation.
- [x] Confirm user/project aggregate counts and image/engine baseline.
- [x] Review CE+ branch/tag and selected sandbox/Python/Nextcloud code.
- [ ] Complete external backup and restore assessment.
- [ ] Review reverse-proxy, database network and firewall exposure.

## Phase B — Repository foundation
- [x] Create genuine CE+ fork.
- [x] Create `upstream-tracking`, `develop`, `stable`.
- [x] Add architecture, security, migration and maintainer documentation.
- [ ] Enable private vulnerability reporting and branch protections.
- [ ] Add complete CI, SBOM and release workflows.

## Phase C — Selective feature review
- [ ] Review CE+ feature security and licensing.
- [ ] Resolve the template-gallery security report before considering it.
- [ ] Confirm Nextcloud grant-server validation and conflict behavior.
- [ ] Retain only required user-facing modules; exclude AI collaboration extras.

## Phase D — Compiler platform
- [ ] Implement restricted compile broker/worker without exposing an unrestricted socket to the web app.
- [ ] Add pinned TeX Live image catalogue and project allow-list.
- [ ] Preserve latexmk default; integrate TeXres behind per-project opt-in and fail-safe fallback.
- [ ] Complete compiler, concurrency and adversarial isolation matrix.

## Phase E — Optional integrations
- [ ] Evaluate browser Pyodide limits and define whether a server Python worker is justified.
- [ ] Add optional Nextcloud import/export with safe conflict handling.
- [ ] Validate private GitHub backup and restoration.
- [ ] Preserve MCP bridge and complete two-user acceptance tests.

## Phase F — Staging migration
- [ ] Create encrypted off-host backup.
- [ ] Restore into isolated staging and verify every account/project/hash.
- [ ] Verify existing passwords and MCP mappings.
- [ ] Test rollback.

## Phase G — Release and deployment
- [ ] Security audit and SBOM.
- [ ] Candidate release with pinned digests.
- [ ] Production readiness report.
- [ ] Explicit operator approval for traffic cutover.
- [ ] Post-cutover monitoring while preserving rollback artifacts.
