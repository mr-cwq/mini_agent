---
"mini-agent": minor
---

Move interactive session state and the `/help`, `/model`, and `/permissions`
effects out of the Ink App and into an interactive Session. The Session owns
Session context, the active orchestrator profile, permission mode, usage, run
status, and Run submission; the App now forwards input and approvals and renders
the Session snapshot, so the status bar has one state owner.
