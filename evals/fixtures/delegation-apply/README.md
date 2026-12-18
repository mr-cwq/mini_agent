# Delegation apply fixture

A small project the `delegation-apply` scenario turns into a git repository
before running an approved implementer change through worktree isolation and
ordered apply. The scenario asks for a dependent reviewer that reads the landed
file, so the graph proves the parent workspace receives the change only after
approval and before the dependent starts.
