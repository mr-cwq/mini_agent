import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createProviderCredentialService,
  ProviderKeychainError,
} from "@mini-agent/providers";
import { FakeProviderKeychainBackend } from "@mini-agent/providers/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProviderCliContext,
  type ProviderCliOutputFormat,
} from "./provider-cli.js";
import {
  providerCheckCommand,
  providerListCommand,
  providerModelsCommand,
} from "./provider-diagnostics.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;

const CONFIG = {
  providers: {
    primary: {
      adapter: "openai-compatible",
      baseURL: "https://primary.example.com/v1/",
      apiKeyEnv: "PRIMARY_KEY",
      headers: { "X-Custom": "header-secret-value" },
    },
    secondary: {
      adapter: "openai-compatible",
      baseURL: "http://127.0.0.1:8080/v1",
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
  roles: {
    orchestrator: {
      candidates: ["main", "backup"],
      require: ["streaming", "tools"],
    },
    strict: { candidates: ["main"], require: ["tools"] },
  },
};

const LEGACY_CONFIG = {
  models: {
    main: {
      baseURL: "https://legacy.example.com/v1",
      model: "legacy-model",
    },
  },
  roles: { orchestrator: "main" },
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-diag-"));
  projectConfigPath = path.join(root, ".mini-agent", "config.json");
  globalConfigPath = path.join(root, "global-config.json");
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeProjectConfig(config: unknown): Promise<void> {
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
}

interface CaptureOptions {
  outputFormat?: ProviderCliOutputFormat;
  env?: Record<string, string | undefined>;
  backend?: FakeProviderKeychainBackend;
}

function capture(options: CaptureOptions = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? {};
  const backend = options.backend ?? new FakeProviderKeychainBackend();
  const fetchStub = vi.fn(async () => {
    throw new Error("Offline diagnostics must never call fetch.");
  });
  const context = createProviderCliContext({
    cwd: root,
    env,
    configPaths: { globalConfigPath, projectConfigPath },
    outputFormat: options.outputFormat ?? "text",
    credentials: createProviderCredentialService({
      env,
      keychainBackend: backend,
    }),
    fetch: fetchStub as unknown as typeof fetch,
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
  });
  return {
    context,
    backend,
    fetchStub,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("provider list command", () => {
  it("renders connections, profiles, roles, and effective capabilities in text without secrets", async () => {
    await writeProjectConfig(CONFIG);
    const backend = new FakeProviderKeychainBackend({
      credentials: { primary: "keychain-secret-for-list" },
    });
    const captured = capture({
      env: {
        PRIMARY_KEY: "env-secret-for-list",
        SECONDARY_KEY: "env-secret-two",
      },
      backend,
    });

    const code = await providerListCommand(captured.context);

    expect(code).toBe(0);
    expect(captured.backend.calls).toEqual([]);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    const stdout = captured.stdout();
    expect(stdout).toContain("connections:\n");
    expect(stdout).toContain(
      "  primary: adapter=openai-compatible baseURL=https://primary.example.com/v1 apiKeyEnv=PRIMARY_KEY\n",
    );
    expect(stdout).toContain(
      "  secondary: adapter=openai-compatible baseURL=http://127.0.0.1:8080/v1 apiKeyEnv=SECONDARY_KEY\n",
    );
    expect(stdout).toContain("profiles:\n");
    expect(stdout).toContain(
      "  main: connection=primary model=main-model capabilities=streaming,toolChoice,parallelToolCalls,structuredOutput,inputModalities.text,inputModalities.image,inputModalities.document,inputModalities.audio,citations,promptCaching.auto,promptCaching.explicitBreakpoints,embeddings,batch,modelListing,tokenCounting.estimated,usageDetails.cacheRead,usageDetails.cacheWrite,usageDetails.reasoningTokens\n",
    );
    expect(stdout).toContain(
      "  backup: connection=secondary model=backup-model capabilities=streaming,tools,toolChoice,parallelToolCalls,structuredOutput,inputModalities.text,inputModalities.image,inputModalities.document,inputModalities.audio,citations,promptCaching.auto,promptCaching.explicitBreakpoints,embeddings,batch,modelListing,tokenCounting.estimated,usageDetails.cacheRead,usageDetails.cacheWrite,usageDetails.reasoningTokens\n",
    );
    expect(stdout).toContain("roles:\n");
    expect(stdout).toContain(
      "  orchestrator: candidates=main,backup require=streaming,tools\n",
    );
    expect(stdout).toContain("  strict: candidates=main require=tools\n");
    for (const forbidden of [
      "env-secret-for-list",
      "keychain-secret-for-list",
      "header-secret-value",
      "X-Custom",
    ]) {
      expect(stdout).not.toContain(forbidden);
      expect(captured.stderr()).not.toContain(forbidden);
    }
  });

  it("writes schema-versioned JSON with warning routing to stderr", async () => {
    await writeProjectConfig(LEGACY_CONFIG);
    const captured = capture({
      outputFormat: "json",
      env: { MINI_AGENT_API_KEY: "legacy-secret-value" },
    });

    const code = await providerListCommand(captured.context);

    expect(code).toBe(0);
    expect(captured.backend.calls).toEqual([]);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connections: [
          {
            name: "main",
            adapter: "openai-compatible",
            baseURL: "https://legacy.example.com/v1",
            apiKeyEnv: "MINI_AGENT_API_KEY",
          },
        ],
        profiles: [
          {
            name: "main",
            connection: "main",
            model: "legacy-model",
          },
        ],
        roles: [
          {
            name: "orchestrator",
            candidates: ["main"],
            require: [],
          },
        ],
      },
    });
    expect(captured.stderr()).toContain("legacy_profile_normalized");
    expect(captured.stderr()).toContain("legacy_role_normalized");
    expect(captured.stdout()).not.toContain("legacy_profile_normalized");
    expect(captured.stdout()).not.toContain("legacy-secret-value");
    expect(captured.stderr()).not.toContain("legacy-secret-value");
  });
});

describe("provider models command", () => {
  it("lists configured profiles in text and JSON without network or keychain access", async () => {
    await writeProjectConfig(CONFIG);
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "offline models must not touch keychain",
      ),
    });

    const text = capture({ backend });
    expect(await providerModelsCommand(text.context)).toBe(0);
    expect(text.fetchStub).not.toHaveBeenCalled();
    expect(backend.calls).toEqual([]);
    expect(text.stdout()).toBe(
      [
        "profiles:",
        "  backup: connection=secondary model=backup-model",
        "  main: connection=primary model=main-model",
        "",
      ].join("\n"),
    );

    const json = capture({ outputFormat: "json", backend });
    expect(await providerModelsCommand(json.context, "primary")).toBe(0);
    expect(json.fetchStub).not.toHaveBeenCalled();
    expect(backend.calls).toEqual([]);
    expect(JSON.parse(json.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: "primary",
        profiles: [
          { name: "main", connection: "primary", model: "main-model" },
        ],
      },
    });

    const all = capture({ outputFormat: "json", backend });
    expect(await providerModelsCommand(all.context)).toBe(0);
    expect(JSON.parse(all.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: null,
        profiles: [
          { name: "backup", connection: "secondary" },
          { name: "main", connection: "primary" },
        ],
      },
    });
  });

  it("rejects malformed and unknown connection filters with exit code 2", async () => {
    await writeProjectConfig(CONFIG);
    const malformed = capture({ outputFormat: "json" });
    expect(await providerModelsCommand(malformed.context, "../escape")).toBe(2);
    expect(JSON.parse(malformed.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    const unknown = capture({ outputFormat: "json" });
    expect(await providerModelsCommand(unknown.context, "missing")).toBe(2);
    expect(JSON.parse(unknown.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "connection_not_found", exitCode: 2 },
    });

    const text = capture();
    expect(await providerModelsCommand(text.context, "missing")).toBe(2);
    expect(text.stdout()).toBe("");
    expect(text.stderr()).toContain("[connection_not_found]");
  });

  it("routes legacy config warnings to stderr while keeping stdout clean", async () => {
    await writeProjectConfig(LEGACY_CONFIG);
    const captured = capture({ outputFormat: "json" });

    expect(await providerModelsCommand(captured.context)).toBe(0);

    expect(captured.stderr()).toContain("legacy_profile_normalized");
    expect(captured.stderr()).toContain("legacy_role_normalized");
    expect(captured.stdout()).not.toContain("legacy_profile_normalized");
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        connection: null,
        profiles: [{ name: "main", connection: "main", model: "legacy-model" }],
      },
    });
  });
});

