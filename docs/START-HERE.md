# Start here

## What this repository is

This repository is the public starting point for an independently maintained Overleaf CE+ derivative. It inherits code and features from the Overleaf project and CE+; preserve all upstream notices and the AGPL-3.0 license. It is not officially affiliated with or supported by Overleaf.

**Current status:** repository foundation only. The presence of upstream source code or branch names does not mean that our customizations, security controls, migration path or production deployment have been validated.

## First reading

- [Repository agent instructions](../AGENTS.md)
- [Upstream CE+ README](https://github.com/yu-i-i/overleaf-cep)
- [Official Overleaf source](https://github.com/overleaf/overleaf)
- [CE+ wiki](https://github.com/yu-i-i/overleaf-cep/wiki)
- [Contributing guide](../CONTRIBUTING.md)
- [License](../LICENSE)
- [Third-party credits](../CREDITS.md)

## Initial branch snapshot

The following refs were visible during the initial repository handoff on 2026-12-13. Recheck them before relying on them; branch pointers can move.

| Ref | Observed commit | Observed meaning |
|---|---|---|
| `develop` | `282bc7c565acfa3647e46e988d026491aaf9d9bf` | CE+ baseline; commit message: `Instance stats: fix cron (#284)` |
| `stable` | `282bc7c565acfa3647e46e988d026491aaf9d9bf` | Same initial baseline; not yet evidence of a validated release |
| `ext-ce` | `282bc7c565acfa3647e46e988d026491aaf9d9bf` | CE+ source branch |
| `main` | `e039ad26c5bf5422eb57b89fc7e57c75055e631d` | Upstream Overleaf source history |
| `upstream-tracking` | `e039ad26c5bf5422eb57b89fc7e57c75055e631d` | Upstream tracking reference |

The fork also contains legacy CE+ branches. Do not delete or force-push them. Confirm the GitHub fork parent and the local Git remotes explicitly; matching file contents alone do not prove a correct fork relationship.

**Working rule:** develop changes on a dedicated topic branch and target `develop` through a pull request. Keep `stable` reserved for reviewed, tested release candidates. Do not deploy from `main` or `upstream-tracking`.

## Product priorities

1. Preserve the existing Overleaf editor, real-time collaboration and project behavior.
2. Validate CE+ sandboxed compilation and TeX Live image selection before deployment.
3. Preserve existing authentication, users, passwords, projects, file trees, owners and collaborators during migration.
4. Keep the current per-user MCP authentication architecture compatible; never replace it with a shared cookie or shared Overleaf identity.
5. Keep Python execution in a dedicated restricted worker, not inside the application container.
6. Keep Nextcloud and GitHub integrations optional and reversible.
7. Keep latexmk as the reference compiler. TeXres remains experimental and requires a real-project compatibility matrix and fallback.

## Security note

The upstream CE+ README explicitly warns that running compilation without sandboxing allows compile workloads to access the ShareLaTeX container's filesystem, network and environment. Treat this as a critical trust boundary. Verify the actual sandbox implementation and its configuration; do not describe the platform as isolated until tests demonstrate isolation.

## First engineering tasks

- [ ] Verify repository visibility, fork parent, default branch and Git remotes.
- [ ] Document the exact upstream baseline and release/version mapping.
- [ ] Inspect CE+ changes versus the official Overleaf base; identify any stale or risky patches.
- [ ] Identify actual build, lint and test commands; add a baseline CI workflow.
- [ ] Document sandbox configuration, worker privilege model and failure behavior.
- [ ] Define the project compatibility matrix for pdfLaTeX, XeLaTeX, LuaLaTeX, BibTeX, Biber, makeindex and common custom packages.
- [ ] Document the existing MCP integration contract without publishing credentials or private URLs.
- [ ] Build and test a standalone staging stack before considering any production migration.
- [ ] Design a full restore and rollback rehearsal before changing persistent data.

## Definition of done for any feature

A feature is done only when the code is implemented, a relevant automated or reproducible test is run, the result is recorded, documentation is updated, the failure mode is understood and the feature can be disabled or rolled back. Unrun tests must be marked **unverified**.

## Deployment boundary

This repository is not a production deployment instruction. Do not point experimental containers at a live MongoDB, Redis, file store or production volume. Never perform a production cutover without an explicit operator approval after successful staging restoration, user/password preservation checks, project/collaborator integrity checks, MCP verification and rollback rehearsal.
