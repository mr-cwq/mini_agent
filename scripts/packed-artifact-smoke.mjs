#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const cliDirectory = path.join(repoRoot, "apps", "cli");
const PROMPT_FILES = [
  "compact.md",
  "explore.md",
  "implementer.md",
  "planner.md",
  "reviewer.md",
  "system.md",
];

function step(name, message) {
  console.log(`[${name}] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    stdio: options.capture ? "pipe" : "inherit",
    shell: options.shell ?? false,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = options.capture
      ? `\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
      : "";
    throw new Error(
      `${command} ${args.join(" ")} failed with exit code ${result.status}${detail}`,
    );
  }

  return result;
}

/**
 * Runs a command without blocking the event loop. The mock provider lives in
 * this process, so a synchronous spawn would deadlock the CLI's request.
 */
function runAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(" ")} failed with exit code ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    });
  });
}

function installTarball(prefix, tarball) {
  const args = [
    "install",
    "--prefix",
    prefix,
    tarball,
    "--no-audit",
    "--no-fund",
    "--loglevel",
    "error",
  ];
  const npmCli = path.join(
    path.dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );

  if (existsSync(npmCli)) {
    return run(process.execPath, [npmCli, ...args]);
  }

  if (process.platform === "win32") {
    const command = `npm install --prefix "${prefix}" "${tarball}" --no-audit --no-fund --loglevel error`;
    return run("cmd.exe", ["/d", "/s", "/c", command]);
  }

  return run("npm", args);
}

async function findTarball() {
  const entries = await readdir(cliDirectory);
  const candidates = [];

  for (const name of entries) {
    if (!name.endsWith(".tgz")) {
      continue;
    }
    const info = await stat(path.join(cliDirectory, name));
    candidates.push({ name, mtimeMs: info.mtimeMs });
  }

  if (candidates.length === 0) {
    fail("No tarball found in apps/cli. Run `pnpm --filter mini-agent pack`.");
  }

  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return path.join(cliDirectory, candidates[0].name);
}

async function startMockProvider() {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = (payload) => {
        response.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      chunk({
        id: "mock",
        object: "chat.completion.chunk",
        created: 0,
        model: "mock",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Hello from the mock." },
          },
        ],
      });
      chunk({
        id: "mock",
        object: "chat.completion.chunk",
        created: 0,
        model: "mock",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      });
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    fail("The mock provider did not bind a TCP port.");
  }

  return { server, port: address.port };
}

async function main() {
  const tarball = await findTarball();
  step("tarball", tarball);

  const temporaryRoot = await mkdtemp(
    path.join(tmpdir(), "mini-agent-packed-smoke-"),
  );
  const prefix = path.join(temporaryRoot, "prefix");
  const workspace = path.join(temporaryRoot, "workspace");
  await mkdir(workspace, { recursive: true });
  const mock = await startMockProvider();

  try {
    step("install", "installing the tarball into a clean prefix");
    installTarball(prefix, tarball);

    const packageDirectory = path.join(prefix, "node_modules", "mini-agent");
    const cli = path.join(packageDirectory, "dist", "index.mjs");
    const promptsDirectory = path.join(packageDirectory, "prompts");

    const prompts = await readdir(promptsDirectory);
    for (const name of PROMPT_FILES) {
      if (!prompts.includes(name)) {
        fail(`The installed package is missing prompts/${name}.`);
      }
    }

    const bundle = await readFile(cli, "utf8");
    if (bundle.includes("@mini-agent/")) {
      fail(
        "The CLI bundle still references an internal @mini-agent/* package.",
      );
    }

    step("version", "running --version");
    const version = run(process.execPath, [cli, "--version"], {
      capture: true,
      cwd: temporaryRoot,
    }).stdout.trim();
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      fail(`--version printed an unexpected value: ${JSON.stringify(version)}`);
    }

    step("help", "running --help");
    const help = run(process.execPath, [cli, "--help"], {
      capture: true,
      cwd: temporaryRoot,
    }).stdout;
    for (const expected of [
      "--permission-mode",
      "--output-format",
      "restore",
    ]) {
      if (!help.includes(expected)) {
        fail(`--help does not mention ${expected}.`);
      }
    }

    step("run", "running a headless prompt against the local mock provider");
    const result = await runAsync(
      process.execPath,
      [
        cli,
        "-p",
        "Say hello",
        "--permission-mode",
        "plan",
        "--output-format",
        "json",
      ],
      {
        cwd: workspace,
        env: {
          MINI_AGENT_BASE_URL: `http://127.0.0.1:${mock.port}/v1`,
          MINI_AGENT_MODEL: "mock",
          MINI_AGENT_API_KEY_ENV: "MOCK_KEY",
          MOCK_KEY: "test",
        },
      },
    );

    const parsed = JSON.parse(result.stdout);
    if (parsed.reason !== "completed") {
      fail(`The headless run finished with reason "${parsed.reason}".`);
    }
    if (parsed.text !== "Hello from the mock.") {
      fail(`The headless run returned unexpected text: ${parsed.text}`);
    }

    step("session", "checking the session record");
    const sessionDirectory = path.join(workspace, ".mini-agent", "sessions");
    const sessionFiles = (await readdir(sessionDirectory)).filter((name) =>
      name.endsWith(".jsonl"),
    );
    if (sessionFiles.length !== 1) {
      fail(`Expected one session file, found ${sessionFiles.length}.`);
    }

    const records = (
      await readFile(path.join(sessionDirectory, sessionFiles[0]), "utf8")
    )
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
    const types = records.map((record) => record.type);
    for (const expected of [
      "session_start",
      "run_start",
      "message",
      "run_end",
    ]) {
      if (!types.includes(expected)) {
        fail(`The session record is missing ${expected}.`);
      }
    }

    console.log("\npacked artifact smoke passed");
  } finally {
    mock.server.closeAllConnections?.();
    await new Promise((resolve) => mock.server.close(resolve));
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(
    `packed artifact smoke failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
