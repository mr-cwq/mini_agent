import { ProviderError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { normalizeProviderConfig } from "../config/normalize.js";
import {
  FakeProviderKeychainBackend,
  MockProviderCredentialProcessRunner,
} from "../testing/index.js";
import { createProviderCredentialService } from "./service.js";
import { ProviderKeychainError } from "./types.js";

function connection(apiKeyEnv = "MAIN_KEY") {
  const config = normalizeProviderConfig({
    providers: {
      main: {
        adapter: "openai-compatible",
        baseURL: "https://example.com/v1",
        apiKeyEnv,
      },
    },
  }).config;
  return config.providers.main as NonNullable<typeof config.providers.main>;
}

async function captureCredentialError(
  action: () => Promise<unknown>,
): Promise<ProviderError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).category).toBe("credential");
    return error as ProviderError;
  }
  throw new Error("Expected a ProviderError");
}

describe("provider credential service resolution", () => {
  it("prefers a non-empty environment value and reports source only in status", async () => {
    const backend = new FakeProviderKeychainBackend({
      credentials: { main: "keychain-secret" },
    });
    const env = { MAIN_KEY: "env-secret" };
    const service = createProviderCredentialService({
      env,
      keychainBackend: backend,
    });

    await expect(
      service.resolveWithSource("main", connection()),
    ).resolves.toEqual({
      value: "env-secret",
      source: { kind: "env", envVar: "MAIN_KEY" },
    });
    await expect(service.resolve("main", connection())).resolves.toBe(
      "env-secret",
    );
    await expect(service.status("main", connection())).resolves.toEqual({
      source: "env",
      envVar: "MAIN_KEY",
    });
    expect(backend.calls).toEqual([]);
  });

  it("falls back to the keychain when the environment variable is empty or unset", async () => {
    const backend = new FakeProviderKeychainBackend({
      credentials: { main: "keychain-secret" },
    });
    for (const env of [{ MAIN_KEY: "" }, {}]) {
      const service = createProviderCredentialService({
        env,
        keychainBackend: backend,
      });

      await expect(
        service.resolveWithSource("main", connection()),
      ).resolves.toEqual({
        value: "keychain-secret",
        source: { kind: "keychain" },
      });
      await expect(service.status("main", connection())).resolves.toEqual({
        source: "keychain",
        keychain: "present",
      });
    }
    expect(backend.calls.map((call) => call.operation)).toEqual([
      "get",
      "get",
      "get",
      "get",
    ]);
  });

  it("does not cache resolutions and rechecks sources on every call", async () => {
    const backend = new FakeProviderKeychainBackend();
    const env: Record<string, string | undefined> = { MAIN_KEY: "first-env" };
    const service = createProviderCredentialService({
      env,
      keychainBackend: backend,
    });

    await expect(service.resolve("main", connection())).resolves.toBe(
      "first-env",
    );
    env.MAIN_KEY = "second-env";
    await expect(service.resolve("main", connection())).resolves.toBe(
      "second-env",
    );

    env.MAIN_KEY = "";
    backend.entries.set("main", "first-keychain");
    await expect(service.resolve("main", connection())).resolves.toBe(
      "first-keychain",
    );
    backend.entries.set("main", "second-keychain");
    await expect(service.resolve("main", connection())).resolves.toBe(
      "second-keychain",
    );
    expect(
      backend.calls.filter((call) => call.operation === "get"),
    ).toHaveLength(2);
  });

  it("fails closed with sanitized credential errors when neither source has a value", async () => {
    const backend = new FakeProviderKeychainBackend();
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });

    const error = await captureCredentialError(() =>
      service.resolve("main", connection()),
    );
    expect(error.retryable).toBe(false);
    expect(error.connection).toBe("main");
    expect(error.message).toContain("MAIN_KEY");
    expect(error.message).toContain("OS keychain");
    expect(error.message).toMatch(/No credential found/i);
    expect(backend.calls).toEqual([{ operation: "get", account: "main" }]);
  });

  it("maps keychain unavailable and failed errors to sanitized credential errors", async () => {
    for (const [code, pattern] of [
      ["unavailable", /unavailable/i],
      ["failed", /failed/i],
    ] as const) {
      const backend = new FakeProviderKeychainBackend({
        failure: new ProviderKeychainError(
          code,
          `Backend ${code} for opaque-secret-value.`,
        ),
      });
      const service = createProviderCredentialService({
        env: {},
        keychainBackend: backend,
      });

      const error = await captureCredentialError(() =>
        service.resolve("main", connection()),
      );
      expect(error.message).toMatch(pattern);
      expect(error.message).toContain("MAIN_KEY");
      expect(error.message).not.toContain("opaque-secret-value");
    }
  });

  it("rejects invalid environment and keychain values without echoing them", async () => {
    const invalidValues = [
      "   ",
      "bad\r\nvalue",
      "bad\u0000value",
      "x".repeat(16 * 1024 + 1),
    ];
    for (const invalid of invalidValues) {
      const backend = new FakeProviderKeychainBackend({
        credentials: { main: "unused" },
      });
      const envService = createProviderCredentialService({
        env: { MAIN_KEY: invalid },
        keychainBackend: backend,
      });
      const envError = await captureCredentialError(() =>
        envService.resolve("main", connection()),
      );
      expect(envError.message).toContain("MAIN_KEY");
      expect(envError.message).not.toContain(invalid);
      expect(backend.calls).toEqual([]);

      const keychainBackend = new FakeProviderKeychainBackend({
        credentials: { main: invalid },
      });
      const keychainService = createProviderCredentialService({
        env: { MAIN_KEY: "" },
        keychainBackend,
      });
      const keychainError = await captureCredentialError(() =>
        keychainService.resolve("main", connection()),
      );
      expect(keychainError.message).toContain("OS keychain");
      expect(keychainError.message).not.toContain(invalid);
      expect(keychainBackend.calls).toEqual([
        { operation: "get", account: "main" },
      ]);
    }
  });

  it("treats whitespace-only env as invalid instead of falling back to the keychain", async () => {
    const backend = new FakeProviderKeychainBackend({
      credentials: { main: "keychain-secret" },
    });
    const service = createProviderCredentialService({
      env: { MAIN_KEY: "   " },
      keychainBackend: backend,
    });

    const error = await captureCredentialError(() =>
      service.resolve("main", connection()),
    );
    expect(error.message).toContain("MAIN_KEY");
    expect(backend.calls).toEqual([]);
  });
});

