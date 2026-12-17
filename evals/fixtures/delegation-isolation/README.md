# Delegation isolation fixture

A small project the `delegation-isolation` scenario turns into a git repository
before running one isolated implementer. The scenario dirties `src/app.ts`,
adds an untracked `notes/dirty.txt`, and writes an excluded `.env` so the graph
baseline must capture dirty tracked and allowed untracked state while excluding
secret-like files.
