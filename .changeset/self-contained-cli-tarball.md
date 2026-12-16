---
"mini-agent": patch
---

Package the CLI as a self-contained tarball by inlining the `@mini-agent/*`
workspace packages at build time and shipping the prompt markdown beside the
bundle. The public runtime dependencies (`commander`, `ink`, `react`) remain
declared.