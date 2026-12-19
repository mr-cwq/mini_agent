import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  LLMProvider,
  ProviderEvent,
  ProviderRequest,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { loadFixture } from "../fixture.ts";
import {
  errorTurn,
  scriptedProvider,
  textTurn,
  toolTurn,
} from "../provider.ts";
import { createRegistry } from "./index.ts";
import {
  executeLiveGraph,
  LIVE_GRAPH_GREETING,
  LIVE_GRAPH_PLAN,
  SanitizingLiveProvider,
  ScriptedPlanParentProvider,
} from "./live-graph.ts";

const EMPTY_REQUEST: ProviderRequest = {
  model: "test-model",
  messages: [],
  tools: [],
};

async function collect(
  provider: LLMProvider,
  request: ProviderRequest = EMPTY_REQUEST,
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream(request)) {
    events.push(event);
  }
  return events;
}

function createFakeLiveProvider(): LLMProvider {
  const routes = {
    parent: scriptedProvider(textTurn("The live graph completed.")),
    alpha: scriptedProvider(
      toolTurn("read_file", { path: "docs/alpha.md" }, "call_read_alpha"),
      toolTurn(
        "submit_result",
        {
          summary: "Alpha reports ALPHA_MARKER.",
          findings: ["docs/alpha.md contains ALPHA_MARKER."],
          files_touched: ["docs/alpha.md"],
        },
        "call_submit_alpha",
      ),
    ),
    beta: scriptedProvider(
      toolTurn("read_file", { path: "docs/beta.md" }, "call_read_beta"),
      toolTurn(
        "submit_result",
        {
          summary: "Beta reports BETA_MARKER.",
          findings: ["docs/beta.md contains BETA_MARKER."],
          files_touched: ["docs/beta.md"],
        },
        "call_submit_beta",
      ),
    ),
    implementer: scriptedProvider(
      toolTurn(
        "write_file",
        {
          path: "src/greeting.ts",
          content: `export const greeting = "${LIVE_GRAPH_GREETING}";\n`,
        },
        "call_write_greeting",
      ),
      toolTurn(
        "submit_result",
        {
          summary: "Updated the greeting.",
          findings: ["Wrote the target greeting."],
          files_touched: ["src/greeting.ts"],
        },
        "call_submit_implementer",
      ),
    ),
    reviewer: scriptedProvider(
      toolTurn(
        "read_file",
        { path: "src/greeting.ts" },
        "call_read_landed_greeting",
      ),
      toolTurn(
        "submit_result",
        {
          summary: "The landed greeting matches the target.",
          findings: ["src/greeting.ts has the target greeting."],
          files_touched: ["src/greeting.ts"],
        },
        "call_submit_reviewer",
      ),
    ),
  };

  function route(request: ProviderRequest) {
    const toolNames = new Set(request.tools.map((tool) => tool.name));
    if (toolNames.has("task_plan")) {
      return routes.parent;
    }
    if (toolNames.has("write_file")) {
      return routes.implementer;
    }
    const content = `${request.system ?? ""}\n${JSON.stringify(request.messages)}`;
    if (content.includes("Review the landed src/greeting.ts")) {
      return routes.reviewer;
    }
    if (content.includes("docs/alpha.md")) {
      return routes.alpha;
    }
    if (content.includes("docs/beta.md")) {
      return routes.beta;
    }
    throw new Error("No fake live-graph route matched the request.");
  }

  return {
    name: "fake-live-graph",
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      yield* route(request).stream(request);
    },
  };
}

