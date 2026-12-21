import {
  ProviderExecutionRuntime,
  ResilientProvider,
} from "@mini-agent/providers";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import {
  createLiveProvider,
  DEFAULT_LIVE_API_KEY_ENV,
  DEFAULT_LIVE_BASE_URL,
  DEFAULT_LIVE_MODEL,
  LIVE_EVAL_EXECUTION_POLICY,
  liveSkipMessage,
  requireLiveEnvironment,
  resolveLiveEnvironment,
} from "./live.ts";

describe("live environment resolution", () => {
  it("uses the documented defaults when only the key is set", () => {
    const resolution = resolveLiveEnvironment({
      MINI_AGENT_API_KEY: "test-key",
    });

    expect(resolution).toEqual({
      available: true,
      environment: {
        apiKeyEnv: DEFAULT_LIVE_API_KEY_ENV,
        apiKey: "test-key",
        baseURL: DEFAULT_LIVE_BASE_URL,
        model: DEFAULT_LIVE_MODEL,
      },
    });
  });

  it("reads the key from MINI_AGENT_API_KEY_ENV and overrides the endpoint", () => {
    const resolution = resolveLiveEnvironment({
      MINI_AGENT_API_KEY_ENV: "CUSTOM_LIVE_KEY",
      CUSTOM_LIVE_KEY: "custom-key",
      MINI_AGENT_BASE_URL: "https://example.test/v1",
      MINI_AGENT_MODEL: "custom-model",
    });

    expect(resolution).toEqual({
      available: true,
      environment: {
        apiKeyEnv: "CUSTOM_LIVE_KEY",
        apiKey: "custom-key",
        baseURL: "https://example.test/v1",
        model: "custom-model",
      },
    });
  });

  it("reports the missing variable when the key is absent or blank", () => {
    expect(resolveLiveEnvironment({})).toEqual({
      available: false,
      apiKeyEnv: DEFAULT_LIVE_API_KEY_ENV,
    });
    expect(
      resolveLiveEnvironment({
        MINI_AGENT_API_KEY: "   ",
      }),
    ).toEqual({
      available: false,
      apiKeyEnv: DEFAULT_LIVE_API_KEY_ENV,
    });
    expect(
      resolveLiveEnvironment({
        MINI_AGENT_API_KEY_ENV: "CUSTOM_LIVE_KEY",
      }),
    ).toEqual({ available: false, apiKeyEnv: "CUSTOM_LIVE_KEY" });
  });

  it("throws a credential error instead of building a provider", () => {
    expect(() => requireLiveEnvironment({})).toThrow(
      /requires environment variable "MINI_AGENT_API_KEY"/,
    );
  });

  it("builds a wrapped provider with explicit execution policy without making a request", async () => {
    const environment = requireLiveEnvironment({
      MINI_AGENT_API_KEY: "test-key",
    });
    const provider = await createLiveProvider(environment);

    expect(provider).toBeInstanceOf(ResilientProvider);
    expect(provider.name).toBe("openai-compatible");
    expect(provider.connection).toBe("live-eval");
    expect(provider.runtime).toBeInstanceOf(ProviderExecutionRuntime);
    expect(provider.policy.retry).toEqual(LIVE_EVAL_EXECUTION_POLICY.retry);

    const other = await createLiveProvider(environment);
    expect(other.runtime).not.toBe(provider.runtime);

    const sharedRuntime = new ProviderExecutionRuntime();
    const overridden = await createLiveProvider(environment, {
      runtime: sharedRuntime,
      connection: "live-test",
      policy: { retry: { maxAttempts: 1 } },
    });
    expect(overridden.runtime).toBe(sharedRuntime);
    expect(overridden.connection).toBe("live-test");
    expect(overridden.policy.retry.maxAttempts).toBe(1);
  });
});

describe("live CLI gating", () => {
  it("skips with exit code 0 and names the missing variable", async () => {
    const lines: string[] = [];
    const code = await runCli(["--live"], {
      env: {},
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(lines).toEqual([liveSkipMessage(DEFAULT_LIVE_API_KEY_ENV)]);
    expect(lines[0]).toContain("MINI_AGENT_API_KEY");
  });

  it("names a custom missing key variable", async () => {
    const lines: string[] = [];
    const code = await runCli(["--live"], {
      env: { MINI_AGENT_API_KEY_ENV: "CUSTOM_LIVE_KEY" },
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(lines).toEqual([liveSkipMessage("CUSTOM_LIVE_KEY")]);
    expect(lines[0]).toContain("CUSTOM_LIVE_KEY");
  });

  it("refuses to run a live scenario without --live", async () => {
    const lines: string[] = [];
    const code = await runCli(["--scenario", "live-explain"], {
      env: {},
      log: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/live scenario.*--live/i);
  });

  it("lists live scenarios alongside offline scenarios", async () => {
    const lines: string[] = [];
    const code = await runCli(["--list"], {
      env: {},
      log: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(lines).toContain("offline  harness-smoke (smoke)");
    expect(lines).toContain("live  live-explain (live-repo)");
    expect(lines).toContain("live  live-resume (live-repo)");
  });
});
