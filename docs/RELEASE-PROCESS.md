# Release process

## Branches

- `develop`: integration branch for reviewed features and upstream synchronization.
- `main`: stable, validated project releases.
- `stable`: retained compatibility branch during the transition; do not assume it is releasable until CI and staging evidence exist.
- `feature/*`, `fix/*`: scoped project changes.
- `sync/upstream-official-*`, `sync/upstream-cep-*`: independent upstream review branches.

Do not force-push shared branches or promote experimental work automatically.

## Release gates

1. Confirm the intended source revision and update the changelog.
2. Review the complete PR diff and required approvals.
3. Run documentation checks, unit/integration tests, security/dependency scans and the supported build.
4. Validate installation, upgrade and rollback in an isolated staging environment with synthetic data.
5. Confirm no secrets, user content or production configuration are included.
6. Verify AGPL-3.0 and third-party notices.
7. Create a signed/tagged version and GitHub release with a concise changelog and known limitations.
8. Preserve build provenance and test evidence.

A successful merge is not a production deployment. Production changes require a separate explicit operational authorization.
