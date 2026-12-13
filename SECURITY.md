# Security policy

## Scope and status

This is an early-stage fork. No Estcool9 release has completed a security audit or production acceptance. The inherited CE+ code has not been independently certified by this project.

## Reporting a vulnerability

Please do not publish exploit details, credentials, personal data or a weaponized proof of concept in a public issue or pull request. Use GitHub's **Report a vulnerability** workflow if it is enabled for this repository. If it is unavailable, contact the repository owner privately through GitHub profile contact channels and ask for a secure reporting route. Do not send secrets or production data.

A report should include affected commit/tag, impact, preconditions, safe reproduction steps, expected vs actual behavior, and a suggested mitigation. Coordinate disclosure with maintainers.

## Maintainer response

Maintainers should acknowledge a private report, reproduce it on an isolated test system, assign severity and affected versions, prepare a minimal fix, add regression tests, review dependencies and release a security advisory when appropriate. Keep affected users informed without exposing exploit details prematurely.

## Security expectations

- Treat LaTeX and uploaded project files as untrusted input.
- Do not give the web process direct unrestricted host control through the Docker socket.
- Use isolated compile and Python workers with non-root identities, resource quotas and deny-by-default network policy.
- Keep user project content, secrets and authentication material out of logs.
- Test authorization, path traversal, archive extraction, upload handling, CSRF, XSS and cross-user isolation.
- Scan dependencies and container images, generate an SBOM, and manually review findings.
- A zero-finding scanner report is not proof of security.

See [docs/SECURITY.md](docs/SECURITY.md).
