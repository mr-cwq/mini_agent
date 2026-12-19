import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runScenarios } from "./runner.ts";
import { ScenarioRegistry } from "./scenario.ts";

describe("eval scenario runner", () => {
  it("runs a scenario against a fresh fixture copy and cleans it up", async () => {
    let observedWorkspace = "";
    const registry = new ScenarioRegistry().register({
      name: "writes-a-file",
      fixture: "smoke",
      async run({ workspace }) {
        observedWorkspace = workspace;
        await writeFile(path.join(workspace, "result.txt"), "ok", "utf8");
      },
    });

    const results = await runScenarios(registry, {
      live: false,
      update: false,
    });

    expect(results).toEqual([
      expect.objectContaining({
        name: "writes-a-file",
        fixture: "smoke",
        ok: true,
      }),
    ]);
    expect(observedWorkspace).not.toBe("");
    await expect(stat(observedWorkspace)).rejects.toThrow();
  });

  it("reports the failing scenario and still cleans up", async () => {
    let observedWorkspace = "";
    const registry = new ScenarioRegistry().register({
      name: "fails",
      fixture: "smoke",
      run({ workspace }) {
        observedWorkspace = workspace;
        throw new Error("expected behavior is missing");
      },
    });

    const results = await runScenarios(registry, {
      live: false,
      update: false,
    });

    expect(results[0]).toMatchObject({
      name: "fails",
      ok: false,
      error: "expected behavior is missing",
    });
    await expect(stat(observedWorkspace)).rejects.toThrow();
  });

  it("filters live scenarios and can select one by name", async () => {
    const registry = new ScenarioRegistry()
      .register({
        name: "offline",
        fixture: "smoke",
        run() {},
      })
      .register({
        name: "real-model",
        fixture: "smoke",
        live: true,
        run() {},
      });

    const offline = await runScenarios(registry, {
      live: false,
      update: false,
    });
    expect(offline.map((result) => result.name)).toEqual(["offline"]);

    const live = await runScenarios(registry, { live: true, update: false });
    expect(live.map((result) => result.name)).toEqual(["real-model"]);

    const selected = await runScenarios(registry, {
      live: false,
      update: false,
      scenarioName: "real-model",
    });
    expect(selected.map((result) => result.name)).toEqual(["real-model"]);
  });

  it("sums detailed scenario usage and propagates estimated source", async () => {
    const registry = new ScenarioRegistry().register({
      name: "reports-details",
      fixture: "smoke",
      run({ reportUsage }) {
        reportUsage({
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cacheReadInputTokens: 4,
          source: "provider",
        });
        reportUsage({
          inputTokens: 2,
          outputTokens: 1,
          totalTokens: 3,
          reasoningTokens: 7,
          source: "estimated",
        });
      },
    });

    const results = await runScenarios(registry, {
      live: false,
      update: false,
    });

    expect(results[0]?.usage).toEqual({
      inputTokens: 12,
      outputTokens: 6,
      totalTokens: 18,
      cacheReadInputTokens: 4,
      reasoningTokens: 7,
      source: "estimated",
    });
  });

  it("rejects an unknown scenario name", async () => {
    const registry = new ScenarioRegistry().register({
      name: "offline",
      fixture: "smoke",
      run() {},
    });

    await expect(
      runScenarios(registry, {
        live: false,
        update: false,
        scenarioName: "nope",
      }),
    ).rejects.toThrow(/unknown eval scenario "nope"/i);
  });
});
