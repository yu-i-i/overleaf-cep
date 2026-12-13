# Testing and release validation

## Developer checks

The monorepo declares Node.js >=24.18.1 and Yarn 4.18.0. Use Corepack. Root checks include:

\`\`\`bash
corepack yarn format:monorepo-check
corepack yarn lint
\`\`\`

For Estcool9's redacted MCP identity audit helper, which uses only the Python standard library:

\`\`\`bash
python3 -m unittest discover -s tests -p "test_*.py" -v
\`\`\`

Never commit private identity manifests, raw MCPHub settings, credential-binding files, MongoDB user-ID exports or production test data.

## Test layers

1. Static: formatting, lint, type checks, docs links, YAML validation.
2. Unit: touched packages, compiler adapters, config parsing and path validation.
3. Service integration: CLSI API, files, artifacts, output validation, locking and cleanup.
4. Browser: independent sessions, collaboration, permission roles and Python worker lifecycle.
5. Security: cross-user path traversal, network denial, resource exhaustion, malicious archives, symlink/mount checks, API authorization, secrets and upload limits.
6. Operations: parallel compile load, restart/failure recovery, backup restore and rollback.
7. Migration: account/password/project/history/file/MCP parity against an isolated production restore.

## Synthetic fixtures

Keep a small synthetic project set for pdfLaTeX, XeLaTeX, LuaLaTeX, BibTeX, Biber, makeindex, TikZ, PGFPlots, local fonts, images, custom classes/styles, SyncTeX, shell escape and custom build rules. No production project content may be committed.

## Release gate

A release must include commit SHA, source and image digests, changelog, SBOM, vulnerability scan results, manual security review, compatibility matrix, multi-user tests, restore proof and rollback report. Missing tests remain **not verified**; a Docker build does not imply production readiness.