describe("provider check command", () => {
  it("checks a profile target with capabilities and env-only credential source", async () => {
    await writeProjectConfig(CONFIG);
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "env hit must not touch keychain",
      ),
    });
    const captured = capture({
      outputFormat: "json",
      env: { SECONDARY_KEY: "secondary-secret-value" },
      backend,
    });

    const code = await providerCheckCommand(captured.context, {
      target: "backup",
      capabilities: ["streaming", "tools"],
    });

    expect(code).toBe(0);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(backend.calls).toEqual([]);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "pass",
        targets: [
          {
            kind: "profile",
            name: "backup",
            status: "pass",
            checks: [
              {
                id: "config",
                status: "pass",
                detail:
                  'Profile "backup" resolves to connection "secondary" (adapter "openai-compatible").',
              },
              {
                id: "capability:streaming",
                status: "pass",
                capability: "streaming",
                detail: 'Capability "streaming" is supported.',
              },
              {
                id: "capability:tools",
                status: "pass",
                capability: "tools",
                detail: 'Capability "tools" is supported.',
              },
              {
                id: "credential",
                status: "pass",
                detail: "Credential source: env (SECONDARY_KEY).",
                credential: { source: "env", envVar: "SECONDARY_KEY" },
              },
            ],
          },
        ],
        roles: [
          {
            name: "orchestrator",
            status: "pass",
            detail:
              'Role "orchestrator" resolves to profile "backup" satisfying require [streaming, tools].',
            selected: "backup",
          },
        ],
      },
    });
    expect(captured.stdout()).not.toContain("secondary-secret-value");
    expect(captured.stderr()).not.toContain("secondary-secret-value");
  });

  it("renders text results with pass/fail/skip states and exits 2 on failed checks", async () => {
    await writeProjectConfig(CONFIG);
    const env = { PRIMARY_KEY: "secret", SECONDARY_KEY: "secret" };

    const skipped = capture({ env });
    expect(
      await providerCheckCommand(skipped.context, { target: "backup" }),
    ).toBe(0);
    expect(skipped.stdout()).toContain("provider check: pass\n");
    expect(skipped.stdout()).toContain("profile backup: pass\n");
    expect(skipped.stdout()).toContain(
      "  SKIP capabilities: No capability requirements were requested.\n",
    );
    expect(skipped.stdout()).toContain(
      "  PASS credential: Credential source: env (SECONDARY_KEY).\n",
    );
    expect(skipped.stdout()).toContain("role orchestrator: pass\n");
    expect(skipped.stdout()).toContain(
      '  PASS require: Role "orchestrator" resolves to profile "backup" satisfying require [streaming, tools].\n',
    );

    const failed = capture({ env });
    expect(
      await providerCheckCommand(failed.context, {
        target: "backup",
        capabilities: ["streaming", "tokenCounting.provider"],
      }),
    ).toBe(2);
    expect(failed.stdout()).toContain("provider check: fail\n");
    expect(failed.stdout()).toContain("profile backup: fail\n");
    expect(failed.stdout()).toContain(
      '  FAIL capability:tokenCounting.provider: Capability "tokenCounting.provider" is not supported.\n',
    );
    expect(failed.stderr()).toBe("");
  });

  it("checks every target and role when no target is supplied", async () => {
    await writeProjectConfig(CONFIG);
    const env = {
      PRIMARY_KEY: "primary-secret",
      SECONDARY_KEY: "secondary-secret",
    };
    const captured = capture({ outputFormat: "json", env });

    const code = await providerCheckCommand(captured.context);

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "fail",
        targets: [
          { kind: "connection", name: "primary", status: "pass" },
          { kind: "connection", name: "secondary", status: "pass" },
          { kind: "profile", name: "backup", status: "pass" },
          { kind: "profile", name: "main", status: "pass" },
        ],
        roles: [
          {
            name: "orchestrator",
            status: "pass",
            selected: "backup",
          },
          { name: "strict", status: "fail" },
        ],
      },
    });
    expect(captured.stderr()).toBe("");
  });

  it("reports missing and unavailable credentials as failed checks with exit 2", async () => {
    await writeProjectConfig(CONFIG);

    const missing = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(missing.context, {
        target: "connection:primary",
      }),
    ).toBe(2);
    expect(JSON.parse(missing.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: {
        status: "fail",
        targets: [
          {
            kind: "connection",
            name: "primary",
            status: "fail",
            checks: [
              { id: "config", status: "pass" },
              {
                id: "credential",
                status: "fail",
                detail:
                  'Credential source: none (environment variable "PRIMARY_KEY" is not set; no OS keychain entry).',
                credential: { source: "none", keychain: "missing" },
              },
            ],
          },
        ],
      },
    });

    const unavailable = capture({
      outputFormat: "json",
      backend: new FakeProviderKeychainBackend({
        failure: new ProviderKeychainError("unavailable", "locked"),
      }),
    });
    expect(
      await providerCheckCommand(unavailable.context, {
        target: "connection:primary",
      }),
    ).toBe(2);
    expect(JSON.parse(unavailable.stdout())).toMatchObject({
      ok: true,
      data: {
        status: "fail",
        targets: [
          {
            checks: [
              { id: "config", status: "pass" },
              {
                id: "credential",
                status: "fail",
                credential: { source: "none", keychain: "unavailable" },
              },
            ],
          },
        ],
      },
    });
  });

  it("resolves bare targets profile-first and qualified targets explicitly", async () => {
    await writeProjectConfig({
      providers: {
        main: {
          adapter: "openai-compatible",
          baseURL: "https://main.example.com/v1",
          apiKeyEnv: "MAIN_KEY",
        },
      },
      models: { main: { connection: "main", model: "main-model" } },
      roles: {},
    });
    const env = { MAIN_KEY: "main-secret" };

    const bare = capture({ outputFormat: "json", env });
    expect(await providerCheckCommand(bare.context, { target: "main" })).toBe(
      0,
    );
    expect(JSON.parse(bare.stdout())).toMatchObject({
      ok: true,
      data: {
        status: "pass",
        targets: [{ kind: "profile", name: "main", status: "pass" }],
      },
    });

    const qualified = capture({ outputFormat: "json", env });
    expect(
      await providerCheckCommand(qualified.context, {
        target: "connection:main",
      }),
    ).toBe(0);
    expect(JSON.parse(qualified.stdout())).toMatchObject({
      ok: true,
      data: {
        status: "pass",
        targets: [{ kind: "connection", name: "main", status: "pass" }],
      },
    });
  });

  it("rejects malformed targets, unknown targets, and invalid capabilities with exit 2", async () => {
    await writeProjectConfig(CONFIG);

    const malformed = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(malformed.context, { target: "cluster:main" }),
    ).toBe(2);
    expect(JSON.parse(malformed.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    const unknown = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(unknown.context, {
        target: "profile:missing",
      }),
    ).toBe(2);
    expect(JSON.parse(unknown.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "target_not_found", exitCode: 2 },
    });

    const unknownBare = capture();
    expect(
      await providerCheckCommand(unknownBare.context, { target: "missing" }),
    ).toBe(2);
    expect(unknownBare.stderr()).toContain("[target_not_found]");

    const invalidCapability = capture({ outputFormat: "json" });
    expect(
      await providerCheckCommand(invalidCapability.context, {
        target: "backup",
        capabilities: ["not-a-capability"],
      }),
    ).toBe(2);
    expect(JSON.parse(invalidCapability.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });
  });

  it("de-duplicates repeated capability leaf paths", async () => {
    await writeProjectConfig(CONFIG);
    const captured = capture({
      outputFormat: "json",
      env: { SECONDARY_KEY: "secret" },
    });

    const code = await providerCheckCommand(captured.context, {
      target: "backup",
      capabilities: ["tools", "tools"],
    });

    expect(code).toBe(0);
    const checks = JSON.parse(captured.stdout()).data.targets[0].checks as {
      id: string;
      status: string;
    }[];
    expect(checks.filter((check) => check.id === "capability:tools")).toEqual([
      {
        id: "capability:tools",
        status: "pass",
        capability: "tools",
        detail: 'Capability "tools" is supported.',
      },
    ]);
  });

  it("reports invalid config through the shared error envelope with exit code 2", async () => {
    await writeProjectConfig({
      providers: {
        broken: {
          adapter: "openai-compatible",
          baseURL: "ftp://example.com/v1",
        },
      },
      models: {},
      roles: {},
    });
    const captured = capture({ outputFormat: "json" });

    const code = await providerCheckCommand(captured.context);

    expect(code).toBe(2);
    expect(captured.fetchStub).not.toHaveBeenCalled();
    expect(captured.backend.calls).toEqual([]);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "config_invalid", exitCode: 2 },
    });
  });

  it("routes legacy config warnings to stderr during check", async () => {
    await writeProjectConfig(LEGACY_CONFIG);
    const captured = capture({
      outputFormat: "json",
      env: { MINI_AGENT_API_KEY: "legacy-check-secret" },
    });

    expect(
      await providerCheckCommand(captured.context, { target: "main" }),
    ).toBe(0);

    expect(captured.stderr()).toContain("legacy_profile_normalized");
    expect(captured.stderr()).toContain("legacy_role_normalized");
    expect(captured.stdout()).not.toContain("legacy_profile_normalized");
    expect(captured.stdout()).not.toContain("legacy-check-secret");
    expect(captured.stderr()).not.toContain("legacy-check-secret");
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { status: "pass" },
    });
  });
});
