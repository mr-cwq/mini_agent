import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProviderError } from "@mini-agent/core";
import {
  createProviderCredentialService,
  ProviderKeychainError,
  ResilientProvider,
} from "@mini-agent/providers";
import { FakeProviderKeychainBackend } from "@mini-agent/providers/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRuntime } from "./runtime.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-runtime-cred-"));
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    `${JSON.stringify(
      {
        providers: {
          primary: {
            adapter: "openai-compatible",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "RUNTIME_KEY",
          },
        },
        models: { main: { connection: "primary", model: "main-model" } },
        permissions: "ask",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function withoutRuntimeKey<T>(action: () => Promise<T>): Promise<T> {
  const previous = process.env.RUNTIME_KEY;
  delete process.env.RUNTIME_KEY;
  try {
    return await action();
  } finally {
    if (previous === undefined) {
      delete process.env.RUNTIME_KEY;
    } else {
      process.env.RUNTIME_KEY = previous;
    }
  }
}

describe("loadRuntime credential service integration", () => {
  it("uses the injected credential service and shares execution state/adapters", async () => {
    await withoutRuntimeKey(async () => {
      const backend = new FakeProviderKeychainBackend({
        credentials: { primary: "keychain-secret" },
      });
      const service = createProviderCredentialService({
        env: process.env,
        keychainBackend: backend,
      });

      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
        credentialService: service,
      });

      expect(runtime.credentialService).toBe(service);
      expect(runtime.providerFactory?.credentialResolver).toBe(service);
      expect(runtime.providerFactory?.executionRuntime).toBe(
        runtime.executionRuntime,
      );
      const provider = runtime.provider as ResilientProvider;
      expect(provider).toBeInstanceOf(ResilientProvider);
      expect(provider.connection).toBe("primary");
      expect(provider.runtime).toBe(runtime.executionRuntime);
      const subagent = runtime.subagentProvider as ResilientProvider;
      expect(subagent.runtime).toBe(runtime.executionRuntime);
      expect(backend.calls).toEqual([{ operation: "get", account: "primary" }]);
      expect(runtime.connectionName).toBe("primary");
    });
  });

  it("prefers a non-empty environment value over the keychain", async () => {
    const previous = process.env.RUNTIME_KEY;
    process.env.RUNTIME_KEY = "env-secret";
    try {
      const backend = new FakeProviderKeychainBackend({
        failure: new ProviderKeychainError("unavailable", "must not call"),
      });
      const service = createProviderCredentialService({
        env: process.env,
        keychainBackend: backend,
      });
      const runtime = await loadRuntime({
        cwd: workspace,
        persistSession: false,
        credentialService: service,
      });
      expect(runtime.provider).toBeInstanceOf(ResilientProvider);
      expect(backend.calls).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env.RUNTIME_KEY;
      } else {
        process.env.RUNTIME_KEY = previous;
      }
    }
  });

  it("fails clearly without leaking credential values when sources are missing", async () => {
    await withoutRuntimeKey(async () => {
      const service = createProviderCredentialService({
        env: process.env,
        keychainBackend: new FakeProviderKeychainBackend(),
      });
      const error = await loadRuntime({
        cwd: workspace,
        persistSession: false,
        credentialService: service,
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).category).toBe("credential");
      expect((error as Error).message).toContain("RUNTIME_KEY");
      expect((error as Error).message).toMatch(/No credential found/i);
    });
  });
});
