import { ProviderError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "../config/normalize.js";
import type { ModelRole, ProviderConfig } from "../config/schema.js";
import { createProviderCredentialService } from "../credentials/service.js";
import { ProviderKeychainError } from "../credentials/types.js";
import { FakeProviderKeychainBackend } from "../testing/credentials.js";
import { checkProviderDiagnostics } from "./index.js";

function configWithRoles(
  roles: Record<string, ModelRole> = {},
): ProviderConfig {
  return normalizeProviderConfig(
    {
      providers: {
        primary: {
          adapter: "openai-compatible",
          baseURL: "https://primary.example.com/v1",
          apiKeyEnv: "PRIMARY_KEY",
        },
        secondary: {
          adapter: "openai-compatible",
          baseURL: "https://secondary.example.com/v1",
          apiKeyEnv: "SECONDARY_KEY",
        },
      },
      models: {
        main: {
          connection: "primary",
          model: "main-model",
          capabilityOverrides: { tools: false },
        },
        backup: { connection: "secondary", model: "backup-model" },
      },
      roles,
    },
    { env: {} },
  ).config;
}

describe("checkProviderDiagnostics", () => {
  it("passes a profile target with env source only and skips unspecified capabilities", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "env hit must not touch the keychain",
      ),
    });
    const config = configWithRoles({ utility: { candidates: ["main"] } });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "secret-env-value" },
      keychainBackend: backend,
    });

    const report = await checkProviderDiagnostics({
      config,
      credentials,
      target: "main",
    });

    expect(report).toEqual({
      status: "pass",
      targets: [
        {
          kind: "profile",
          name: "main",
          status: "pass",
          checks: [
            {
              id: "config",
              status: "pass",
              detail:
                'Profile "main" resolves to connection "primary" (adapter "openai-compatible").',
            },
            {
              id: "capabilities",
              status: "skip",
              detail: "No capability requirements were requested.",
            },
            {
              id: "credential",
              status: "pass",
              detail: "Credential source: env (PRIMARY_KEY).",
              credential: { source: "env", envVar: "PRIMARY_KEY" },
            },
          ],
        },
      ],
      roles: [
        {
          name: "utility",
          status: "pass",
          detail:
            'Role "utility" resolves to profile "main" (no capability requirements).',
          selected: "main",
        },
      ],
    });
    expect(backend.calls).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("secret-env-value");
  });

  it("checks capability leaf paths against effective profile overrides", async () => {
    const config = configWithRoles();
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "secret", SECONDARY_KEY: "secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const failed = await checkProviderDiagnostics({
      config,
      credentials,
      target: "profile:main",
      capabilities: ["streaming", "tools"],
    });

    expect(failed.status).toBe("fail");
    expect(failed.targets[0]?.checks).toEqual([
      {
        id: "config",
        status: "pass",
        detail:
          'Profile "main" resolves to connection "primary" (adapter "openai-compatible").',
      },
      {
        id: "capability:streaming",
        status: "pass",
        capability: "streaming",
        detail: 'Capability "streaming" is supported.',
      },
      {
        id: "capability:tools",
        status: "fail",
        capability: "tools",
        detail: 'Capability "tools" is not supported.',
      },
      {
        id: "credential",
        status: "pass",
        detail: "Credential source: env (PRIMARY_KEY).",
        credential: { source: "env", envVar: "PRIMARY_KEY" },
      },
    ]);

    const passed = await checkProviderDiagnostics({
      config,
      credentials,
      target: "profile:backup",
      capabilities: ["streaming", "tools"],
    });
    expect(passed.status).toBe("pass");
    expect(
      passed.targets[0]?.checks
        .filter((check) => check.id.startsWith("capability:"))
        .map((check) => [check.id, check.status]),
    ).toEqual([
      ["capability:streaming", "pass"],
      ["capability:tools", "pass"],
    ]);

    const connection = await checkProviderDiagnostics({
      config,
      credentials,
      target: "connection:primary",
      capabilities: ["streaming", "tools"],
    });
    expect(connection.status).toBe("pass");
    expect(connection.targets[0]?.checks).toEqual([
      {
        id: "config",
        status: "pass",
        detail: 'Connection "primary" uses adapter "openai-compatible".',
      },
      {
        id: "capability:streaming",
        status: "skip",
        capability: "streaming",
        detail:
          "Capability requirements apply to model profiles; target a profile to evaluate them.",
      },
      {
        id: "capability:tools",
        status: "skip",
        capability: "tools",
        detail:
          "Capability requirements apply to model profiles; target a profile to evaluate them.",
      },
      {
        id: "credential",
        status: "pass",
        detail: "Credential source: env (PRIMARY_KEY).",
        credential: { source: "env", envVar: "PRIMARY_KEY" },
      },
    ]);
  });

  it("checks role require with the same candidate ordering as runtime", async () => {
    const config = configWithRoles({
      strict: { candidates: ["main"], require: ["tools"] },
      orchestrator: {
        candidates: ["main", "backup"],
        require: ["streaming", "tools"],
      },
      plain: { candidates: ["backup"] },
    });
    const credentials = createProviderCredentialService({
      env: { PRIMARY_KEY: "secret", SECONDARY_KEY: "secret" },
      keychainBackend: new FakeProviderKeychainBackend(),
    });

    const backup = await checkProviderDiagnostics({
      config,
      credentials,
      target: "backup",
    });
    expect(backup.status).toBe("pass");
    expect(backup.roles).toEqual([
      {
        name: "orchestrator",
        status: "pass",
        detail:
          'Role "orchestrator" resolves to profile "backup" satisfying require [streaming, tools].',
        selected: "backup",
      },
      {
        name: "plain",
        status: "pass",
        detail:
          'Role "plain" resolves to profile "backup" (no capability requirements).',
        selected: "backup",
      },
    ]);

    const main = await checkProviderDiagnostics({
      config,
      credentials,
      target: "main",
    });
    expect(main.status).toBe("fail");
    expect(main.roles).toEqual([
      {
        name: "orchestrator",
        status: "pass",
        detail:
          'Role "orchestrator" resolves to profile "backup" satisfying require [streaming, tools].',
        selected: "backup",
      },
      {
        name: "strict",
        status: "fail",
        detail:
          'Model role "strict" has no candidate satisfying require [tools]. Candidates: main: missing tools.',
      },
    ]);

    const connection = await checkProviderDiagnostics({
      config,
      credentials,
      target: "connection:secondary",
    });
    expect(connection.roles.map((role) => role.name)).toEqual([
      "orchestrator",
      "plain",
    ]);

    const all = await checkProviderDiagnostics({ config, credentials });
    expect(all.status).toBe("fail");
    expect(all.roles.map((role) => role.name)).toEqual([
      "orchestrator",
      "plain",
      "strict",
    ]);
    expect(
      all.targets.map((target) => `${target.kind}:${target.name}`),
    ).toEqual([
      "connection:primary",
      "connection:secondary",
      "profile:backup",
      "profile:main",
    ]);
  });

  it("reports missing, present, unavailable, and invalid credentials as failed checks", async () => {
    const config = configWithRoles();

    const missingBackend = new FakeProviderKeychainBackend();
    const missing = await checkProviderDiagnostics({
      config,
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: missingBackend,
      }),
      target: "connection:primary",
    });
    expect(missing.status).toBe("fail");
    expect(missing.targets[0]?.checks).toEqual([
      {
        id: "config",
        status: "pass",
        detail: 'Connection "primary" uses adapter "openai-compatible".',
      },
      {
        id: "credential",
        status: "fail",
        detail:
          'Credential source: none (environment variable "PRIMARY_KEY" is not set; no OS keychain entry).',
        credential: { source: "none", keychain: "missing" },
      },
    ]);
    expect(missingBackend.calls).toEqual([
      { operation: "get", account: "primary" },
    ]);

    const presentBackend = new FakeProviderKeychainBackend({
      credentials: { primary: "keychain-secret-value" },
    });
    const present = await checkProviderDiagnostics({
      config,
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: presentBackend,
      }),
      target: "connection:primary",
    });
    expect(present.status).toBe("pass");
    expect(present.targets[0]?.checks[1]).toEqual({
      id: "credential",
      status: "pass",
      detail: "Credential source: keychain (present).",
      credential: { source: "keychain", keychain: "present" },
    });
    expect(JSON.stringify(present)).not.toContain("keychain-secret-value");

    const unavailable = await checkProviderDiagnostics({
      config,
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: new FakeProviderKeychainBackend({
          failure: new ProviderKeychainError("unavailable", "locked"),
        }),
      }),
      target: "connection:primary",
    });
    expect(unavailable.status).toBe("fail");
    expect(unavailable.targets[0]?.checks[1]).toEqual({
      id: "credential",
      status: "fail",
      detail:
        'Credential source: none (environment variable "PRIMARY_KEY" is not set; OS keychain is unavailable).',
      credential: { source: "none", keychain: "unavailable" },
    });

    const invalidBackend = new FakeProviderKeychainBackend();
    const invalid = await checkProviderDiagnostics({
      config,
      credentials: createProviderCredentialService({
        env: { PRIMARY_KEY: "   " },
        keychainBackend: invalidBackend,
      }),
      target: "connection:primary",
    });
    expect(invalid.status).toBe("fail");
    expect(invalid.targets[0]?.checks[1]).toMatchObject({
      id: "credential",
      status: "fail",
    });
    expect(invalid.targets[0]?.checks[1]?.detail).toMatch(
      /Invalid credential.*environment variable "PRIMARY_KEY"/,
    );
    expect(invalid.targets[0]?.checks[1]?.credential).toBeUndefined();
    expect(invalidBackend.calls).toEqual([]);
  });

  it("checks each connection credential once when no target is supplied", async () => {
    const config = configWithRoles({ plain: { candidates: ["backup"] } });
    const backend = new FakeProviderKeychainBackend({
      credentials: { primary: "primary-secret", secondary: "secondary-secret" },
    });

    const report = await checkProviderDiagnostics({
      config,
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: backend,
      }),
    });

    expect(report.status).toBe("pass");
    expect(backend.calls).toEqual([
      { operation: "get", account: "primary" },
      { operation: "get", account: "secondary" },
    ]);
    const credentialChecks = report.targets.flatMap((target) =>
      target.checks
        .filter((check) => check.id === "credential")
        .map((check) => [target.name, check.status]),
    );
    expect(credentialChecks).toEqual([
      ["primary", "pass"],
      ["secondary", "pass"],
      ["backup", "pass"],
      ["main", "pass"],
    ]);
  });

  it("skips dependent profile checks when the profile config is invalid", async () => {
    const config = configWithRoles();
    const broken: ProviderConfig = {
      ...config,
      models: {
        ...config.models,
        orphan: { connection: "missing", model: "orphan-model" },
      },
    };

    const report = await checkProviderDiagnostics({
      config: broken,
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
      target: "profile:orphan",
    });

    expect(report.status).toBe("fail");
    expect(report.targets[0]).toMatchObject({
      kind: "profile",
      name: "orphan",
      status: "fail",
    });
    expect(report.targets[0]?.checks).toEqual([
      {
        id: "config",
        status: "fail",
        detail:
          'Model profile "orphan" references unknown provider connection "missing".',
      },
      {
        id: "capabilities",
        status: "skip",
        detail: "Skipped because the profile configuration failed to resolve.",
      },
      {
        id: "credential",
        status: "skip",
        detail: "Skipped because the profile configuration failed to resolve.",
      },
    ]);

    const withCapability = await checkProviderDiagnostics({
      config: broken,
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
      target: "profile:orphan",
      capabilities: ["streaming"],
    });
    expect(withCapability.targets[0]?.checks).toEqual([
      {
        id: "config",
        status: "fail",
        detail:
          'Model profile "orphan" references unknown provider connection "missing".',
      },
      {
        id: "capability:streaming",
        status: "skip",
        capability: "streaming",
        detail: "Skipped because the profile configuration failed to resolve.",
      },
      {
        id: "credential",
        status: "skip",
        detail: "Skipped because the profile configuration failed to resolve.",
      },
    ]);
  });

  it("fails connection config checks for unknown adapters", async () => {
    const config = configWithRoles();
    const primary = config.providers.primary;
    if (primary === undefined) {
      throw new Error("Expected primary connection");
    }
    const broken: ProviderConfig = {
      ...config,
      providers: {
        ...config.providers,
        primary: { ...primary, adapter: "missing-adapter" },
      },
    };

    const report = await checkProviderDiagnostics({
      config: broken,
      credentials: createProviderCredentialService({
        env: { PRIMARY_KEY: "secret" },
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
      target: "connection:primary",
    });

    expect(report.status).toBe("fail");
    expect(report.targets[0]?.checks[0]).toMatchObject({
      id: "config",
      status: "fail",
    });
    expect(report.targets[0]?.checks[0]?.detail).toMatch(
      /Unknown provider adapter "missing-adapter"/,
    );
  });

  it("redacts known secrets in failed check details", async () => {
    const config = configWithRoles();
    const credentials = {
      async status() {
        throw new ProviderError("credential lookup echoed plain-token", {
          category: "credential",
        });
      },
    };

    const report = await checkProviderDiagnostics({
      config,
      credentials,
      target: "connection:primary",
      knownSecrets: () => ["plain-token"],
    });

    expect(report.status).toBe("fail");
    expect(report.targets[0]?.checks[1]?.detail).toBe(
      "credential lookup echoed [REDACTED]",
    );
    expect(JSON.stringify(report)).not.toContain("plain-token");
  });

  it("passes with no targets and no roles when provider config is empty", async () => {
    const report = await checkProviderDiagnostics({
      config: { providers: {}, models: {}, roles: {} },
      credentials: createProviderCredentialService({
        env: {},
        keychainBackend: new FakeProviderKeychainBackend(),
      }),
    });
    expect(report).toEqual({ status: "pass", targets: [], roles: [] });
  });
});
