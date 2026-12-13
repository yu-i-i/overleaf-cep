# Security policy

## Reporting

Do not report vulnerabilities in public issues. Contact the repository maintainer privately through the GitHub profile contact options and include a reproducible description, affected revision, impact and safe reproduction steps. Do not include real user data, credentials or production secrets.

## Scope

Security-sensitive areas include authentication and session handling, per-user identity, MongoDB access controls, project/collaborator authorization, compilation workers and sandboxing, MCP integrations, Git/GitHub credentials, SMTP, Nextcloud tokens, dependency supply chain and CI workflows.

## Response

The maintainer will acknowledge reports as soon as practical, assess severity and affected revisions, coordinate a fix and disclosure, and publish remediation notes when safe. No formal response-time SLA is promised until maintainer coverage is established.

## Operational safety

Do not submit secrets or production data. CI and upstream synchronization must use least-privilege tokens, must not deploy, and must not access production systems. Treat upstream code and dependency changes as untrusted until reviewed.
