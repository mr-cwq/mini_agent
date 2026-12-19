import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const CLI_PATH = path.join(REPO_ROOT, "apps", "cli", "dist", "index.mjs");
const EXPLORE_MARKER = "CRASH_NODE_PROBE";
const IMPLEMENTER_MARKER = "CRASH_APPLY_PROMPT";
const BULK_FILE_COUNT = 500;
const MOCK_MODEL = "mock-model";
const MOCK_API_KEY_ENV = "MOCK_KEY";
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

interface PlanNode {
  id: string;
  type: "explore" | "implementer";
  prompt: string;
  dependsOn: string[];
}

interface ToolCallSpec {
  id: string;
  name: string;
  arguments: unknown;
}

interface SessionRecord {
  type?: unknown;
  planId?: unknown;
  nodeId?: unknown;
  attempt?: unknown;
  status?: unknown;
  [key: string]: unknown;
}

interface MockProvider {
  port: number;
  hasExploreRequest(): boolean;
  setHangExplore(value: boolean): void;
  close(): Promise<void>;
}

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface RunningCli {
  child: ChildProcess;
  exit: Promise<CliResult>;
  stdout(): string;
  stderr(): string;
}

class SessionWatcher {
  readonly records: SessionRecord[] = [];
  private offset = 0;
  private pending = "";

  constructor(readonly filePath: string) {}

  /** Reads and parses only newly appended bytes; partial lines stay buffered. */
  async poll(): Promise<void> {
    const info = await stat(this.filePath);
    if (info.size <= this.offset) {
      return;
    }
    const length = info.size - this.offset;
    const buffer = Buffer.alloc(length);
    const handle = await open(this.filePath, "r");
    try {
      await handle.read(buffer, 0, length, this.offset);
    } finally {
      await handle.close();
    }
    this.offset = info.size;
    this.pending += buffer.toString("utf8");
    let newline = this.pending.indexOf("\n");
    while (newline !== -1) {
      const line = this.pending.slice(0, newline).trim();
      this.pending = this.pending.slice(newline + 1);
      if (line !== "") {
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed === "object" && parsed !== null) {
            this.records.push(parsed as SessionRecord);
          }
        } catch {
          // A partial or malformed record cannot satisfy a wait condition.
        }
      }
      newline = this.pending.indexOf("\n");
    }
  }
}

let root: string;
let workspace: string;
let homeDirectory: string;
let sessionDirectory: string;
let lockPath: string;
let activeChild: ChildProcess | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-crash-"));
  workspace = path.join(root, "workspace");
  homeDirectory = path.join(root, "home");
  sessionDirectory = path.join(workspace, ".mini-agent", "sessions");
  lockPath = path.join(workspace, ".mini-agent", "run.lock");
  await mkdir(workspace, { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  initGitRepo(workspace);
  activeChild = undefined;
});

afterEach(async () => {
  if (
    activeChild !== undefined &&
    activeChild.exitCode === null &&
    activeChild.signalCode === null
  ) {
    activeChild.kill("SIGKILL");
  }
  activeChild = undefined;
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
});

function initGitRepo(target: string): void {
  git(target, ["init", "-q"]);
  git(target, ["config", "user.email", "test@example.com"]);
  git(target, ["config", "user.name", "Test User"]);
  const file = path.join(target, "src", "app.txt");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "base\n", "utf8");
  git(target, ["add", "-A"]);
  git(target, ["commit", "-qm", "initial"]);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trimEnd();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  label: string,
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    await sleep(5);
  }
}

async function findSessionFile(): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(sessionDirectory);
  } catch {
    return undefined;
  }
  const file = names.filter((name) => name.endsWith(".jsonl")).sort()[0];
  return file === undefined ? undefined : path.join(sessionDirectory, file);
}

async function createSessionWatcher(): Promise<SessionWatcher> {
  const filePath = await waitFor("the session file", findSessionFile, 15_000);
  return new SessionWatcher(filePath);
}

