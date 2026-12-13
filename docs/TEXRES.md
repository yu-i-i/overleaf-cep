# TeXres experiment

TeXres is not part of the CE+ baseline and has not been integrated into this fork. It remains optional research. Native pdfLaTeX + latexmk stays the reference and default.

## Historical measurements

Operator benchmark notes report a single 21-page fixture with clean-build medians of 5.87 s for pdfLaTeX/latexmk and 3.60 s for TeXres. A separate 8-worker run reported 79.90 vs 129.01 documents/minute. These values are experimental observations on a narrow fixture, not a service-level guarantee or general speedup claim.

The staging adapter reportedly generated PDF, log, SyncTeX and recorder output; basic BibTeX passed; two same-project builds with different user IDs succeeded using separate compile directories. TeXres did not generate `output.fdb_latexmk`. The broader compatibility matrix has not passed.

## Integration contract

- Project-level, administrator-controlled compiler choice; never a global default initially.
- Same per-project/per-user path isolation and lock contract as CLSI.
- Normalize output names and preserve log, SyncTeX and recorder behavior.
- Keep diagnostics from both compiler attempts.
- Detect failure, timeout, missing output, malformed PDF and unsupported dependencies.
- Retry latexmk in a fresh isolated directory; do not reuse partially modified artifacts.
- Validate a successful PDF before publishing it.
- Never weaken shell-escape or network policy to make a fixture pass.

## Required tests

All compilers and bibliography/indexing tools listed in [Compilation](COMPILATION.md), plus cross-references, glossary, latexmk custom dependencies, incremental builds, cancellation, repeated builds, concurrent users, corrupted cache, worker restart and fallback. Compare content correctness as well as time.

For reproducible reporting, record source/image digests, fixture hashes, warm/cold state, concurrency, CPU, memory, disk, sample count, p50/p95 and failure rates. Do not extrapolate one fixture to production.
