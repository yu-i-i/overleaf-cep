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

## Known configuration review items

The initial source/operations review found inherited settings and runtime defaults that require operator review before staging: root application container user, lack of explicit CPU/memory limits, disabled secure-cookie flag in the observed settings, public-access and email-confirmation flags, and MongoDB authorization/bind behavior. These are findings to validate in the exact runtime and network context, not instructions to change live settings blindly.