async function waitForRecord(
  watcher: SessionWatcher,
  predicate: (record: SessionRecord) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<SessionRecord> {
  return waitFor(
    label,
    async () => {
      await watcher.poll();
      return watcher.records.find(predicate);
    },
    timeoutMs,
  );
}

function planIdFrom(records: readonly SessionRecord[]): string {
  const plan = records.find((record) => record.type === "plan_started");
  if (plan === undefined || typeof plan.planId !== "string") {
    throw new Error("Session has no plan_started record with a planId.");
  }
  return plan.planId;
}

function createCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("MINI_AGENT_") ||
      key === "HTTP_PROXY" ||
      key === "HTTPS_PROXY" ||
      key === "ALL_PROXY"
    ) {
      continue;
    }
    env[key] = value;
  }
  env[MOCK_API_KEY_ENV] = "test";
  env.HOME = homeDirectory;
  env.USERPROFILE = homeDirectory;
  env.XDG_CONFIG_HOME = path.join(homeDirectory, ".config");
  env.NO_PROXY = "127.0.0.1,localhost";
  env.NO_COLOR = "1";
  return env;
}

function startCli(args: string[]): RunningCli {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    cwd: workspace,
    env: createCliEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  activeChild = child;
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exit = new Promise<CliResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
  return {
    child,
    exit,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

async function runCli(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  const running = startCli(args);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      running.exit,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try {
            running.child.kill("SIGKILL");
          } catch {
            // The process may already have exited.
          }
          reject(
            new Error(
              `CLI timed out after ${timeoutMs}ms: ${args.join(" ")}\nstderr:\n${running.stderr()}`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (running.child.exitCode === null && running.child.signalCode === null) {
      running.child.kill("SIGKILL");
    }
    if (activeChild === running.child) {
      activeChild = undefined;
    }
  }
}

async function killCli(running: RunningCli): Promise<CliResult> {
  const { child } = running;
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      child.kill();
    }
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      running.exit,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("The killed CLI process did not exit."));
        }, 10_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (activeChild === child) {
      activeChild = undefined;
    }
  }
}

async function writeWorkspaceConfig(port: number): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    `${JSON.stringify(
      {
        models: {
          main: {
            provider: "openai-compatible",
            baseURL: `http://127.0.0.1:${port}/v1`,
            model: MOCK_MODEL,
            apiKeyEnv: MOCK_API_KEY_ENV,
          },
        },
        roles: {
          orchestrator: "main",
          subagent: "main",
          compact: "main",
        },
        permissions: "auto",
        maxSteps: 20,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function writeSse(
  response: ServerResponse,
  chunk: Record<string, unknown>,
): void {
  response.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function sendToolCalls(
  response: ServerResponse,
  calls: readonly ToolCallSpec[],
): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  let offset = 0;
  while (offset < calls.length) {
    const batch = calls.slice(offset, offset + 100);
    writeSse(response, {
      id: "mock",
      object: "chat.completion.chunk",
      created: 0,
      model: MOCK_MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: batch.map((call, index) => ({
              index: offset + index,
              id: call.id,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
            })),
          },
          finish_reason: null,
        },
      ],
    });
    offset += batch.length;
  }
  writeSse(response, {
    id: "mock",
    object: "chat.completion.chunk",
    created: 0,
    model: MOCK_MODEL,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: USAGE,
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

function sendText(response: ServerResponse, text: string): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  writeSse(response, {
    id: "mock",
    object: "chat.completion.chunk",
    created: 0,
    model: MOCK_MODEL,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: text },
        finish_reason: null,
      },
    ],
  });
  writeSse(response, {
    id: "mock",
    object: "chat.completion.chunk",
    created: 0,
    model: MOCK_MODEL,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: USAGE,
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

function bulkWriteCalls(): ToolCallSpec[] {
  const calls: ToolCallSpec[] = [];
  for (let index = 0; index < BULK_FILE_COUNT; index += 1) {
    const file = `bulk/file-${String(index).padStart(4, "0")}.txt`;
    calls.push({
      id: `call_write_${index}`,
      name: "write_file",
      arguments: { path: file, content: `bulk file ${index}\n` },
    });
  }
  return calls;
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      raw += chunk;
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    request.on("error", reject);
  });
}

