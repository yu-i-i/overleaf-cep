# Python execution

## Inherited CE+ implementation

The inspected CE+ runner uses Pyodide in a browser Web Worker. It creates a Pyodide runtime, loads supported built-in packages, copies project files into a virtual `/project` filesystem, runs Python, limits output count/size and uploads generated files back to the project. Its tests cover worker lifecycle, output transfer and output-limit behavior.

This is not a dedicated server-side Python container. Browser execution has different trust and resource boundaries and the available packages are constrained by the bundled Pyodide environment; arbitrary `pip` packages are not necessarily supported.

## Estcool9 direction

Keep browser Pyodide optional for lightweight interactive calculations. Any server-side execution must be a separate worker with no access to the Overleaf app container, database, Redis, session keys or host filesystem.

Required controls: non-root UID, read-only root, ephemeral workspace, explicit input/output directories, deny-by-default network, CPU/memory/pids/disk/time/output limits, dependency allow-list and hashes, cancellation, bounded logs and cleanup. Validate every output path before upload. Do not expose service credentials to user code.

A future allow-listed environment may support CSV processing, uncertainty/statistics, NumPy/SciPy, Matplotlib, tables, `.dat` files and image conversion. Add packages only after checking image size, license, reproducibility and resource cost.

## Status

No Estcool9 server-side Python worker has been implemented or tested. The inherited Pyodide tests have not yet been run in this fork's CI.
