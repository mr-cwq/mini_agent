import { describe, expect, it } from "vitest";
import {
  FakeProviderKeychainBackend,
  MockProviderCredentialProcessRunner,
} from "../testing/index.js";
import { createPlatformKeychainBackend } from "./platform.js";
import {
  MAX_MACOS_KEYCHAIN_CREDENTIAL_BYTES,
  MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES,
  PROVIDER_KEYCHAIN_PROCESS_TIMEOUT_MS,
  type ProviderCredentialProcessResult,
} from "./process-runner.js";
import { ProviderKeychainError } from "./types.js";

function result(
  overrides: Partial<ProviderCredentialProcessResult> = {},
): ProviderCredentialProcessResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    stdoutOverflow: false,
    stderrOverflow: false,
    ...overrides,
  };
}

async function keychainError(
  action: () => Promise<unknown>,
): Promise<ProviderKeychainError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderKeychainError);
    return error as ProviderKeychainError;
  }
  throw new Error("Expected ProviderKeychainError");
}

describe("Windows Credential Manager backend", () => {
  function backend(
    runner: MockProviderCredentialProcessRunner,
    env: Record<string, string | undefined> = {
      SystemRoot: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      MINI_AGENT_API_KEY: "env-secret",
    },
  ) {
    return createPlatformKeychainBackend({
      platform: "win32",
      runner,
      env,
    });
  }

  it("passes the P/Invoke script as an encoded command and the payload as base64 JSON stdin", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner.enqueue(result()).enqueue(result());
    const windows = backend(runner);

    await windows.set("main", "top-secret-value");
    await windows.set("main", "second-secret");

    const call = runner.calls[0];
    expect(call).toBeDefined();
    if (call === undefined) {
      return;
    }
    expect(call.command).toBe("powershell.exe");
    expect(call.args).toEqual(
      expect.arrayContaining(["-NoProfile", "-NonInteractive"]),
    );
    const encodedIndex = call.args.indexOf("-EncodedCommand");
    expect(encodedIndex).toBeGreaterThanOrEqual(0);
    const encoded = call.args[encodedIndex + 1] ?? "";
    expect(encoded).not.toContain("top-secret-value");
    expect(call.args.join(" ")).not.toContain("top-secret-value");
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    expect(script).toContain("CredReadW");
    expect(script).toContain("CredWriteW");
    expect(script).toContain("CredDeleteW");
    expect(script).not.toContain("top-secret-value");

    expect(
      JSON.parse(Buffer.from(call.stdin, "base64").toString("utf8")),
    ).toEqual({
      operation: "set",
      account: "main",
      secret: "top-secret-value",
    });
    expect(call.env).not.toHaveProperty("MINI_AGENT_API_KEY");
    expect(call.env.SystemRoot).toBe("C:\\Windows");
    expect(call.timeoutMs).toBe(PROVIDER_KEYCHAIN_PROCESS_TIMEOUT_MS);
    expect(call.maxStdoutBytes).toBe(
      MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES,
    );
    expect(call.maxStderrBytes).toBe(
      MAX_PROVIDER_KEYCHAIN_PROCESS_OUTPUT_BYTES,
    );
  });

  it("decodes base64 get results and maps not-found, unavailable, and failed outcomes", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner
      .enqueue(
        result({
          stdout: Buffer.from("keychain-secret", "utf8").toString("base64"),
        }),
      )
      .enqueue(result({ exitCode: 3 }))
      .enqueue(result({ exitCode: null, spawnErrorCode: "ENOENT" }))
      .enqueue(result({ timedOut: true }))
      .enqueue(result({ stdoutOverflow: true }))
      .enqueue(result({ exitCode: 2 }));
    const windows = backend(runner);

    await expect(windows.get("main")).resolves.toBe("keychain-secret");
    const getCall = runner.calls[0];
    expect(getCall).toBeDefined();
    expect(
      JSON.parse(Buffer.from(getCall?.stdin ?? "", "base64").toString("utf8")),
    ).toEqual({ operation: "get", account: "main" });

    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "not_found",
    );
    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "failed",
    );
    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "failed",
    );
    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "failed",
    );
  });

  it("deletes idempotently and reports absent for not-found", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner
      .enqueue(result())
      .enqueue(result({ exitCode: 3 }))
      .enqueue(result({ spawnErrorCode: "ENOENT", exitCode: null }));
    const windows = backend(runner);

    await expect(windows.delete("main")).resolves.toBe(true);
    await expect(windows.delete("main")).resolves.toBe(false);
    expect((await keychainError(() => windows.delete("main"))).code).toBe(
      "unavailable",
    );
    const deleteCall = runner.calls[0];
    expect(
      JSON.parse(
        Buffer.from(deleteCall?.stdin ?? "", "base64").toString("utf8"),
      ),
    ).toEqual({ operation: "delete", account: "main" });
  });

  it("enforces the Credential Manager blob limit before spawning", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    const windows = backend(runner);

    const error = await keychainError(() =>
      windows.set("main", "x".repeat(2_561)),
    );

    expect(error.code).toBe("failed");
    expect(error.message).toMatch(/up to/i);
    expect(runner.calls).toEqual([]);
  });

  it("maps rejected runner errors to unavailable or failed", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    const missing = Object.assign(new Error("missing command"), {
      code: "ENOENT",
    });
    runner.enqueue(missing).enqueue(new Error("boom"));
    const windows = backend(runner);

    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => windows.get("main"))).code).toBe(
      "failed",
    );
  });
});

