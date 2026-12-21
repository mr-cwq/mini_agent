import {
  type CapabilityDescriptor,
  isCapabilitySupported,
} from "@mini-agent/core";
import {
  PROVIDER_CAPABILITY_REQUIREMENT_PATHS,
  type ProviderCheckReport,
  type ProviderListReport,
  type ProviderLiveModelsReport,
  type ProviderModelEntry,
} from "@mini-agent/providers";

function supportedCapabilityPaths(
  capabilities: CapabilityDescriptor,
): readonly string[] {
  return PROVIDER_CAPABILITY_REQUIREMENT_PATHS.filter((path) =>
    isCapabilitySupported(capabilities, path),
  );
}

function joinOrNone(values: readonly string[]): string {
  return values.length > 0 ? values.join(",") : "(none)";
}

export function renderProviderListText(report: ProviderListReport): string {
  const lines = ["connections:"];
  if (report.connections.length === 0) {
    lines.push("  (none)");
  }
  for (const connection of report.connections) {
    lines.push(
      `  ${connection.name}: adapter=${connection.adapter} baseURL=${connection.baseURL} apiKeyEnv=${connection.apiKeyEnv}`,
    );
  }
  lines.push("profiles:");
  if (report.profiles.length === 0) {
    lines.push("  (none)");
  }
  for (const profile of report.profiles) {
    lines.push(
      `  ${profile.name}: connection=${profile.connection} model=${profile.model} capabilities=${joinOrNone(supportedCapabilityPaths(profile.capabilities))}`,
    );
  }
  lines.push("roles:");
  if (report.roles.length === 0) {
    lines.push("  (none)");
  }
  for (const role of report.roles) {
    lines.push(
      `  ${role.name}: candidates=${joinOrNone(role.candidates)} require=${joinOrNone(role.require)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderProviderModelsText(
  profiles: readonly ProviderModelEntry[],
): string {
  const lines = ["profiles:"];
  if (profiles.length === 0) {
    lines.push("  (none)");
  }
  for (const profile of profiles) {
    lines.push(
      `  ${profile.name}: connection=${profile.connection} model=${profile.model}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderProviderLiveModelsText(
  report: ProviderLiveModelsReport,
): string {
  const lines = ["live models:"];
  if (report.connections.length === 0) {
    lines.push("  (none)");
  }
  for (const connection of report.connections) {
    lines.push(`  ${connection.connection} (${connection.adapter}):`);
    if (connection.models.length === 0) {
      lines.push("    (none)");
    }
    for (const model of connection.models) {
      const fields: string[] = [];
      if (model.displayName !== undefined) {
        fields.push(`displayName=${JSON.stringify(model.displayName)}`);
      }
      if (model.contextWindow !== undefined) {
        fields.push(`contextWindow=${model.contextWindow}`);
      }
      lines.push(
        `    ${model.id}${fields.length > 0 ? ` ${fields.join(" ")}` : ""}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderProviderCheckText(report: ProviderCheckReport): string {
  const lines = [`provider check: ${report.status}`];
  if (report.targets.length === 0 && report.roles.length === 0) {
    lines.push("(no checks)");
  }
  for (const target of report.targets) {
    lines.push(`${target.kind} ${target.name}: ${target.status}`);
    for (const check of target.checks) {
      lines.push(
        `  ${check.status.toUpperCase()} ${check.id}: ${check.detail}`,
      );
    }
  }
  for (const role of report.roles) {
    lines.push(`role ${role.name}: ${role.status}`);
    lines.push(`  ${role.status.toUpperCase()} require: ${role.detail}`);
  }
  return `${lines.join("\n")}\n`;
}
