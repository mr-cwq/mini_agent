# ADR-0016: Bound delegation rejections and clarify protocol v1 field names

- Status: accepted. Date: 2026-12-16. Clarifies [ADR-0015](0015-delegation-engine.md).
- Context: implementing Stage 1 (#68/#69) exposed gaps between the v1 contract and a
  bounded, portable implementation: rejection envelopes had no byte cap, two spellings of
  the read-only apply status appeared, the rejection error list could exceed the agent
  loop's tool-result budget, and the non-git preflight code was named inconsistently.

## Decision

1. **Snake_case status values.** Apply and node status values are snake_case everywhere,
   including results and records. `not_applicable` replaces `notApplicable`.
2. **Optional warnings.** A Graph result may carry `warnings: string[]` (at most 10
   warnings of 500 code points) for explicit non-git unisolated mode and failed record
   writes. It is additive and counts toward the 49,152-byte result cap.
3. **Truncation field names.** The optional top-level `truncation` object uses
   `{applied, capBytes, finalBytes, rounds}`.
4. **Bounded rejections.** A tool-facing rejection envelope is capped at 49,152 UTF-8
   bytes. Messages shorten first; errors are dropped from the end in plan order and
   `errorsOmitted` counts the suffix. Validation still computes every error, and the full
   list is written to the durable `plan_rejected` record. This preserves the all-at-once
   guarantee internally while keeping the model-facing response valid JSON.
5. **One preflight code.** Implementer unavailability uses `isolation_unavailable` with a
   non-contract reason in `details` (for example `non_git_workspace`). A separate v1
   `non_git_workspace` code is not introduced.
6. **Safety caps are not protocol limits.** The parser bounds node arrays, dependency
   arrays, and strings (256 nodes, 64 dependencies per node, 64,000 code points per
   string) to protect memory. Semantic violations inside those bounds still produce
   protocol errors, not generic shape errors.

## Consequences

- The model may receive a counted prefix of a very large rejection; the audit record has
  the complete set.
- Consumers must tolerate `warnings` and `errorsOmitted`, both additive.
- No status value is added; `not_applicable` remains the only renamed spelling.
- The parser safety caps must be larger than every protocol limit so they never mask a
  semantic error.

## References

[Protocol v1](../design/delegation-protocol.md), [Stage 1 design](../design/delegation-stage-1.md),
[ADR-0015](0015-delegation-engine.md), [GLOSSARY.md](../../GLOSSARY.md).
