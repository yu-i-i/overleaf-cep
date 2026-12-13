# Roadmap

This roadmap describes engineering priorities, not delivery promises.

## P0 — Governance and reproducibility

- [x] Document the two-source upstream policy.
- [ ] Verify repository detachment eligibility and preserve GitHub metadata.
- [ ] Establish required branch rules and reliable CI status checks.
- [ ] Validate scheduled upstream reporting and PR branch creation.
- [ ] Capture complete branch/tag/history inventory as an archival artifact.

## P1 — Compatibility and validation

- [ ] Establish reproducible build instructions and isolated build CI.
- [ ] Add regression coverage for multi-user authentication and per-user identity.
- [ ] Test MongoDB user/project references, existing files, history and permissions.
- [ ] Validate compile jobs, sandbox boundaries and cleanup.
- [ ] Test MCP compatibility for multiple connected users.
- [ ] Validate optional SMTP, Nextcloud and Git/GitHub integrations.

## P2 — Controlled upstream maintenance

- [ ] Review official Overleaf security fixes and important core changes weekly.
- [ ] Review CE+ features, dependency updates, Docker and deployment changes weekly.
- [ ] Record inherited overlap, conflicts and rejected changes in separate PRs.
- [ ] Publish releases only after test and isolated staging gates pass.

## P3 — Release maturity

- [ ] Define supported deployment matrix and upgrade/rollback guarantees.
- [ ] Publish signed release artifacts and provenance.
- [ ] Establish maintainer/reviewer coverage and vulnerability response SLAs.
