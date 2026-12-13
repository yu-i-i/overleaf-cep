# Architecture and project boundaries

## Project identity

Overleaf CE+ maintained by Estcool9 is an independently governed downstream project based on two upstream codebases. It is not the official Overleaf project and is not affiliated with or endorsed by Overleaf.

## Source attribution

- **Official Overleaf:** core editor, collaboration, services, deployment and Community Edition behavior inherited from `overleaf/overleaf`.
- **CE+:** extended Community Edition features and modifications inherited from `yu-i-i/overleaf-cep`.
- **Estcool9:** project-specific integration, maintenance, documentation, tests and changes authored in this repository. A feature is Estcool9-original only when its code provenance has been reviewed and recorded.
- **Experimental:** explicitly marked work not yet accepted as supported or production-safe.

## Compatibility invariants

Changes must preserve existing user identity and authentication semantics, MongoDB user/project references, project files and history, collaborator permissions, compilation, MCP client compatibility, optional Nextcloud and Git/GitHub integrations, email/SMTP behavior, and compilation isolation. These are regression requirements, not claims that every item has passed end-to-end testing.

## Integration strategy

Keep upstream source synchronization isolated by source. Review file-level changes and ancestry; account for code already inherited through the other upstream; prefer small, explainable patches. Avoid wholesale merges that obscure the source of behavior or overwrite downstream modifications.

## Runtime and operations

Production is outside the scope of repository automation. Builds and tests must run in isolated environments using synthetic data and non-production credentials. The inherited compile sandbox must not be described as an Estcool9-validated security boundary until separately assessed.
