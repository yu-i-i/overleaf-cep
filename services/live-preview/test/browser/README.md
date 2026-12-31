# Browser test: streaming TeXpresso preview

Real headless Chromium (Playwright, Python) against the running Overleaf at
`OVERLEAF_URL` (default `http://127.0.0.1:8080`). A disposable user
(`cep-browser-*@example.invalid`) is created in the web container
(`podman exec cep-preview-web`, helpers `create-user.mjs` / `delete-user.mjs`)
and always deleted at the end, together with its projects. The test also checks
that the number of `localhost/overleaf-texpresso:latest` containers returns to
the baseline.

Run (NixOS: Playwright's downloaded Chromium lacks libnspr4, so use nixpkgs
chromium):

    nix shell nixpkgs#chromium --command \
      uv run --with playwright python services/live-preview/test/browser/test_streaming_preview.py

Env: `OVERLEAF_URL`, `OVERLEAF_WEB_CONTAINER` (default `cep-preview-web`),
`SHOT_DIR` (default `/tmp/cep-browser-shots`), `CHROMIUM` (browser binary path).
Exit code is 1 if any step FAILs; known app bugs are reported as XFAIL.
