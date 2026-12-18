# Delegation project fixture

A repository for the delegation eval scenarios. Explore subagents read
`src/needle.ts`; an implementer writes a new file. `delegation-graph` runs a
two-node plan whose dependency executes before its dependent, and
`delegation-observability` runs two roots plus a dependent reviewer to assert
the digest, graph events, report, and transcript index.
