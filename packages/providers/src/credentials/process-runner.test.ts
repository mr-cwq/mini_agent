import process from "node:process";
import { describe, expect, it } from "vitest";
import {
  createProviderCredentialProcessEnv,
  nodeProviderCredentialProcessRunner,
  type ProviderCredentialProcessInvocation,
} from "./process-runner.js";

function nodeInvocation(
  script: string,
  overrides: Partial<ProviderCredentialProcessInvocation> = {},
): ProviderCredentialProcessInvocation {
  return {
    command: process.execPath,
    args: ["-e", script],
    stdin: "",
    env: createProviderCredentialProcessEnv(process.platform, process.env),
    timeoutMs: 5_000,
    maxStdoutBytes: 4_096,
    maxStderrBytes: 4_096,
    ...overrides,
  };
}

describe("provider credential process runner", () => {
  it("pipes stdin and captures stdout, stderr, and the exit code", async () => {
    const result = await nodeProviderCredentialProcessRunner.run(
      nodeInvocation(
        "let data='';process.stdin.on('data',chunk=>{data+=chunk});process.stdin.on('end',()=>{process.stdout.write('out:'+data);process.stderr.write('err');process.exitCode=7;});",
        { stdin: "hello" },
      ),
    );

    expect(result).toMatchObject({
      exitCode: 7,
      stdout: "out:hello",
      stderr: "err",
      timedOut: false,
      stdoutOverflow: false,
      stderrOverflow: false,
    });
    expect(result.spawnErrorCode).toBeUndefined();
  });

  it("enforces the fixed timeout and kills the child", async () => {
    const started = Date.now();
    const result = await nodeProviderCredentialProcessRunner.run(
      nodeInvocation("setInterval(() => {}, 1000);", { timeoutMs: 100 }),
    );

    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("bounds stdout and stderr and reports overflow", async () => {
    const stdoutResult = await nodeProviderCredentialProcessRunner.run(
      nodeInvocation("process.stdout.write('x'.repeat(10_000));", {
        maxStdoutBytes: 32,
      }),
    );
    expect(stdoutResult.stdoutOverflow).toBe(true);
    expect(Buffer.byteLength(stdoutResult.stdout, "utf8")).toBeLessThanOrEqual(
      32,
    );

    const stderrResult = await nodeProviderCredentialProcessRunner.run(
      nodeInvocation("process.stderr.write('e'.repeat(10_000));", {
        maxStderrBytes: 16,
      }),
    );
    expect(stderrResult.stderrOverflow).toBe(true);
    expect(Buffer.byteLength(stderrResult.stderr, "utf8")).toBeLessThanOrEqual(
      16,
    );
  });

  it("reports spawn errors without throwing", async () => {
    const result = await nodeProviderCredentialProcessRunner.run(
      nodeInvocation("", {
        command: "mini-agent-command-that-does-not-exist-xyz",
      }),
    );

    expect(result.exitCode).toBeNull();
    expect(result.spawnErrorCode).toBe("ENOENT");
  });

  it("uses only the provided environment and never inherits parent secrets", async () => {
    const previous = process.env.MINI_AGENT_PARENT_SECRET;
    process.env.MINI_AGENT_PARENT_SECRET = "parent-secret";
    try {
      const result = await nodeProviderCredentialProcessRunner.run(
        nodeInvocation(
          "process.stdout.write(String(process.env.MINI_AGENT_PARENT_SECRET ?? 'missing'));",
          { env: {} },
        ),
      );
      expect(result.stdout).toBe("missing");
    } finally {
      if (previous === undefined) {
        delete process.env.MINI_AGENT_PARENT_SECRET;
      } else {
        process.env.MINI_AGENT_PARENT_SECRET = previous;
      }
    }
  });

  it("builds allowlisted environments per platform without credential variables", () => {
    const source = {
      PATH: "/usr/bin",
      HOME: "/home/user",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\test",
      MINI_AGENT_API_KEY: "secret",
      OTHER_API_KEY: "other-secret",
    };

    const linux = createProviderCredentialProcessEnv("linux", source);
    expect(linux).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/user",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
    });
    expect(linux).not.toHaveProperty("MINI_AGENT_API_KEY");
    expect(linux).not.toHaveProperty("OTHER_API_KEY");
    expect(linux).not.toHaveProperty("SystemRoot");

    const windows = createProviderCredentialProcessEnv("win32", source);
    expect(windows).toMatchObject({
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\test",
    });
    expect(windows).not.toHaveProperty("MINI_AGENT_API_KEY");
    expect(windows).not.toHaveProperty("OTHER_API_KEY");

    const macos = createProviderCredentialProcessEnv("darwin", source);
    expect(macos).toMatchObject({ PATH: "/usr/bin", HOME: "/home/user" });
    expect(macos).not.toHaveProperty("MINI_AGENT_API_KEY");
  });
});
