# ADR-0008: Secret containment in checkpoints and logs

- Status: accepted; extended by [ADR-0023](0023-provider-gateway-boundary.md) for v0.3.0 provider credentials and redaction
- Date: 2026-12-14
- Related: [ADR-0006](0006-run-level-file-snapshots.md), [ADR-0007](0007-approval-rules.md)

## Context

Checkpoints copy workspace files, and shell output logs capture whatever a
command prints. Either can duplicate credentials into `.mini-agent/`. Restoring
those files is useful but must not outweigh keeping secrets out of local
artifacts.

## Decision

- Checkpoints exclude secret-like files: `.env`, `.env.*`, `*.pem`, `*.key`,
  `id_rsa*`, `.npmrc`, `.netrc`.
- Before tool-output logs are written, redact:
  - values of environment variables whose names match
    `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL`;
  - `Bearer <token>` sequences.
- Create `.mini-agent` with mode 0700 where the platform supports it. On
  Windows, rely on the user-profile ACL.
- Excluded files are not restorable. Documentation states this explicitly.

v0.3.0 extension (ADR-0023): provider credentials add OS keychain resolution
(environment variable first, then keychain, fail closed) and provider-wide
error/trace/CLI redaction boundaries beyond checkpoint/log redaction.

## Consequences

- Credentials are less likely to appear in checkpoints or logs.
- Redaction is heuristic: secrets printed from files or generated at runtime may
  still reach the logs. The logs remain local and uncommitted.
- Users who need to restore `.env`-style files must manage them outside the
  agent's checkpoint mechanism.
