import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  createProviderCredentialService,
  ProviderKeychainError,
} from "@mini-agent/providers";
import { FakeProviderKeychainBackend } from "@mini-agent/providers/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  providerAuthDeleteCommand,
  providerAuthSetCommand,
  providerAuthStatusCommand,
} from "./provider-auth.js";
import {
  createProviderCliContext,
  type ProviderCliOutputFormat,
} from "./provider-cli.js";
import {
  createProcessProviderCliInput,
  ProviderCredentialInputError,
} from "./provider-input.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;

const CONFIG = {
  providers: {
    main: {
      adapter: "openai-compatible",
      baseURL: "https://example.com/v1",
      apiKeyEnv: "MAIN_KEY",
    },
    secondary: {
      adapter: "openai-compatible",
      baseURL: "https://example.com/v2",
      apiKeyEnv: "SECONDARY_KEY",
    },
  },
  models: {
    main: { connection: "main", model: "main-model" },
    secondary: { connection: "secondary", model: "secondary-model" },
  },
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-auth-"));
  projectConfigPath = path.join(root, ".mini-agent", "config.json");
  globalConfigPath = path.join(root, "global-config.json");
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(CONFIG, null, 2)}\n`,
    "utf8",
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface CaptureOptions {
  outputFormat?: ProviderCliOutputFormat;
  env?: Record<string, string | undefined>;
  backend?: FakeProviderKeychainBackend;
  inputValue?: string;
  inputError?: Error;
}

function captureAuth(options: CaptureOptions = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? {};
  const backend = options.backend ?? new FakeProviderKeychainBackend();
  const prompts: string[] = [];
  const context = createProviderCliContext({
    cwd: root,
    env,
    configPaths: { globalConfigPath, projectConfigPath },
    outputFormat: options.outputFormat ?? "text",
    credentials: createProviderCredentialService({
      env,
      keychainBackend: backend,
    }),
    input: {
      isTTY: true,
      async readSecret(prompt: string) {
        prompts.push(prompt);
        if (options.inputError !== undefined) {
          throw options.inputError;
        }
        return options.inputValue ?? "";
      },
      async readStdin() {
        throw new Error("unexpected stdin read");
      },
    },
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
    prompts,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("provider auth set", () => {
  it("reads, trims one trailing newline, stores in the keychain, and prints no secrets", async () => {
    const captured = captureAuth({ inputValue: "top-secret-key\n" });

    const code = await providerAuthSetCommand(captured.context, "main");

    expect(code).toBe(0);
    expect(captured.backend.entries.get("main")).toBe("top-secret-key");
    expect(captured.backend.calls).toEqual([
      { operation: "set", account: "main" },
    ]);
    expect(captured.prompts[0]).toContain('"main"');
    expect(captured.prompts[0]).not.toContain("top-secret-key");
    expect(captured.stdout()).toContain("stored credential");
    expect(captured.stdout()).not.toContain("top-secret-key");
    expect(captured.stderr()).not.toContain("top-secret-key");
  });

  it("supports CRLF and CR endings but only removes one trailing newline", async () => {
    const crlf = captureAuth({ inputValue: "crlf-secret\r\n" });
    expect(await providerAuthSetCommand(crlf.context, "main")).toBe(0);
    expect(crlf.backend.entries.get("main")).toBe("crlf-secret");

    const cr = captureAuth({ inputValue: "cr-secret\r" });
    expect(await providerAuthSetCommand(cr.context, "main")).toBe(0);
    expect(cr.backend.entries.get("main")).toBe("cr-secret");

    const double = captureAuth({ inputValue: "double-secret\n\n" });
    expect(await providerAuthSetCommand(double.context, "main")).toBe(2);
    expect(double.backend.calls).toEqual([]);
    expect(double.stderr()).toContain("credential_invalid");
    expect(double.stderr()).not.toContain("double-secret");
  });

  it("reads piped stdin through the process input port without prompting", async () => {
    const stream = new PassThrough();
    Object.defineProperty(stream, "isTTY", {
      value: false,
      configurable: true,
    });
    const env = {};
    const backend = new FakeProviderKeychainBackend();
    let stdout = "";
    let stderr = "";
    const context = createProviderCliContext({
      cwd: root,
      env,
      configPaths: { globalConfigPath, projectConfigPath },
      outputFormat: "json",
      credentials: createProviderCredentialService({
        env,
        keychainBackend: backend,
      }),
      input: createProcessProviderCliInput({
        stdin: stream as unknown as NodeJS.ReadStream,
        writePrompt: (text) => {
          stderr += text;
        },
      }),
      io: {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
    });

    const pending = providerAuthSetCommand(context, "main");
    stream.write("piped-secret\n");
    stream.end();
    expect(await pending).toBe(0);

    expect(backend.entries.get("main")).toBe("piped-secret");
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 1,
      ok: true,
      data: { connection: "main", keychain: "stored", envOverride: false },
    });
    expect(stdout).not.toContain("piped-secret");
    expect(stderr).not.toContain("piped-secret");
  });

  it("writes schema-versioned JSON and routes env warnings to stderr", async () => {
    const captured = captureAuth({
      outputFormat: "json",
      env: { MAIN_KEY: "env-secret" },
      inputValue: "stored-secret\n",
    });

    const code = await providerAuthSetCommand(captured.context, "main");

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: { connection: "main", keychain: "stored", envOverride: true },
    });
    expect(captured.backend.entries.get("main")).toBe("stored-secret");
    expect(captured.stderr()).toContain(
      "[warning] credential_env_overrides_keychain",
    );
    expect(captured.stderr()).toContain("MAIN_KEY");
    expect(captured.stderr()).toContain("takes precedence");
    expect(captured.stdout()).not.toContain("takes precedence");
    expect(captured.stdout()).not.toContain("stored-secret");
    expect(captured.stderr()).not.toContain("stored-secret");
    expect(captured.stderr()).not.toContain("env-secret");
  });

  it("rejects empty, blank, control-character, oversized, and unsafe inputs without storing", async () => {
    for (const inputValue of [
      "\n",
      "   \n",
      "bad\u0000value\n",
      "bad\tvalue\n",
      "x".repeat(16 * 1024 + 1),
    ]) {
      const captured = captureAuth({ inputValue });
      const code = await providerAuthSetCommand(captured.context, "main");
      expect(code).toBe(2);
      expect(captured.backend.calls).toEqual([]);
      expect(captured.stderr()).toContain("credential_invalid");
      if (inputValue.trim() !== "") {
        expect(captured.stderr()).not.toContain(inputValue.trim());
      }
    }

    const unsafe = captureAuth({ inputValue: "secret\n" });
    const code = await providerAuthSetCommand(unsafe.context, "../escape");
    expect(code).toBe(2);
    expect(unsafe.prompts).toEqual([]);
    expect(unsafe.backend.calls).toEqual([]);
    expect(unsafe.stderr()).toContain("invalid_argument");
  });

  it("requires a configured connection before prompting or storing", async () => {
    const captured = captureAuth({
      outputFormat: "json",
      inputValue: "secret\n",
    });

    const code = await providerAuthSetCommand(captured.context, "missing");

    expect(code).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "connection_not_found", exitCode: 2 },
    });
    expect(captured.prompts).toEqual([]);
    expect(captured.backend.calls).toEqual([]);
  });

  it("maps input failures to local exit code 2 without leaking values", async () => {
    for (const [error, pattern] of [
      [
        new ProviderCredentialInputError(
          "too_long",
          "Credential input exceeds the 16384-byte limit.",
        ),
        /exceeds/i,
      ],
      [
        new ProviderCredentialInputError(
          "cancelled",
          "Credential input cancelled.",
        ),
        /cancelled/i,
      ],
      [
        new ProviderCredentialInputError(
          "closed",
          "Credential input closed before a value was received.",
        ),
        /closed/i,
      ],
    ] as const) {
      const captured = captureAuth({ inputError: error });
      const code = await providerAuthSetCommand(captured.context, "main");
      expect(code).toBe(2);
      expect(captured.stderr()).toMatch(pattern);
      expect(captured.backend.calls).toEqual([]);
    }
  });

  it("redacts keychain failures and never echoes the stored credential", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: (operation) =>
        operation === "set"
          ? new ProviderKeychainError(
              "unavailable",
              "Keychain unavailable for stored-secret.",
            )
          : undefined,
    });
    const captured = captureAuth({
      backend,
      inputValue: "stored-secret\n",
    });

    const code = await providerAuthSetCommand(captured.context, "main");

    expect(code).toBe(2);
    expect(captured.stderr()).toContain("credential_error");
    expect(captured.stderr()).not.toContain("stored-secret");
    expect(captured.stdout()).not.toContain("stored-secret");
  });
});

describe("provider auth delete", () => {
  it("deletes any safe connection name idempotently without touching env or config", async () => {
    const env: Record<string, string | undefined> = {
      MAIN_KEY: "env-secret",
    };
    const backend = new FakeProviderKeychainBackend({
      credentials: { "free-name": "stored-secret" },
    });
    const first = captureAuth({ backend, env, outputFormat: "json" });

    expect(await providerAuthDeleteCommand(first.context, "free-name")).toBe(0);
    expect(JSON.parse(first.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: { connection: "free-name", keychain: "deleted" },
    });
    expect(backend.entries.has("free-name")).toBe(false);
    expect(env.MAIN_KEY).toBe("env-secret");
    expect(JSON.stringify(first.stdout())).not.toContain("stored-secret");

    const second = captureAuth({ backend, env });
    expect(await providerAuthDeleteCommand(second.context, "free-name")).toBe(
      0,
    );
    expect(second.stdout()).toContain("absent");
    expect(backend.calls.map((call) => call.operation)).toEqual([
      "delete",
      "delete",
    ]);
  });

  it("rejects unsafe names and maps backend failures to exit code 2", async () => {
    const invalid = captureAuth();
    expect(await providerAuthDeleteCommand(invalid.context, "bad name")).toBe(
      2,
    );
    expect(invalid.stderr()).toContain("invalid_argument");
    expect(invalid.backend.calls).toEqual([]);

    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError(
        "unavailable",
        "Keychain unavailable.",
      ),
    });
    const failed = captureAuth({ backend, outputFormat: "json" });
    expect(await providerAuthDeleteCommand(failed.context, "main")).toBe(2);
    expect(JSON.parse(failed.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
  });
});

describe("provider auth status", () => {
  it("reports an env source without touching the keychain and never prints values", async () => {
    const backend = new FakeProviderKeychainBackend({
      failure: new ProviderKeychainError("unavailable", "must not be called"),
    });
    const captured = captureAuth({
      backend,
      env: { MAIN_KEY: "env-secret" },
      outputFormat: "json",
    });

    const code = await providerAuthStatusCommand(captured.context, "main");

    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: { connection: "main", source: "env", envVar: "MAIN_KEY" },
    });
    expect(backend.calls).toEqual([]);
    expect(captured.stdout()).not.toContain("env-secret");
    expect(captured.stderr()).not.toContain("env-secret");
  });

  it("reports keychain present, missing, and unavailable states in text and JSON", async () => {
    const present = captureAuth({
      backend: new FakeProviderKeychainBackend({
        credentials: { main: "keychain-secret" },
      }),
      outputFormat: "json",
    });
    expect(await providerAuthStatusCommand(present.context, "main")).toBe(0);
    expect(JSON.parse(present.stdout())).toMatchObject({
      data: { connection: "main", source: "keychain", keychain: "present" },
    });
    expect(present.stdout()).not.toContain("keychain-secret");

    const missing = captureAuth();
    expect(await providerAuthStatusCommand(missing.context, "main")).toBe(0);
    expect(missing.stdout()).toContain("source=none keychain=missing");
    expect(missing.stdout()).not.toContain("secret");

    const unavailable = captureAuth({
      backend: new FakeProviderKeychainBackend({
        failure: new ProviderKeychainError(
          "unavailable",
          "Secret Service unavailable.",
        ),
      }),
      outputFormat: "json",
    });
    expect(await providerAuthStatusCommand(unavailable.context, "main")).toBe(
      0,
    );
    expect(JSON.parse(unavailable.stdout())).toMatchObject({
      data: { connection: "main", source: "none", keychain: "unavailable" },
    });
  });

  it("requires a configured connection and sanitized failures", async () => {
    const unknown = captureAuth({ outputFormat: "json" });
    expect(await providerAuthStatusCommand(unknown.context, "missing")).toBe(2);
    expect(JSON.parse(unknown.stdout())).toMatchObject({
      ok: false,
      error: { code: "connection_not_found", exitCode: 2 },
    });

    const invalid = captureAuth();
    expect(await providerAuthStatusCommand(invalid.context, "../main")).toBe(2);
    expect(invalid.stderr()).toContain("invalid_argument");

    const failed = captureAuth({
      backend: new FakeProviderKeychainBackend({
        failure: new ProviderKeychainError(
          "failed",
          "Keychain status failed for opaque-secret.",
        ),
      }),
      outputFormat: "json",
    });
    expect(await providerAuthStatusCommand(failed.context, "main")).toBe(2);
    expect(JSON.parse(failed.stdout())).toMatchObject({
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
    expect(failed.stdout()).not.toContain("keychain-secret");
    expect(failed.stdout()).not.toContain("opaque-secret");
  });
});
