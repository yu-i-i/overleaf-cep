#!/usr/bin/env bash
# Usage: run-e2e.sh [container]   (default cep-preview-web)
# Env: OVERLEAF_E2E_CONTAINER_CLI (default podman; e.g. docker), OVERLEAF_E2E_SSH (run the
# CLI on that ssh host). Other OVERLEAF_E2E_* vars are passed into the container.
# Copies e2e-example-project.mjs into the web container and runs it there.
set -euo pipefail
container="${1:-cep-preview-web}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cli="${OVERLEAF_E2E_CONTAINER_CLI:-podman}"
run() { # run the container CLI, over ssh if OVERLEAF_E2E_SSH is set
  if [ -n "${OVERLEAF_E2E_SSH:-}" ]; then ssh "$OVERLEAF_E2E_SSH" bash -lc "'$(printf '%q ' "$cli" "$@")'"; else "$cli" "$@"; fi
}
cat "$here/e2e-example-project.mjs" | run exec -i "$container" tee /tmp/e2e-example-project.mjs >/dev/null
args=()
while IFS='=' read -r name value; do
  case "$name" in OVERLEAF_E2E_CONTAINER_CLI|OVERLEAF_E2E_SSH) continue;; esac
  args+=(-e "$name=$value")
done < <(env | grep '^OVERLEAF_E2E_' || true)
# cwd must be the web root so settings resolve; hide JSON log lines unless E2E_VERBOSE=1
cmd=(run exec -w /overleaf/services/web "${args[@]}" "$container" node /tmp/e2e-example-project.mjs)
if [ "${E2E_VERBOSE:-0}" = 1 ]; then exec "${cmd[@]}"; fi
"${cmd[@]}" 2>&1 | grep -v '^{"name":' 
exit "${PIPESTATUS[0]}"
