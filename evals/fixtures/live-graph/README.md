# Live graph eval fixture

A small project used only by the manual `live-graph` eval scenario (EVAL-02).

- `docs/alpha.md` and `docs/beta.md` are two independent read-only areas for
  parallel explore nodes.
- `src/greeting.ts` is the editable file a dependent implementer changes and a
  reviewer verifies after the apply lands.

The live suite must never edit this fixture in place; the scenario copies it,
initializes a git repository in the temporary workspace, and runs the fixed
delegation plan there.