describe("Linux Secret Service backend", () => {
  function backend(
    runner: MockProviderCredentialProcessRunner,
    env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
      MINI_AGENT_API_KEY: "env-secret",
    },
  ) {
    return createPlatformKeychainBackend({
      platform: "linux",
      runner,
      env,
    });
  }

  it("uses secret-tool attributes and passes stored secrets only over stdin", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner.enqueue(result()).enqueue(result({ stdout: "keychain-secret\n" }));
    const linux = backend(runner);

    await linux.set("main", "top-secret-value");
    await expect(linux.get("main")).resolves.toBe("keychain-secret");

    const setCall = runner.calls[0];
    expect(setCall?.command).toBe("secret-tool");
    expect(setCall?.args).toEqual([
      "store",
      "--label=mini-agent:main",
      "service",
      "mini-agent",
      "account",
      "main",
    ]);
    expect(setCall?.stdin).toBe("top-secret-value");
    expect(setCall?.args.join(" ")).not.toContain("top-secret-value");
    expect(setCall?.env).not.toHaveProperty("MINI_AGENT_API_KEY");
    expect(setCall?.env.DBUS_SESSION_BUS_ADDRESS).toBe(
      "unix:path=/run/user/1/bus",
    );

    const getCall = runner.calls[1];
    expect(getCall?.args).toEqual([
      "lookup",
      "service",
      "mini-agent",
      "account",
      "main",
    ]);
    expect(getCall?.stdin).toBe("");
  });

  it("maps lookup not-found, unavailable, locked, timeout, and failed outcomes", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner
      .enqueue(result({ exitCode: 1 }))
      .enqueue(result({ exitCode: 1, stderr: "Could not find secret." }))
      .enqueue(
        result({
          exitCode: 1,
          stderr: "Cannot autolaunch D-Bus without X11 $DISPLAY",
        }),
      )
      .enqueue(result({ exitCode: 1, stderr: "The secret service is locked." }))
      .enqueue(result({ exitCode: null, spawnErrorCode: "ENOENT" }))
      .enqueue(result({ timedOut: true }))
      .enqueue(result({ exitCode: 1, stderr: "unexpected failure" }))
      .enqueue(result({ exitCode: 2, stderr: "unexpected failure" }));
    const linux = backend(runner);

    expect((await keychainError(() => linux.get("main"))).code).toBe(
      "not_found",
    );
    expect((await keychainError(() => linux.get("main"))).code).toBe(
      "not_found",
    );
    expect((await keychainError(() => linux.get("main"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => linux.get("main"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => linux.get("main"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => linux.get("main"))).code).toBe("failed");
    expect((await keychainError(() => linux.get("main"))).code).toBe("failed");
    expect((await keychainError(() => linux.get("main"))).code).toBe("failed");
  });

  it("deletes idempotently and reports absent", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner.enqueue(result()).enqueue(result({ exitCode: 1 }));
    const linux = backend(runner);

    await expect(linux.delete("main")).resolves.toBe(true);
    await expect(linux.delete("main")).resolves.toBe(false);
    expect(runner.calls[0]?.args).toEqual([
      "clear",
      "service",
      "mini-agent",
      "account",
      "main",
    ]);
  });
});

