---
"@mini-agent/providers": minor
---

Label provider attempt observations with their operation kind (`stream`,
`embed`, `models`, `probe`, batch operations, and `count_tokens`) and add
bounded, content-free stream statistics (`chunks`, `textDeltas`,
`reasoningDeltas`, `toolCalls`, `citations`, `events`) populated by the shared
attempt engine while streaming events are yielded. Non-streaming operations
omit stream stats, live model discovery and probes label attempts as `models`
and `probe`, and observer failures remain isolated.