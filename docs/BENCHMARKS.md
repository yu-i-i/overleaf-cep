# Performance evidence

## Current evidence

The repository is bootstrapped from CE+; there is no Estcool9 production benchmark yet. A previously maintained operator report contains these experimental measurements from one 21-page fixture:

| Engine | Clean-build median |
|---|---:|
| pdfLaTeX + latexmk | 5.87 s |
| TeXres | 3.60 s |

A separate 8-worker test reported 79.90 documents/minute for pdfLaTeX and 129.01 for TeXres.

These results are narrow observations and must not be treated as guaranteed speedups or production capacity. Existing notes report basic BibTeX, SyncTeX and two simultaneous CLSI builds with distinct user IDs, but not a full compatibility or isolation matrix.

## Required benchmark report

Record exact commit and image digests, fixture source hash, TeX Live version, CPU/RAM/disk, warm/cold cache, sample count, concurrency, p50/p95, CPU time, memory, failure rate, output correctness and cleanup state. Benchmark single-user latency and concurrent throughput. Compare native and alternative engines with identical fixture sets.

Do not raise concurrency based on throughput alone; protect editor responsiveness, Redis/MongoDB and available disk.
