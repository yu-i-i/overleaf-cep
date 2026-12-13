# Contributing

Thank you for helping maintain Overleaf CE+ with Estcool9.

## Before opening a pull request

- Open or link an issue for non-trivial work.
- Keep changes focused and explain user-visible and operational impact.
- Identify whether the change is inherited from official Overleaf, CE+, or original Estcool9 work.
- Include tests and documentation; report tests not run.
- Preserve authentication, user/project identifiers, project files, collaborators, compilation and MCP compatibility.
- Never include secrets, private user/project data, database dumps, cookies or production configuration.

## Upstream-derived changes

Use separate source-specific branches and PRs for official Overleaf and CE+. Include exact source commit ranges, overlap analysis, conflict decisions, security implications and test evidence. Never push to upstream repositories.

## Validation

Run relevant tests and documentation checks. Build and staging validation must use isolated infrastructure and synthetic data. Do not test against production resources.

## Licensing

The project remains under AGPL-3.0. Preserve all upstream copyright notices, attribution files and third-party license obligations.
