# Architecture

## Inherited application

The project is a fork of the Overleaf monorepo with CE+ extensions. Keep the familiar web editor and dashboard, project/file model, real-time collaboration and PDF preview. The major services remain separated: web/auth, real-time, CLSI, filestore, document store, Redis-backed state and MongoDB persistence. Do not add a new database or message broker unless a measured requirement justifies it.

## Target extension boundaries

```mermaid
flowchart LR
  Browser[Browser and editor] --> Web[Overleaf web application]
  Web --> RT[Real-time collaboration]
  Web --> Store[MongoDB and filestore]
  Web --> Queue[Compile request and queue]
  Queue --> Broker[Compile broker]
  Broker --> Worker[Isolated TeX worker]
  Worker --> Artifacts[PDF, log, SyncTeX and recorder]
  Artifacts --> Web
  Web -. optional .-> Python[Browser Pyodide or isolated Python worker]
  Web -. optional .-> NC[Nextcloud adapter]
  Web -. optional .-> Git[Git and GitHub adapter]
  MCP[Existing MCP gateway and identity bridge] --> Web
```

This diagram describes the target boundary, not the current deployed implementation. The dedicated broker/worker and Estcool9 adapters are proposed components, not yet implemented.

## Compilation

The inherited CLSI can use either a local LaTeX command runner or a Docker-backed runner. CE+'s Docker runner creates sibling containers through the Docker API. It sets `NetworkDisabled`, memory and CPU-time limits, drops capabilities, sets `no-new-privileges`, and loads a seccomp profile. It also bind-mounts the compile directory. The Docker API socket remains a sensitive host-control interface and must not be exposed to the web tier as an ordinary volume.

The target design separates the control interface from worker execution: allow-listed images, per-build scratch, non-root runtime user, read-only root filesystem where practical, no network by default, pids/CPU/memory/disk/output limits, cleanup, concurrency control and safe artifact transfer.

## Integrations

MCP remains an external integration contract and retains per-user identity binding. Nextcloud and Git operations use separate, scoped credentials in optional adapters. Python is optional; the inherited CE+ implementation is a browser-side Pyodide Web Worker, not a server-side multi-user Python container.

## Source boundaries

Prefer new modules or worker services. Avoid changing account/password logic, project IDs, file tree/history semantics, real-time protocols and MCP authentication without compatibility tests and an explicit migration decision.