describe("live-graph eval scenario", () => {
  it("defines the fixed EVAL-02 plan", () => {
    expect(LIVE_GRAPH_PLAN.protocolVersion).toBe(1);
    expect(
      LIVE_GRAPH_PLAN.nodes.map(({ id, type, dependsOn }) => ({
        id,
        type,
        dependsOn,
      })),
    ).toEqual([
      { id: "explore-a", type: "explore", dependsOn: [] },
      { id: "explore-b", type: "explore", dependsOn: [] },
      { id: "implementer-c", type: "implementer", dependsOn: ["explore-a"] },
      { id: "reviewer-d", type: "reviewer", dependsOn: ["implementer-c"] },
    ]);
    for (const node of LIVE_GRAPH_PLAN.nodes) {
      expect(node.prompt.length).toBeGreaterThan(0);
    }
    expect(LIVE_GRAPH_PLAN.nodes[2]?.prompt).toContain(LIVE_GRAPH_GREETING);
    expect(LIVE_GRAPH_PLAN.nodes[3]?.prompt).toContain(LIVE_GRAPH_GREETING);
  });

  it("scripts the parent task_plan call and delegates final synthesis", async () => {
    const liveRequests: ProviderRequest[] = [];
    const live: LLMProvider = {
      name: "fake-live",
      async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
        liveRequests.push(request);
        yield { type: "text_delta", text: "Graph complete." };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const parent = new ScriptedPlanParentProvider(live);

    const first = await collect(parent);
    expect(liveRequests).toHaveLength(0);
    expect(parent.liveCalls).toBe(0);
    const toolEnd = first.find(
      (event): event is Extract<ProviderEvent, { type: "tool_call_end" }> =>
        event.type === "tool_call_end",
    );
    expect(toolEnd).toMatchObject({
      type: "tool_call_end",
      id: "call_live_graph_plan",
      name: "task_plan",
    });
    expect(JSON.parse(toolEnd?.arguments ?? "null")).toEqual(LIVE_GRAPH_PLAN);

    const second = await collect(parent);
    expect(parent.liveCalls).toBe(1);
    expect(liveRequests).toHaveLength(1);
    expect(second).toEqual([
      { type: "text_delta", text: "Graph complete." },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("sanitizes provider errors without exposing upstream response bodies", async () => {
    const provider = new SanitizingLiveProvider(
      scriptedProvider(
        errorTurn(
          "Provider returned 500: SECRET_UPSTREAM_BODY at https://example.test",
          { status: 500 },
        ),
      ),
    );

    const error = await collect(provider).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain("Live provider request failed (HTTP 500)");
    expect(message).not.toContain("SECRET_UPSTREAM_BODY");
    expect(message).not.toContain("https://example.test");
  });

  it("runs the fixed plan end to end with a scripted provider", async () => {
    const fixture = await loadFixture("live-graph");
    try {
      const reported: Array<{
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
      }> = [];
      await executeLiveGraph(
        {
          workspace: fixture.workspace,
          fixturePath: fixture.fixturePath,
          update: false,
          reportUsage: (usage) => reported.push(usage),
        },
        {
          apiKeyEnv: "TEST_LIVE_KEY",
          apiKey: "test-key",
          baseURL: "http://127.0.0.1:1",
          model: "fake-model",
        },
        createFakeLiveProvider(),
      );

      expect(reported).toHaveLength(1);
      expect(reported[0]?.totalTokens ?? 0).toBeGreaterThan(0);
      const greeting = await readFile(
        path.join(fixture.workspace, "src", "greeting.ts"),
        "utf8",
      );
      expect(greeting).toContain(`"${LIVE_GRAPH_GREETING}"`);
    } finally {
      await fixture.cleanup();
    }
  });

  it("is live-only and skips with a missing credential", async () => {
    const registry = createRegistry();
    expect(registry.get("live-graph").live).toBe(true);
    expect(
      registry.list({ live: false }).map((entry) => entry.name),
    ).not.toContain("live-graph");
    expect(registry.list({ live: true }).map((entry) => entry.name)).toContain(
      "live-graph",
    );

    const refused: string[] = [];
    const refusedCode = await runCli(["--scenario", "live-graph"], {
      env: {},
      log: (line) => refused.push(line),
    });
    expect(refusedCode).toBe(1);
    expect(refused.join("\n")).toMatch(/live scenario.*--live/i);

    const skipped: string[] = [];
    const skippedCode = await runCli(["--live", "--scenario", "live-graph"], {
      env: {},
      log: (line) => skipped.push(line),
    });
    expect(skippedCode).toBe(0);
    expect(skipped.join("\n")).toContain("Live eval skipped");
    expect(skipped.join("\n")).toContain("MINI_AGENT_API_KEY");
  });

  it("provides two read areas and one editable file in the fixture", async () => {
    const fixture = await loadFixture("live-graph");
    try {
      const alpha = await readFile(
        path.join(fixture.workspace, "docs", "alpha.md"),
        "utf8",
      );
      const beta = await readFile(
        path.join(fixture.workspace, "docs", "beta.md"),
        "utf8",
      );
      const greeting = await readFile(
        path.join(fixture.workspace, "src", "greeting.ts"),
        "utf8",
      );

      expect(alpha).toContain("ALPHA_MARKER");
      expect(beta).toContain("BETA_MARKER");
      expect(greeting).toContain("live graph fixture");
      expect(greeting).not.toMatch(
        new RegExp(`greeting\\s*=\\s*["']${LIVE_GRAPH_GREETING}["']`),
      );
    } finally {
      await fixture.cleanup();
    }
  });
});
