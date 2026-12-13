# Repository agent guidance

## Project boundaries

This repository is Overleaf CE+ maintained by Estcool9. It is not official Overleaf. Preserve AGPL-3.0 and all upstream notices.

## Non-negotiable invariants

Do not break multi-user authentication, MongoDB identity/reference semantics, existing projects/files/history, collaborator permissions, compilation, MCP compatibility for connected users, email/SMTP, Nextcloud, Git/GitHub integration or compilation isolation. Do not claim compatibility without tests.

## Upstream policy

Track `overleaf/overleaf:main` as `upstream-official` and `yu-i-i/overleaf-cep:ext-ce` as `upstream-cep`. Never push to upstreams. Keep synchronization branches and PRs source-specific. Review complete patches, ancestry, overlap, security and tests; never blindly merge upstream branches.

## Production boundary

Never modify production containers, databases, volumes, DNS, proxy settings, secrets, email configuration or MCP credentials. Never deploy from CI. Use isolated staging with synthetic data only.

## Git hygiene

Do not force-push shared branches, delete existing branches/tags, rewrite history or overwrite unrelated work. Prefer a new scoped branch and PR into `develop`. Do not promote experimental changes to `main` or `stable`.

## Validation and reporting

Run the narrowest relevant tests and document exact commands/results. Clearly distinguish verified behavior from assumptions and untested capabilities. Never print secrets or user data in logs.
