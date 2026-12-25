import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type CapabilityDescriptor,
  createProviderIdentity,
  ProviderError,
  type ProviderIdentity,
  resolveCapabilities,
  SessionMismatchError,
  type SessionStore,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createRuntimeScriptedHarness,
  RUNTIME_TEST_ADAPTER_ID,
  RUNTIME_TEST_CREDENTIAL_ENV,
  type RuntimeScriptedHarness,
  runtimeTestCapabilities,
  scriptedError,
  scriptedText,
} from "./gateway-test-support.js";
import { createInteractiveSession } from "./interactive-session.js";
import {
  createRunSession,
  loadRuntime,
  type Runtime,
  resolveRuntimeBaselineIdentity,
} from "./runtime.js";
import { parseSlashCommand, type SlashCommand } from "./slash.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(
    path.join(tmpdir(), "mini-agent-gateway-identity-"),
  );
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function providerEntry(
  adapter: string = RUNTIME_TEST_ADAPTER_ID,
): Record<string, unknown> {
  return {
    adapter,
    baseURL: "https://example.com/v1",
    apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
  };
}

async function writeConfig(value: Record<string, unknown>): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    JSON.stringify(value),
    "utf8",
  );
}

function standardConfig(
  overrides: {
    providers?: Record<string, unknown>;
    models?: Record<string, unknown>;
    roles?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    providers: {
      primary: providerEntry(),
      backup: providerEntry(),
      ...overrides.providers,
    },
    models: {
      primary: { connection: "primary", model: "primary-model" },
      backup: { connection: "backup", model: "backup-model" },
      ...overrides.models,
    },
    roles: {
      orchestrator: { candidates: ["primary", "backup"] },
      ...overrides.roles,
    },
    permissions: "ask",
  };
}

function identity(
  connection: string,
  model: string,
  capabilities: CapabilityDescriptor = runtimeTestCapabilities(),
  adapter: string = RUNTIME_TEST_ADAPTER_ID,
): ProviderIdentity {
  return createProviderIdentity({
    connection,
    adapter,
    model,
    capabilities,
  });
}

function primaryIdentity(): ProviderIdentity {
  return identity("primary", "primary-model");
}

function serverFailure(message: string): ProviderError {
  return new ProviderError(message, {
    category: "server",
    retryable: false,
    status: 500,
  });
}

function rateLimitFailure(message: string): ProviderError {
  return new ProviderError(message, {
    category: "rate_limit",
    retryable: true,
    status: 429,
  });
}

function requireStore(runtime: Runtime): SessionStore {
  const store = runtime.sessionStore;
  if (store === undefined) {
    throw new Error("expected a persisted session");
  }
  return store;
}

