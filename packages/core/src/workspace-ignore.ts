/**
 * Paths that are never copied, scanned, or exposed by workspace-wide tools:
 * generated state, dependencies, build output, and secret-like files.
 */
export const FIXED_WORKSPACE_IGNORES = [
  ".git/",
  "node_modules/",
  "dist/",
  "coverage/",
  ".mini-agent/",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa*",
  ".npmrc",
  ".netrc",
];
