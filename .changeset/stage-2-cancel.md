---
"@mini-agent/core": minor
---

Cancel concurrent graphs without losing evidence. A parent abort stops
admissions, drains every in-flight node, and records cancelled nodes with their
partial usage, transcript, and evidence before sweeping unstarted nodes. A
completed result is preserved; work still running when the abort is observed
is relabeled `cancelled`, while a node whose terminal status already committed
keeps it, so cancellation never relabels a settled graph. Capacity leases are
released at settlement and on every pre-start abort path.