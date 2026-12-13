# Configuration

Configuration must be explicit, environment-specific and secret-free in the repository. Use a private secret manager or protected runtime environment for credentials; commit only placeholders.

## Principles

- Pin the application image by release tag and digest.
- Pin MongoDB, Redis and compiler images independently.
- Keep registration and public access closed unless an administrator intentionally enables them.
- Use HTTPS at the reverse proxy and secure cookies when supported by the complete proxy configuration.
- Restrict database and Redis listeners to the application network; require authentication where supported and appropriate.
- Keep SMTP credentials, OAuth secrets, session signing keys and MCP bindings out of logs and source control.
- Set CPU, memory, process, storage and request limits from measured capacity.
- Use an explicit allow-list of TeX Live images; never accept an arbitrary image name from a project.
- Treat host paths in bind mounts as security-sensitive inputs.

## TeX Live image selection

Selection must resolve to an administrator-managed immutable image reference. A project may choose only from the configured allow-list. Keep one stable default and test each image with representative project fixtures. Do not pull images per build.

## Deployment review checklist

For every environment, verify container users and daemon privilege drops; read-only filesystem feasibility; CPU, memory, swap and PID controls; Linux capabilities; seccomp/AppArmor policy; container port publication; reverse-proxy trust boundaries; cookie flags; public registration; MongoDB/Redis authentication and network reachability; SMTP behavior; session/signing key handling; image digests; and backup/restore procedures.

Record environment-specific observations only in private operational notes. Do not publish production network maps, internal addresses, service names, user inventories, configuration dumps or security exceptions in this repository.
