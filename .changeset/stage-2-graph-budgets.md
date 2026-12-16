---
"@mini-agent/core": minor
"@mini-agent/tools": minor
"mini-agent": minor
---

Bound `task_plan` graphs with an admission budget. Configuration gains
`delegation.graphMaxTokens` (default 500,000) and `delegation.graphTimeoutMs`
(default 1,800,000) plus the `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS` and
`MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS` overrides. A node is admitted only
when the graph can reserve its full token allowance and fit its full timeout
before the deadline. A node that never starts because the graph is exhausted
reports `budget_exceeded` with `graph_budget_exceeded` and
`details.dimension` (`tokens` or `time`), without a blocked cascade;
`plan_started` records the resolved budgets.