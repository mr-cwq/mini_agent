import { ConfigError, type PermissionMode } from "@mini-agent/core";

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "ask",
  "auto",
];

export function parsePermissionMode(
  value: string | undefined,
): PermissionMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if ((PERMISSION_MODES as readonly string[]).includes(value)) {
    return value as PermissionMode;
  }
  throw new ConfigError(
    `Invalid permission mode "${value}". Expected one of: ${PERMISSION_MODES.join(", ")}.`,
  );
}
