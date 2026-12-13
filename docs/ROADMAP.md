# Roadmap

Status is deliberately conservative; an item is complete only after evidence exists.

## Current baseline — 2026-12-13

- The public repository is a genuine CE+ fork; the Estcool9 documentation is on \`develop\`.
- The documentation workflow passes, but the repository still has no application build, lint or service-integration pipeline.
- The production service remains unchanged; no Estcool9 image, release or production cutover exists.
- A private, read-only MCP inventory now finds four per-user Overleaf shadow identities; all four corresponding IDs exist in the live Overleaf user collection. This is an inventory only, not a successful per-user MCP acceptance test.
- The live SMTP configuration points to the existing Stalwart SMTP service over implicit TLS; the certificate/TLS handshake succeeds. No message was sent during this inspection.
- No encrypted off-host Overleaf backup or full restore proof exists. The configured remote backup target still needs privacy/key-recovery review.

## Phase A — migration and integration safety
- [x] Reconcile repository, branch and CI state.
- [x] Capture a redacted MCP identity/client-association fingerprint and cross-check linked user IDs against MongoDB.
- [ ] Verify each existing MCP identity has its intended encrypted session binding without exposing/decrypting credentials.
- [ ] Test every linked MCP user on isolated staging: auth, list, file read/write, compile, logs, PDF and history.
- [ ] Verify OAuth client/resource continuity across supported clients.
- [ ] Inventory SMTP provider/sender/DNS settings and verify staging delivery to a mail sink.
- [ ] Establish an encrypted off-host backup destination with recoverable key custody.
- [ ] Restore the complete backup to an independent staging instance and compare all user/project/file/history state.

## Phase B — repository workflow
- [ ] Make \`develop\` the default branch when repository settings are available.
- [ ] Configure branch protections/rulesets for \`develop\` and \`stable\`.
- [ ] Enable public Issues with security contact routing after private vulnerability reporting is enabled.
- [ ] Add Python unit, lint, dependency, secret-scan and container-build workflows.
- [ ] Require PRs for all changes; do not develop directly on \`develop\` or \`stable\`.

## Phase C — reliable compilation
- [ ] Build and pin the CE+ application image on an external builder.
- [ ] Implement a restricted CLSI/compile-worker boundary without Docker socket access in the web tier.
- [ ] Add per-build CPU, memory, process, disk, output and timeout limits.
- [ ] Add immutable TeX Live image catalog and per-project allow-list.
- [ ] Preserve latexmk as default; integrate TeXres only behind per-project opt-in and tested fallback.
- [ ] Complete compiler compatibility and adversarial isolation matrix.

## Phase D — optional functionality
- [ ] Assess browser Pyodide and decide whether a server Python worker is justified.
- [ ] Validate Nextcloud import/export, conflict handling and credential scoping.
- [ ] Validate private GitHub backup and full restoration.
- [ ] Add operational metrics and admin health/status visibility without introducing unnecessary infrastructure.

## Phase E — staging migration
- [ ] Create encrypted off-host backup with recoverable key.
- [ ] Restore into isolated staging with independent MongoDB, Redis, file storage and mail sink.
- [ ] Verify existing password hashes authenticate.
- [ ] Verify all user/project/file/history/collaborator invariants.
- [ ] Verify every MCP-linked user and SMTP workflows.
- [ ] Test rollback from the restored staging copy.

## Phase F — release and deployment
- [ ] Security audit and SBOM.
- [ ] Candidate release with pinned source and image digests.
- [ ] Production readiness report with all acceptance evidence.
- [ ] Explicit operator approval for production traffic cutover.
- [ ] Post-cutover monitoring while preserving the previous installation and restore artifacts.
