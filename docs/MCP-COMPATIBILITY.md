# MCP compatibility contract

## Required architecture

Preserve the existing external MCP integration: per-user Overleaf identity linking, encrypted credential bindings, isolated cookie jars, restricted MCPHub identities and the authentication bridge. Do not replace it with an embedded CE+ MCP server or Interleaf authentication. Do not change OAuth client IDs, public endpoint paths or tool semantics as part of an Overleaf source migration.

The user-facing contract must remain: each MCP runtime acts as exactly one mapped Overleaf user; the bridge validates that user's session; project permissions are enforced by Overleaf; authentication must not grant access to projects owned by another user.

## Acceptance tests

With two separate existing test accounts and the existing bridge, verify:

- Authentication and identity binding remain valid.
- Project listing respects account and collaboration scope.
- File list/read/write works on controlled synthetic projects.
- Section operations remain authorized.
- Compile, log retrieval, PDF download and history work.
- Concurrent MCP sessions cannot cross-read cookies, bindings, project IDs or files.
- Session expiry and user revocation remove access.

Never test writes or compilation against a real user's project. Use a disposable staging copy.

## Status

The live bridge was observed healthy during the initial infrastructure inspection. The Overleaf MCP authentication call and one account's project listing succeeded. The full two-account read/write/compile/history acceptance suite has not been run. No MCP credentials or identity records were changed.
