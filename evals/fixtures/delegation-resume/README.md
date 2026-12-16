# Delegation resume fixture

A repository with one committed interrupted delegation session:
`interrupted-session.jsonl` holds a two-node plan where `scan` completed and
`report` never started, with no `graph_finished` record. `delegation-resume`
copies the session into the temporary workspace, resumes the plan through the
core path, and proves the completed node is not executed again.
