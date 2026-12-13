# Feature inventory

Status terms: **inherited** means present in the CE+ source baseline; **reviewed** means the code has been inspected; **tested** means an Estcool9-specific test passed; **production** means deployed and accepted. Inherited does not imply tested or safe to enable.

| Feature | Source status | Estcool9 status |
|---|---|---|
| Native editor, PDF viewer, collaboration, project dashboard | Overleaf CE | Inherited; not re-regression-tested |
| User/password accounts, permissions, history | Overleaf CE | Preservation requirement; migration unverified |
| TeX Live image selection and sibling-container compile path | CE+ | Source reviewed; sandbox risk assessment and runtime validation outstanding |
| Default latexmk | Overleaf CLSI | Retain as reference compiler |
| TeXres | External prototype | Not integrated; adapter and compatibility matrix required |
| Python execution | CE+ Pyodide Web Worker | Browser-side execution; not a server-side Python worker |
| Nextcloud sync | CE+ service | Optional; federated server URL edge case known |
| Git/GitHub integration | CE+ modules | Optional; credentials and restore semantics unverified |
| MCP | Separate deployed gateway and auth bridge | Preserve; complete two-user tests outstanding |
| Template gallery | CE+ module | Defer publishing until upstream security report is resolved |
| Interleaf AI collaboration | Not selected | Excluded |

Keep the basic editor functional with optional features disabled. A feature is not production-ready until tests cover authorization, isolation, resource use, failure handling and rollback. Every additional service must justify its persistent resource cost.