describe("macOS security backend", () => {
  function backend(
    runner: MockProviderCredentialProcessRunner,
    env: Record<string, string | undefined> = {
      HOME: "/Users/test",
      PATH: "/usr/bin",
      MINI_AGENT_API_KEY: "env-secret",
    },
  ) {
    return createPlatformKeychainBackend({
      platform: "darwin",
      runner,
      env,
    });
  }

  it("uses /usr/bin/security -i with secrets only on stdin", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner
      .enqueue(result())
      .enqueue(result({ stdout: "keychain-secret\n" }))
      .enqueue(result());
    const macos = backend(runner);

    await macos.set("main", "top secret-value");
    await expect(macos.get("main")).resolves.toBe("keychain-secret");
    await expect(macos.delete("main")).resolves.toBe(true);

    const setCall = runner.calls[0];
    expect(setCall?.command).toBe("/usr/bin/security");
    expect(setCall?.args).toEqual(["-i"]);
    expect(setCall?.args.join(" ")).not.toContain("top secret-value");
    expect(setCall?.env).not.toHaveProperty("MINI_AGENT_API_KEY");
    expect(setCall?.stdin).toContain("add-generic-password -U");
    expect(setCall?.stdin).toContain('"top secret-value"');

    expect(runner.calls[1]?.stdin).toContain(
      "find-generic-password -s mini-agent -a main -w",
    );
    expect(runner.calls[2]?.stdin).toContain(
      "delete-generic-password -s mini-agent -a main",
    );
  });

  it("escapes quotes and backslashes in interactive security input", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner.enqueue(result());
    const macos = backend(runner);

    await macos.set("main", 'say "hi" \\ path');

    const stdin = runner.calls[0]?.stdin ?? "";
    expect(stdin).toContain('-w "say \\"hi\\" \\\\ path"');
  });

  it("enforces a clear length limit before spawning", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    const macos = backend(runner);

    const error = await keychainError(() =>
      macos.set("main", "x".repeat(MAX_MACOS_KEYCHAIN_CREDENTIAL_BYTES + 1)),
    );

    expect(error.code).toBe("failed");
    expect(error.message).toMatch(/up to/i);
    expect(runner.calls).toEqual([]);
  });

  it("maps not-found, unavailable, and failed outcomes", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner
      .enqueue(result({ exitCode: 44 }))
      .enqueue(
        result({
          exitCode: 1,
          stderr: "The specified item could not be found in the keychain.",
        }),
      )
      .enqueue(result({ exitCode: null, spawnErrorCode: "ENOENT" }))
      .enqueue(result({ exitCode: 1, stderr: "unexpected failure" }));
    const macos = backend(runner);

    expect((await keychainError(() => macos.get("main"))).code).toBe(
      "not_found",
    );
    expect((await keychainError(() => macos.get("main"))).code).toBe(
      "not_found",
    );
    expect((await keychainError(() => macos.get("main"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => macos.get("main"))).code).toBe("failed");
  });

  it("returns false when deleting an absent macOS keychain item", async () => {
    const runner = new MockProviderCredentialProcessRunner();
    runner.enqueue(result({ exitCode: 44 }));
    const macos = backend(runner);

    await expect(macos.delete("main")).resolves.toBe(false);
  });
});

describe("platform keychain backend selection", () => {
  it("selects a backend per platform and fails closed on unsupported platforms", async () => {
    const fake = new FakeProviderKeychainBackend();
    expect(fake.id).toBe("fake");
    const windows = createPlatformKeychainBackend({ platform: "win32" });
    const linux = createPlatformKeychainBackend({ platform: "linux" });
    const macos = createPlatformKeychainBackend({ platform: "darwin" });
    expect(windows.id).toBe("windows");
    expect(linux.id).toBe("linux");
    expect(macos.id).toBe("macos");

    const unsupported = createPlatformKeychainBackend({ platform: "freebsd" });
    expect(unsupported.id).toBe("unsupported");
    expect((await keychainError(() => unsupported.get("main"))).code).toBe(
      "unavailable",
    );
    expect(await keychainError(() => unsupported.get("main"))).toBeDefined();
    expect((await keychainError(() => unsupported.set("main", "x"))).code).toBe(
      "unavailable",
    );
    expect((await keychainError(() => unsupported.delete("main"))).code).toBe(
      "unavailable",
    );
  });
});
