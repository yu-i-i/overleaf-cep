# Git and GitHub integration

Git is optional and primarily supports administrator backup, revision comparison, export and controlled CI. Ordinary users should be able to use Overleaf without learning Git. User documents remain private by default.

## Credential rules

Use a separate, least-privilege token per account or service. Prefer fine-grained GitHub tokens or GitHub Apps with only required private repository access. Encrypt credentials at rest, never log or display them, rotate/revoke them safely, and do not store them in public Git history or shared MCP runtime configuration.

## Backup model

Push only to private repositories explicitly selected by the user or administrator. Keep immutable/versioned archives and independent restore points. Git is not a replacement for MongoDB, file storage and history backups. Test restoring a project from a Git snapshot and compare it with native project history.

## CI

GitHub Actions should compile synthetic fixtures and run code/documentation/security checks. Never upload real user projects, private logs or database dumps as CI artifacts.

## Status

Git/GitHub synchronization modules are inherited from CE+. Credential handling, private repository authorization, backup and restoration are not yet independently verified by Estcool9.
