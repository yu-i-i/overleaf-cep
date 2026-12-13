# Data migration and preservation

Migration is blocked until a complete backup has been restored and verified on isolated staging. The existing production database and volume must never be used for development experiments.

## Data to preserve

- Every user document, MongoDB `_id`, email and compatible password hash.
- Authentication and session-signing secrets required to keep sessions or credentials valid.
- Projects and project IDs; file and folder trees; binary assets; document revisions; history chunks/blobs/labels.
- Owner, collaborators, reviewers, permissions, tokens, tags and project compiler settings.
- Archived, trashed and deleted project records.
- Any external MCP identity and credential bindings (these remain outside the Overleaf migration).

## Required migration proof

| Check | Evidence |
|---|---|
| Users | Aggregate before/after counts and per-ID equality, without exporting emails into public artifacts |
| Passwords | Hashes unchanged plus successful authentication of representative existing accounts in staging |
| Projects | Project ID equality and complete inventory, including archived/trashed/deleted states |
| Files | Full path/type/size/hash comparison, including binary assets |
| Collaboration | Owners, collaborators, reviewers and permissions compare equal |
| History | Revisions, chunks, blobs and labels are accessible |
| Compiler | Existing compiler preferences and representative projects compile |
| MCP | Same endpoint, identity bindings and authorization for two separate users |
| Restore | Full restoration from off-host backup has passed |

Do not silently rehash passwords or force resets. If the target authentication implementation cannot verify an existing hash, stop the migration and investigate a compatible verifier/upgrade path.

## Cutover

The final synchronization requires a controlled write freeze, a fresh final backup, verified restore points, and a traffic switch only after the new instance is healthy. The current service, volumes and images remain intact through the acceptance period. Production cutover requires explicit operator approval.

## Current status

No staging clone or restore proof has been completed by this project. The previously documented host-local backup has valid checksums and readable compressed streams, but is not off-host and has not passed a full restore test. Sensitive operational paths belong in the operator's private runbook.