async function readRecords(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readFile(filePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function loadTestRuntime(
  harness: RuntimeScriptedHarness,
  options: {
    persistSession?: boolean;
    resume?: string;
    force?: boolean;
    modelProfile?: string;
  } = {},
): Promise<Runtime> {
  return loadRuntime({
    cwd: workspace,
    persistSession: options.persistSession ?? true,
    registry: harness.registry,
    credentialService: harness.credentialService,
    ...(options.resume !== undefined ? { resume: options.resume } : {}),
    ...(options.force ? { force: true } : {}),
    ...(options.modelProfile !== undefined
      ? { modelProfile: options.modelProfile }
      : {}),
  });
}

async function recordBaselineSession(harness: RuntimeScriptedHarness): Promise<{
  sessionId: string;
  runtime: Runtime;
  records: Array<Record<string, unknown>>;
}> {
  await writeConfig(standardConfig());
  const runtime = await loadTestRuntime(harness);
  const store = requireStore(runtime);
  const result = await createRunSession(runtime).run("hello", {
    signal: new AbortController().signal,
  });
  expect(result.reason).toBe("completed");
  return {
    sessionId: store.id,
    runtime,
    records: await readRecords(store.path),
  };
}

async function captureMismatch(
  action: () => Promise<unknown>,
): Promise<string> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(
    caught,
    caught instanceof Error ? caught.message : String(caught),
  ).toBeInstanceOf(SessionMismatchError);
  return (caught as SessionMismatchError).message;
}

function command(input: string): SlashCommand {
  const parsed = parseSlashCommand(input);
  if (!parsed) {
    throw new Error(`Not a slash command: ${input}`);
  }
  return parsed;
}

describe("gateway runtime provider identity", () => {
  it("records baseline identity at session and run start despite fallback and pinning", async () => {
    await writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8");
    const backupProvider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_read",
            name: "read_file",
            arguments: { path: "note.txt" },
          },
        ],
      },
      { text: "done" },
    ]);
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": (request) => backupProvider.stream(request),
      },
    });
    await writeConfig(standardConfig());
    const runtime = await loadTestRuntime(harness);
    const store = requireStore(runtime);

    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
    });

    expect(result.reason).toBe("completed");
    // The first call falls back to backup and pins it; the second call reuses
    // the pinned backup inside the same top-level Run.
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
      "backup-model",
    ]);
    const records = await readRecords(store.path);
    const expected = primaryIdentity();
    expect(records.at(0)).toMatchObject({
      type: "session_start",
      profile: "primary",
      model: "primary-model",
      provider: expected,
    });
    const runStart = records.find((record) => record.type === "run_start");
    expect(runStart).toMatchObject({
      profile: "primary",
      model: "primary-model",
      provider: expected,
    });
    expect(runStart?.provider).not.toEqual(identity("backup", "backup-model"));
  });

  it("resolves baseline identity without request-derived capability filters", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "backup-model": scriptedText("backup answer"),
      },
    });
    const narrowCapabilities = resolveCapabilities({
      adapterDefaults: runtimeTestCapabilities(),
      profileOverrides: { tools: false },
    });
    await writeConfig({
      providers: {
        primary: providerEntry(),
        backup: providerEntry(),
      },
      models: {
        narrow: {
          connection: "primary",
          model: "narrow-model",
          capabilityOverrides: { tools: false },
        },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["narrow", "backup"] } },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness);
    const store = requireStore(runtime);
    const expected = identity("primary", "narrow-model", narrowCapabilities);

    expect(resolveRuntimeBaselineIdentity(runtime)).toMatchObject({
      profileName: "narrow",
      model: "narrow-model",
      connectionName: "primary",
      identity: expected,
    });

    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
    });

    expect(result.reason).toBe("completed");
    // The request needs tools, so the gateway filters narrow before calling
    // the backup candidate. The recorded identity stays the configuration
    // baseline.
    expect(harness.calls.map((call) => call.model)).toEqual(["backup-model"]);
    const records = await readRecords(store.path);
    expect(records.at(0)).toMatchObject({
      type: "session_start",
      profile: "narrow",
      model: "narrow-model",
      provider: expected,
    });
    expect(records.find((record) => record.type === "run_start")).toMatchObject(
      {
        profile: "narrow",
        model: "narrow-model",
        provider: expected,
      },
    );
  });

  it("records the explicit --model profile as the baseline identity", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedText("primary answer"),
        "backup-model": scriptedText("backup answer"),
        "chosen-model": scriptedText("chosen answer"),
      },
    });
    const config = standardConfig({
      providers: {
        chosen: providerEntry(),
      },
      models: {
        chosen: { connection: "chosen", model: "chosen-model" },
      },
    });
    await writeConfig(config);
    const runtime = await loadTestRuntime(harness, {
      modelProfile: "chosen",
    });
    const store = requireStore(runtime);
    const result = await createRunSession(runtime).run("hello", {
      signal: new AbortController().signal,
    });

    expect(result.reason).toBe("completed");
    const expected = identity("chosen", "chosen-model");
    const records = await readRecords(store.path);
    expect(records.at(0)).toMatchObject({
      type: "session_start",
      profile: "chosen",
      model: "chosen-model",
      provider: expected,
    });
    expect(records.find((record) => record.type === "run_start")).toMatchObject(
      {
        profile: "chosen",
        model: "chosen-model",
        provider: expected,
      },
    );

    const resumed = await loadTestRuntime(harness, {
      resume: store.id,
      modelProfile: "chosen",
    });
    expect(resumed.sessionStore?.id).toBe(store.id);

    const message = await captureMismatch(() =>
      loadTestRuntime(harness, { resume: store.id }),
    );
    expect(message).toContain("profile chosen does not match primary");
  });

  it("starts a fresh gateway Run per prompt with reset pins and baseline identity", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(serverFailure("primary down")),
        "backup-model": scriptedText("backup answer"),
      },
    });
    await writeConfig(standardConfig());
    const runtime = await loadTestRuntime(harness);
    const store = requireStore(runtime);
    const session = createInteractiveSession({ runtime });
    const signal = new AbortController().signal;

    await session.run("one", { signal });
    await session.run("two", { signal });

    // A pinned backup would be retried first on prompt two; each top-level
    // Run starts from the configured order again.
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
      "primary-model",
      "backup-model",
    ]);
    const records = await readRecords(store.path);
    const runStarts = records.filter((record) => record.type === "run_start");
    expect(runStarts).toHaveLength(2);
    for (const runStart of runStarts) {
      expect(runStart).toMatchObject({
        profile: "primary",
        model: "primary-model",
        provider: primaryIdentity(),
      });
    }
  });

  it("keeps baseline identity and resume validation stable across open-breaker health transients", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedError(rateLimitFailure("primary overloaded")),
        "backup-model": scriptedText("backup answer"),
      },
    });
    await writeConfig({
      providers: {
        primary: {
          ...providerEntry(),
          retry: { maxAttempts: 1 },
          circuitBreaker: { failureThreshold: 1 },
        },
        backup: providerEntry(),
      },
      models: {
        primary: { connection: "primary", model: "primary-model" },
        backup: { connection: "backup", model: "backup-model" },
      },
      roles: { orchestrator: { candidates: ["primary", "backup"] } },
      permissions: "ask",
    });
    const runtime = await loadTestRuntime(harness);
    const store = requireStore(runtime);
    const runSession = createRunSession(runtime);
    const signal = new AbortController().signal;

    await runSession.run("one", { signal });
    expect(runtime.executionRuntime?.circuitState("primary")).toBe("open");
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
    ]);

    // With the primary breaker open, the gateway filters primary for health
    // and calls backup directly; the recorded baseline does not change.
    await runSession.run("two", { signal });
    expect(harness.calls.map((call) => call.model)).toEqual([
      "primary-model",
      "backup-model",
      "backup-model",
    ]);
    const records = await readRecords(store.path);
    const runStarts = records.filter((record) => record.type === "run_start");
    expect(runStarts).toHaveLength(2);
    for (const runStart of runStarts) {
      expect(runStart).toMatchObject({
        profile: "primary",
        model: "primary-model",
        provider: primaryIdentity(),
      });
    }

    // Interactive resume recomputes the configuration baseline and ignores
    // transient health state.
    const interactive = createInteractiveSession({ runtime });
    const resumed = await interactive.executeCommand(
      command(`/resume ${store.id}`),
    );
    expect(resumed.messages[0]).toContain("resumed session");
    expect(resumed.messages.join("\n")).not.toMatch(/mismatch/i);
  });

  it("rejects resume when candidate order changes baseline and --force warns and continues", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedText("primary answer"),
        "backup-model": scriptedText("backup answer"),
      },
    });
    const { sessionId } = await recordBaselineSession(harness);
    await writeConfig(
      standardConfig({
        roles: { orchestrator: { candidates: ["backup", "primary"] } },
      }),
    );

    const message = await captureMismatch(() =>
      loadTestRuntime(harness, { resume: sessionId }),
    );
    expect(message).toContain("profile primary does not match backup");
    expect(message).toContain(
      "provider connection primary does not match backup",
    );
    expect(message).toContain(
      "provider model primary-model does not match backup-model",
    );
    expect(message).toContain("provider capability fingerprint");

    const forced = await loadTestRuntime(harness, {
      resume: sessionId,
      force: true,
    });
    expect(forced.sessionStore?.id).toBe(sessionId);
    const warnings = forced.warnings.join("\n");
    expect(warnings).toMatch(/despite mismatch/i);
    expect(warnings).toContain("profile primary does not match backup");
    expect(warnings).toContain(
      "provider connection primary does not match backup",
    );
    expect(warnings).toContain(
      "provider model primary-model does not match backup-model",
    );
    expect(warnings).toContain("provider capability fingerprint");

    const forcedRun = await createRunSession(forced).run("after force", {
      signal: new AbortController().signal,
    });
    expect(forcedRun.reason).toBe("completed");
    expect(harness.calls.at(-1)?.model).toBe("backup-model");
  });

  it.each([
    {
      name: "profile definition",
      config: standardConfig({
        models: {
          primary: { connection: "primary", model: "changed-model" },
        },
      }),
      mismatches: [
        "provider model primary-model does not match changed-model",
        "provider capability fingerprint",
      ],
      absent: ["profile primary", "provider connection", "provider adapter"],
    },
    {
      name: "capability overrides",
      config: standardConfig({
        models: {
          primary: {
            connection: "primary",
            model: "primary-model",
            capabilityOverrides: { tools: false },
          },
        },
      }),
      mismatches: ["provider capability fingerprint"],
      absent: [
        "profile primary",
        "provider connection",
        "provider adapter",
        "provider model",
      ],
    },
  ])(
    "rejects resume when $name changes baseline identity",
    async ({ config, mismatches, absent }) => {
      const harness = createRuntimeScriptedHarness({
        behaviors: { "primary-model": scriptedText("primary answer") },
      });
      const { sessionId } = await recordBaselineSession(harness);
      await writeConfig(config);

      const message = await captureMismatch(() =>
        loadTestRuntime(harness, { resume: sessionId }),
      );
      for (const fragment of mismatches) {
        expect(message).toContain(fragment);
      }
      for (const fragment of absent) {
        expect(message).not.toContain(fragment);
      }
    },
  );

  it("rejects resume when the adapter identity changes", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: { "primary-model": scriptedText("primary answer") },
    });
    const { sessionId } = await recordBaselineSession(harness);
    const changedAdapter = "runtime.gateway.test.alt";
    const changedHarness = createRuntimeScriptedHarness({
      adapterId: changedAdapter,
      behaviors: { "primary-model": scriptedText("primary answer") },
    });
    await writeConfig(
      standardConfig({
        providers: {
          primary: providerEntry(changedAdapter),
          backup: providerEntry(changedAdapter),
        },
      }),
    );

    const message = await captureMismatch(() =>
      loadTestRuntime(changedHarness, { resume: sessionId }),
    );
    expect(message).toContain(
      `provider adapter ${RUNTIME_TEST_ADAPTER_ID} does not match ${changedAdapter}`,
    );
    expect(message).toContain("provider capability fingerprint");
  });

  it("rejects resume when adapter capabilities change", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: { "primary-model": scriptedText("primary answer") },
    });
    const { sessionId } = await recordBaselineSession(harness);
    const changedCapabilities = runtimeTestCapabilities();
    changedCapabilities.structuredOutput = false;
    const changedHarness = createRuntimeScriptedHarness({
      capabilities: changedCapabilities,
      behaviors: { "primary-model": scriptedText("primary answer") },
    });

    const message = await captureMismatch(() =>
      loadTestRuntime(changedHarness, { resume: sessionId }),
    );
    expect(message).toContain("provider capability fingerprint");
    expect(message).not.toContain("provider adapter");
    expect(message).not.toContain("provider model");
    expect(message).not.toContain("profile primary");
  });

  it("recomputes interactive resume baseline from current configuration", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: { "primary-model": scriptedText("primary answer") },
    });
    const { sessionId, runtime } = await recordBaselineSession(harness);
    const orchestrator = runtime.config.roles.orchestrator;
    if (orchestrator === undefined) {
      throw new Error("expected configured orchestrator role");
    }
    // The runtime view fields still name primary, but the current
    // configuration now selects backup first.
    orchestrator.candidates = ["backup", "primary"];

    const session = createInteractiveSession({ runtime });
    const resumed = await session.executeCommand(
      command(`/resume ${sessionId}`),
    );
    const message = resumed.messages.join("\n");
    expect(message).toMatch(/mismatch/i);
    expect(message).toContain("profile primary does not match backup");
    expect(resumed.rebuildTranscript).toBeUndefined();
  });

  it("keeps legacy model/profile validation for sessions without provider identity", async () => {
    await writeConfig(standardConfig());
    const sessionsDir = path.join(workspace, ".mini-agent", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const writeLegacySession = async (
      id: string,
      model: string,
      profile: string,
    ): Promise<void> => {
      const lines = [
        JSON.stringify({
          type: "session_start",
          id,
          createdAt: "2026-12-15T00:00:00.000Z",
          model,
          profile,
          permissionMode: "ask",
          workspaceRoot: workspace,
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "user",
            parts: [{ type: "text", text: "legacy prompt" }],
          },
        }),
      ];
      await writeFile(
        path.join(sessionsDir, `${id}.jsonl`),
        `${lines.join("\n")}\n`,
        "utf8",
      );
    };

    await writeLegacySession("legacy-match", "primary-model", "primary");
    const harness = createRuntimeScriptedHarness();
    const matched = await loadTestRuntime(harness, {
      resume: "legacy-match",
    });
    expect(matched.sessionStore?.id).toBe("legacy-match");
    expect(matched.warnings.join("\n")).not.toMatch(/mismatch/i);

    await writeLegacySession("legacy-model-mismatch", "old-model", "primary");
    await expect(
      loadTestRuntime(harness, { resume: "legacy-model-mismatch" }),
    ).rejects.toThrow(/model old-model does not match primary-model/);

    // Provider capability changes are not part of legacy validation.
    const changedCapabilities = runtimeTestCapabilities();
    changedCapabilities.tools = false;
    const changedHarness = createRuntimeScriptedHarness({
      capabilities: changedCapabilities,
    });
    const legacyWithChangedCapabilities = await loadTestRuntime(
      changedHarness,
      { resume: "legacy-match" },
    );
    expect(legacyWithChangedCapabilities.sessionStore?.id).toBe("legacy-match");
    expect(legacyWithChangedCapabilities.warnings.join("\n")).not.toMatch(
      /mismatch/i,
    );
  });
});