describe("provider credential status", () => {
  it("reports env without touching the keychain even when the backend would fail", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError("unavailable", "backend unavailable"),
    });
    const service = createProviderCredentialService({
      env: { MAIN_KEY: "env-secret" },
      keychainBackend: backend,
    });

    await expect(service.status("main", connection())).resolves.toEqual({
      source: "env",
      envVar: "MAIN_KEY",
    });
    expect(backend.calls).toEqual([]);
  });

  it("reports keychain missing and unavailable without exposing values", async () => {
    const missingBackend = new FakeProviderKeychainBackend();
    const missingService = createProviderCredentialService({
      env: {},
      keychainBackend: missingBackend,
    });
    await expect(missingService.status("main", connection())).resolves.toEqual({
      source: "none",
      keychain: "missing",
    });

    const unavailableBackend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "OS keychain is unavailable.",
      ),
    });
    const unavailableService = createProviderCredentialService({
      env: {},
      keychainBackend: unavailableBackend,
    });
    await expect(
      unavailableService.status("main", connection()),
    ).resolves.toEqual({
      source: "none",
      keychain: "unavailable",
    });
    expect(JSON.stringify(unavailableService)).not.toContain("secret");
  });

  it("fails with a sanitized credential error when keychain status fails", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "failed",
        "Keychain status failed for opaque-value.",
      ),
    });
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });

    const error = await captureCredentialError(() =>
      service.status("main", connection()),
    );
    expect(error.message).toMatch(/failed/i);
    expect(error.message).not.toContain("opaque-value");
  });

  it("validates env and keychain values before reporting status", async () => {
    const invalidValues = ["   ", "bad\tvalue", "x".repeat(16 * 1024 + 1)];
    for (const invalid of invalidValues) {
      const envService = createProviderCredentialService({
        env: { MAIN_KEY: invalid },
        keychainBackend: new FakeProviderKeychainBackend(),
      });
      const envError = await captureCredentialError(() =>
        envService.status("main", connection()),
      );
      expect(envError.message).toContain("MAIN_KEY");
      expect(envError.message).not.toContain(invalid);

      const backend = new FakeProviderKeychainBackend({
        credentials: { main: invalid },
      });
      const keychainService = createProviderCredentialService({
        env: {},
        keychainBackend: backend,
      });
      const keychainError = await captureCredentialError(() =>
        keychainService.status("main", connection()),
      );
      expect(keychainError.message).toContain("OS keychain");
      expect(keychainError.message).not.toContain(invalid);
    }
  });
});

