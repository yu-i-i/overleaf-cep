# MCP compatibility contract

## Required architecture

Preserve the existing external MCP integration: per-user Overleaf identity linking, encrypted credential bindings, isolated cookie jars, restricted MCPHub identities and the authentication bridge. Do not replace it with an embedded CE+ MCP server or Interleaf authentication. Do not change OAuth client IDs, public endpoint paths or tool semantics as part of an Overleaf source migration.

The user-facing contract must remain: each MCP runtime acts as exactly one mapped Overleaf user; the bridge validates that user's session; project permissions are enforced by Overleaf; authentication must not grant access to projects owned by another user.

## Private identity inventory

Before any staging restore, migration or cutover, capture a private identity manifest from the MCPHub settings, encrypted credential-binding store and a MongoDB user-ID-only export. The helper at \`tools/mcp_identity_audit.py\`:

- Counts Overleaf shadow identities and confirms that each corresponding ID exists in the Overleaf user collection.
- Fingerprints the identity set, OAuth client IDs, token-to-user/client/scope associations and encrypted credential-binding file.
- Never emits usernames, MongoDB IDs, OAuth client IDs, tokens, cookies or credential bytes.
- Writes manifests with mode 0600. Store them outside the Git repository and compare the pre-upgrade and restored-staging manifests.

Example (replace placeholders with protected local paths; never paste real paths or manifest contents into an issue):

\`\`\`bash
python3 tools/mcp_identity_audit.py capture \\
  --settings /secure-path/mcp_settings.json \\
  --bindings /secure-path/mcp_settings.json.credentials.json \\
  --mongo-user-ids /secure-path/overleaf-user-ids.txt \\
  --label before-migration \\
  --output /secure-backup/mcp-before.private.json

python3 tools/mcp_identity_audit.py compare \\
  --before /secure-backup/mcp-before.private.json \\
  --after /secure-backup/mcp-after.private.json
\`\`\`

A passing fingerprint comparison is necessary but not sufficient: run the per-user authenticated acceptance tests below. Token association counts can change when a provider legitimately refreshes a session; any difference must be explained and revalidated, not silently waived.

## Acceptance tests

With every existing MCP-linked test account, and then with two or more independent users concurrently, verify:

- Authentication and identity binding remain valid.
- Project listing respects account and collaboration scope.
- File list/read/write works on controlled synthetic projects.
- Section operations remain authorized.
- Compile, log retrieval, PDF download and history work.
- Concurrent MCP sessions cannot cross-read cookies, bindings, project IDs or files.
- Session expiry and user revocation remove access.

Never test writes or compilation against a real user's project. Use a disposable staging copy.

## Status

The live deployment's detailed identity inventory, client names, account mappings, credential hashes and test outcomes are private operational information. Record real acceptance results in the private service log. No full post-migration acceptance claim is made by this public guide.