async function startMockProvider(
  plan: readonly PlanNode[],
): Promise<MockProvider> {
  let hangExplore = true;
  let exploreRequested = false;
  const server: Server = createServer((request, response) => {
    void (async () => {
      let body: unknown;
      try {
        body = await readJsonBody(request);
      } catch {
        response.writeHead(400).end();
        return;
      }
      const parsed = (body ?? {}) as {
        tools?: Array<{ function?: { name?: unknown } }>;
        messages?: Array<{ role?: unknown; content?: unknown }>;
      };
      const tools = (parsed.tools ?? [])
        .map((tool) => tool.function?.name)
        .filter((name): name is string => typeof name === "string");
      const messages = parsed.messages ?? [];
      const transcript = JSON.stringify(messages);
      const hasToolResult = messages.some((message) => message.role === "tool");

      if (tools.includes("task_plan")) {
        if (hasToolResult) {
          sendText(response, "Parent synthesis complete.");
        } else {
          sendToolCalls(response, [
            {
              id: "call_plan",
              name: "task_plan",
              arguments: { protocolVersion: 1, nodes: plan },
            },
          ]);
        }
        return;
      }

      if (transcript.includes(EXPLORE_MARKER)) {
        exploreRequested = true;
        if (hangExplore) {
          // Leave the response open: the child provider request is hung so the
          // test can kill the CLI at a deterministic mid-node point.
          return;
        }
        sendToolCalls(response, [
          {
            id: "call_submit_probe",
            name: "submit_result",
            arguments: {
              summary: "probe complete",
              findings: ["probe finding"],
            },
          },
        ]);
        return;
      }

      if (transcript.includes(IMPLEMENTER_MARKER)) {
        if (!hasToolResult) {
          sendToolCalls(response, bulkWriteCalls());
          return;
        }
        sendToolCalls(response, [
          {
            id: "call_submit_edit",
            name: "submit_result",
            arguments: {
              summary: "bulk edit complete",
              findings: ["wrote bulk files"],
              files_touched: ["bulk/file-0000.txt"],
            },
          },
        ]);
        return;
      }

      sendText(response, "unexpected mock request");
    })().catch(() => {
      if (!response.writableEnded) {
        response.writeHead(500).end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Mock provider did not bind a TCP port.");
  }

  return {
    port: address.port,
    hasExploreRequest: () => exploreRequested,
    setHangExplore(value: boolean) {
      hangExplore = value;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function assertBuiltCliExists(): void {
  if (!existsSync(CLI_PATH)) {
    throw new Error(
      `Missing built CLI at ${CLI_PATH}. Run \`pnpm build\` before \`pnpm test:crash\`.`,
    );
  }
}

function graphShow(planId: string, sessionPath: string) {
  return runCli([
    "graph",
    "show",
    planId,
    "--session",
    sessionPath,
    "--output-format",
    "json",
  ]);
}

function graphResume(planId: string, sessionPath: string) {
  return runCli([
    "graph",
    "resume",
    planId,
    "--session",
    sessionPath,
    "--output-format",
    "json",
  ]);
}

interface ShownGraph {
  resumable?: boolean;
  liveRun?: unknown;
  result?: {
    status?: string;
    nodes?: Array<{
      id?: string;
      status?: string;
      apply?: { status?: string };
      attempt?: number;
    }>;
  };
}

describe("real subprocess crash/restart", () => {
  it("kills the CLI mid-node and resumes only the interrupted node", async () => {
    assertBuiltCliExists();
    const plan: PlanNode[] = [
      {
        id: "probe",
        type: "explore",
        prompt: EXPLORE_MARKER,
        dependsOn: [],
      },
    ];
    const mock = await startMockProvider(plan);
    try {
      await writeWorkspaceConfig(mock.port);
      const running = startCli([
        "-p",
        "Run the crash scenario.",
        "--permission-mode",
        "auto",
        "--output-format",
        "json",
      ]);
      const watcher = await createSessionWatcher();
      await waitForRecord(
        watcher,
        (record) => record.type === "plan_started",
        "plan_started",
      );
      await waitFor("node_started and the hung provider request", async () => {
        await watcher.poll();
        if (running.child.exitCode !== null) {
          throw new Error(
            `CLI exited before the crash point.\nstderr:\n${running.stderr()}`,
          );
        }
        const started = watcher.records.some(
          (record) =>
            record.type === "node_started" && record.nodeId === "probe",
        );
        return started && mock.hasExploreRequest() ? true : undefined;
      });
      const planId = planIdFrom(watcher.records);

      const killed = await killCli(running);
      expect(killed.code).not.toBe(0);
      const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
        pid?: unknown;
      };
      expect(lock.pid).toBe(running.child.pid);
      expect(isProcessAlive(running.child.pid ?? -1)).toBe(false);

      expect(
        watcher.records.some((record) => record.type === "node_finished"),
      ).toBe(false);
      expect(
        watcher.records.some((record) => record.type === "graph_finished"),
      ).toBe(false);

      const shown = await graphShow(planId, watcher.filePath);
      expect(shown.code, shown.stderr).toBe(0);
      const shownGraph = JSON.parse(shown.stdout) as ShownGraph;
      expect(shownGraph.liveRun).toBeUndefined();
      expect(shownGraph.resumable).toBe(true);
      expect(shownGraph.result?.status).toBe("interrupted");
      expect(shownGraph.result?.nodes?.[0]).toMatchObject({
        id: "probe",
        status: "interrupted",
      });

      mock.setHangExplore(false);
      const resume = await graphResume(planId, watcher.filePath);
      expect(resume.code, resume.stderr).toBe(0);
      const resumed = JSON.parse(resume.stdout) as ShownGraph["result"];
      expect(resumed?.status).toBe("completed");
      expect(resumed?.nodes?.[0]).toMatchObject({
        id: "probe",
        status: "completed",
      });

      await waitForRecord(
        watcher,
        (record) =>
          record.type === "graph_finished" &&
          record.status === "completed" &&
          record.planId === planId,
        "completed graph_finished",
      );
      expect(
        watcher.records.some(
          (record) =>
            record.type === "graph_resumed" && record.planId === planId,
        ),
      ).toBe(true);
      expect(
        watcher.records.some(
          (record) =>
            record.type === "node_started" &&
            record.nodeId === "probe" &&
            record.attempt === 2,
        ),
      ).toBe(true);
      expect(existsSync(lockPath)).toBe(false);

      const finalShown = await graphShow(planId, watcher.filePath);
      expect(finalShown.code, finalShown.stderr).toBe(0);
      expect((JSON.parse(finalShown.stdout) as ShownGraph).result?.status).toBe(
        "completed",
      );
    } finally {
      await mock.close();
    }
  }, 120_000);

  it("kills the CLI mid-apply and resumes apply recovery without a false completion", async () => {
    assertBuiltCliExists();
    const plan: PlanNode[] = [
      {
        id: "edit",
        type: "implementer",
        prompt: IMPLEMENTER_MARKER,
        dependsOn: [],
      },
    ];
    const mock = await startMockProvider(plan);
    try {
      await writeWorkspaceConfig(mock.port);
      const running = startCli([
        "-p",
        "Run the crash scenario.",
        "--permission-mode",
        "auto",
        "--output-format",
        "json",
      ]);
      const watcher = await createSessionWatcher();
      await waitForRecord(
        watcher,
        (record) => record.type === "plan_started",
        "plan_started",
      );
      await waitForRecord(
        watcher,
        (record) =>
          record.type === "node_finished" &&
          record.nodeId === "edit" &&
          record.status === "completed",
        "implementer node_finished",
        60_000,
      );
      const planId = planIdFrom(watcher.records);

      const started = Date.now();
      let killedAtApplyPrepared = false;
      for (;;) {
        await watcher.poll();
        if (
          running.child.exitCode !== null ||
          running.child.signalCode !== null
        ) {
          throw new Error(
            `CLI exited before the apply crash point.\nstderr:\n${running.stderr()}`,
          );
        }
        if (
          watcher.records.some(
            (record) =>
              record.type === "apply_prepared" && record.nodeId === "edit",
          )
        ) {
          try {
            running.child.kill("SIGKILL");
          } catch {
            running.child.kill();
          }
          killedAtApplyPrepared = true;
          break;
        }
        if (
          watcher.records.some((record) => record.type === "graph_finished")
        ) {
          throw new Error("Graph finalized before the CLI could be killed.");
        }
        if (Date.now() - started > 30_000) {
          throw new Error("Timed out waiting for apply_prepared.");
        }
        await sleep(2);
      }
      expect(killedAtApplyPrepared).toBe(true);
      const killed = await killCli(running);
      expect(killed.code).not.toBe(0);
      activeChild = undefined;

      // Drain any final bytes written before the process ended.
      await watcher.poll();
      expect(
        watcher.records.some(
          (record) =>
            record.type === "apply_started" && record.nodeId === "edit",
        ),
      ).toBe(true);
      expect(
        watcher.records.some(
          (record) =>
            record.type === "apply_prepared" && record.nodeId === "edit",
        ),
      ).toBe(true);
      expect(
        watcher.records.some((record) => record.type === "graph_finished"),
      ).toBe(false);

      const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
        pid?: unknown;
      };
      expect(lock.pid).toBe(running.child.pid);
      expect(isProcessAlive(running.child.pid ?? -1)).toBe(false);

      const shown = await graphShow(planId, watcher.filePath);
      expect(shown.code, shown.stderr).toBe(0);
      const shownGraph = JSON.parse(shown.stdout) as ShownGraph;
      expect(shownGraph.liveRun).toBeUndefined();
      expect(shownGraph.resumable).toBe(true);
      expect(shownGraph.result?.status).toBe("interrupted");
      expect(shownGraph.result?.nodes?.[0]).toMatchObject({
        id: "edit",
        status: "completed",
        apply: { status: "pending" },
      });

      const resume = await graphResume(planId, watcher.filePath);
      expect(resume.code, resume.stderr).toBe(0);
      const resumed = JSON.parse(resume.stdout) as ShownGraph["result"];
      expect(resumed?.status).toBe("completed");
      expect(resumed?.nodes?.[0]).toMatchObject({
        id: "edit",
        status: "completed",
        apply: { status: "applied" },
      });

      await waitForRecord(
        watcher,
        (record) =>
          record.type === "graph_finished" &&
          record.status === "completed" &&
          record.planId === planId,
        "completed graph_finished",
      );
      expect(
        watcher.records.some(
          (record) =>
            record.type === "apply_recovered" && record.nodeId === "edit",
        ),
      ).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
      await expect(
        readFile(path.join(workspace, "bulk", "file-0000.txt"), "utf8"),
      ).resolves.toMatch(/^bulk file 0\r?\n$/);
      const files = await readdir(path.join(workspace, "bulk"));
      expect(files.filter((name) => name.endsWith(".txt")).length).toBe(
        BULK_FILE_COUNT,
      );

      const finalShown = await graphShow(planId, watcher.filePath);
      expect(finalShown.code, finalShown.stderr).toBe(0);
      expect((JSON.parse(finalShown.stdout) as ShownGraph).result?.status).toBe(
        "completed",
      );
    } finally {
      await mock.close();
    }
  }, 120_000);
});