describe("provider credential writes", () => {
  it("validates and stores credentials in the keychain", async () => {
    const backend = new FakeProviderKeychainBackend();
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });

    await service.set("main", "stored-secret");
    expect(backend.entries.get("main")).toBe("stored-secret");
    expect(backend.calls).toEqual([{ operation: "set", account: "main" }]);
  });

  it("rejects invalid set values and unsafe names without echoing values", async () => {
    const backend = new FakeProviderKeychainBackend();
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });

    for (const invalid of [
      "",
      "   ",
      "bad\r\nvalue",
      "x".repeat(16 * 1024 + 1),
    ]) {
      const error = await captureCredentialError(() =>
        service.set("main", invalid),
      );
      if (invalid !== "") {
        expect(error.message).not.toContain(invalid);
      }
    }
    const nameError = await captureCredentialError(() =>
      service.set("bad name", "secret"),
    );
    expect(nameError.message).toMatch(/connection name/i);
    expect(nameError.message).not.toContain("bad name");
    expect(backend.calls).toEqual([]);
  });

  it("maps backend write failures to sanitized credential errors", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "Keychain unavailable for opaque-write-secret.",
      ),
    });
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });

    const error = await captureCredentialError(() =>
      service.set("main", "opaque-write-secret"),
    );
    expect(error.message).toMatch(/unavailable/i);
    expect(error.message).not.toContain("opaque-write-secret");
  });

  it("deletes idempotently and reports deleted or absent", async () => {
    const backend = new FakeProviderKeychainBackend({
      credentials: { main: "stored-secret" },
    });
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });

    await expect(service.delete("main")).resolves.toBe("deleted");
    await expect(service.delete("main")).resolves.toBe("absent");
    expect(backend.entries.has("main")).toBe(false);
    expect(backend.calls.map((call) => call.operation)).toEqual([
      "delete",
      "delete",
    ]);
  });

  it("maps delete backend failures and unsafe names to credential errors", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError("failed", "Delete failed."),
    });
    const service = createProviderCredentialService({
      env: {},
      keychainBackend: backend,
    });
    const error = await captureCredentialError(() => service.delete("main"));
    expect(error.message).toMatch(/failed/i);

    const nameError = await captureCredentialError(() =>
      service.delete("../main"),
    );
    expect(nameError.message).toMatch(/connection name/i);
  });
});

describe("provider credential service defaults", () => {
  it("creates a platform backend with the injected process runner", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner.enqueue({
      exitCode: 0,
      stdout: "keychain-secret\n",
      stderr: "",
      timedOut: false,
      stdoutOverflow: false,
      stderrOverflow: false,
    });
    const service = createProviderCredentialService({
      env: {},
      platform: "linux",
      runner,
    });

    await expect(service.resolve("main", connection())).resolves.toBe(
      "keychain-secret",
    );
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      command: "secret-tool",
      args: ["lookup", "service", "mini-agent", "account", "main"],
    });
  });
});
