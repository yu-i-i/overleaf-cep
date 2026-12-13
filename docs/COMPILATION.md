# Compilation architecture

## Reference behavior

Native pdfLaTeX + latexmk remains the compatibility reference. Preserve per-project/per-user compile directories, locking, logs, PDF artifacts, SyncTeX and the existing API. Keep other compilers and build commands as Overleaf supports them.

## Sandbox

CE+ uses a Docker-backed CLSI runner for sibling compile containers when enabled. The runner receives a selected image, command, timeout, environment, compile group and directory. It bind-mounts a compile workspace, disables networking, drops capabilities, applies `no-new-privileges`, a seccomp profile, memory and CPU-time limits, and manages container lifecycle. The Docker socket remains a critical security dependency.

Before enabling it, validate Docker socket authority; fixed allow-list; image digest verification; non-root UID; read-only root; mount source validation; symlink handling; pids/CPU/memory/disk/log/output quotas; no network; timeouts; cleanup on cancellation and host restart; container naming collision; and race/locking behavior.

## TeX Live images

Use a small administrator-managed catalogue of versioned, immutable image digests. Candidate environments include TL2026 standard/scientific/LuaLaTeX and older compatibility images. Do not pull images per build. A project may choose only from the allow-list.

## Compatibility matrix

Test pdfLaTeX, XeLaTeX, LuaLaTeX, BibTeX, Biber/biblatex, makeindex, references, multi-pass builds, TikZ, PGFPlots, custom classes/styles, local fonts, SVG/PDF/PNG/JPEG assets, shell escape policy, custom commands, SyncTeX and concurrency.

## Fallback rules

TeXres is optional and project-selectable only after tests. On incompatibility, timeout, non-zero status or invalid artifact, preserve TeXres diagnostics and run the reference latexmk path in a fresh isolated workspace. Publish only a validated complete PDF and matching log/SyncTeX set. Never replace a known-good PDF with a partial artifact. If the isolated worker is unavailable, fail closed rather than silently compile untrusted content in the web container.
