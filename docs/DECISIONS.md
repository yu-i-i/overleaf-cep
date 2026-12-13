# Architecture decision log

## D-0001 — Use CE+ as the initial code base

- **Decision:** Start from CE+ \`ext-ce\` rather than rebuilding extensions from scratch.
- **Reason:** It already contains useful integrations and compiler-related code.
- **Source:** CE+ \`v6.3.4-ext-v5.2\` tag and \`ext-ce\` branch.
- **Risk:** Feature claims do not equal security or compatibility acceptance.
- **Rollback:** Revert Estcool9-only commits; preserve upstream history.

## D-0002 — Keep a genuine fork relationship

- **Decision:** Retain repository name \`Estcool9/overleaf-cep\` because GitHub fork creation preserves the parent repository name.
- **Reason:** Fork ancestry and attribution are more important than a preferred display name.
- **Status:** Verified as a fork of CE+; official Overleaf is retained as a second upstream.
- **Limitation:** Renaming to \`overleaf-ce-plus\` is not available through the connected fork operation.

## D-0003 — Do not expose unrestricted Docker API to web tier

- **Decision:** No Docker socket mount into the web application as the Estcool9 default.
- **Reason:** The Docker API can create privileged host resources; compile requests are attacker-controlled.
- **Alternative:** A dedicated broker/worker boundary with narrowly scoped control and explicit validation.
- **Status:** Design only; not implemented.

## D-0004 — Preserve native latexmk and make TeXres optional

- **Decision:** Keep native pdfLaTeX/latexmk as reference and default.
- **Reason:** TeXres has limited fixture evidence and does not produce \`output.fdb_latexmk\`; broad compatibility is unproven.
- **Fallback:** Run latexmk in a fresh isolated workspace and publish only validated artifacts.
- **Status:** Policy documented; adapter not integrated.

## D-0005 — Preserve external MCP identity bridge

- **Decision:** Do not replace the existing per-user MCPHub identity and authentication bridge.
- **Reason:** It is an established external contract with user-specific mappings and encrypted credential bindings.
- **Status:** No identity or credential mutation; complete two-user tests remain outstanding.

## D-0006 — Python runner distinction

- **Decision:** Treat CE+ Python as browser-side Pyodide, not a server-side worker.
- **Reason:** The inspected implementation loads Pyodide in a Web Worker and transfers output files to the project.
- **Status:** Source reviewed; no Estcool9 worker implemented.

## D-0007 — Defer template gallery publishing

- **Decision:** Do not enable the template gallery in a production configuration until its upstream private security report is disclosed and resolved.
- **Reason:** CE+ issue #288 requests a private reporting channel for a publishing vulnerability.
- **Status:** Pending upstream maintainer response and security review.

## D-0008 — Use redacted MCP identity manifests for migration proof

- **Decision:** Capture pre/post identity, MongoDB mapping, OAuth association and encrypted credential-store fingerprints with a local-only audit helper.
- **Reason:** Preserve identity continuity without placing user IDs, OAuth clients, tokens, cookies or credential values in GitHub or public test artifacts.
- **Implementation:** \`tools/mcp_identity_audit.py\` and standard-library unit tests.
- **Limitation:** Fingerprint equality does not prove successful authentication or per-tool authorization. Every linked user still requires authenticated staging acceptance tests.
- **Rollback:** The tool is read-only for source inputs and writes only a new mode-0600 manifest; remove the private manifest if it is no longer needed.
