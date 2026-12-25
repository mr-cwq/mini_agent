import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  type ProviderBatchJob,
  type ProviderBatchResult,
  type ProviderBatchResultRef,
  type ProviderBatchResults,
  ProviderError,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  type ProviderAdapterDefinition,
  type ProviderAdapterOperationContext,
  type ProviderCredentialService,
  type ProviderCredentialSource,
} from "@mini-agent/providers";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
  PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
  providerBatchDownloadCommand,
  serializeProviderBatchResults,
} from "./provider-batch.js";
import { renderProviderBatchDownloadText } from "./provider-batch-text.js";
import {
  createProviderCliContext,
  PROVIDER_CLI_EXIT_CODES,
} from "./provider-cli.js";
import { createNodeProviderCliFilePort } from "./provider-cli-files.js";
import {
  ProviderCliExitSignal,
  registerProviderCommands,
} from "./provider-command.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;
let originalExitCode: typeof process.exitCode;

const SECRET = "download-secret-value-42";
const PROMPT_BODY = "PROMPT-BODY-SHOULD-NOT-LEAK";
const CREATED_MS = Date.parse("2024-09-24T22:52:51.336Z");

beforeEach(async () => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-download-"));
  projectConfigPath = path.join(root, ".mini-agent", "config.json");
  globalConfigPath = path.join(root, "global-config.json");
});

afterEach(async () => {
  process.exitCode = originalExitCode;
  await rm(root, { recursive: true, force: true });
});

function batchCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.batch = true;
  capabilities.inputModalities.text = true;
  return capabilities;
}

function sampleJob(
  overrides: Partial<ProviderBatchJob> = {},
): ProviderBatchJob {
  return {
    id: "batch-1",
    status: "completed",
    createdAt: CREATED_MS,
    requestCounts: { total: 2, completed: 2, failed: 0 },
    ...overrides,
  };
}

function successResult(customId: string, text: string): ProviderBatchResult {
  return {
    customId,
    status: "succeeded",
    response: {
      text,
      toolCalls: [],
      finishReason: "stop",
    },
  };
}

function errorResult(customId: string, message: string): ProviderBatchResult {
  return {
    customId,
    status: "error",
    error: { code: "item_failed", message },
  };
}

function expectedJsonl(results: readonly ProviderBatchResult[]): string {
  return results.map((result) => `${JSON.stringify(result)}\n`).join("");
}

interface DownloadAdapterFields {
  readonly tag?: string;
}

interface DownloadAdapterCalls {
  readonly get: Array<{
    readonly batchId: string;
    readonly model: string;
  }>;
  readonly download: Array<{
    readonly model: string;
    readonly ref: ProviderBatchResultRef;
  }>;
}

interface DownloadAdapterHandlers {
  readonly capabilities?: CapabilityDescriptor;
  readonly getBatch?: (
    context: ProviderAdapterOperationContext<DownloadAdapterFields>,
    batchId: string,
  ) => Promise<ProviderBatchJob>;
  readonly downloadBatchResults?: (
    context: ProviderAdapterOperationContext<DownloadAdapterFields>,
    resultRef: ProviderBatchResultRef,
  ) => Promise<ProviderBatchResults>;
}

function createDownloadAdapter(handlers: DownloadAdapterHandlers = {}): {
  adapter: ProviderAdapterDefinition<DownloadAdapterFields>;
  calls: DownloadAdapterCalls;
} {
  const capabilities = handlers.capabilities ?? batchCapabilities();
  const calls: DownloadAdapterCalls = { get: [], download: [] };
  const adapter: ProviderAdapterDefinition<DownloadAdapterFields> = {
    id: "custom.download",
    defaultCredentialEnv: "DOWNLOAD_KEY",
    defaultCapabilities: capabilities,
    validateFields(raw, context) {
      const issues = Object.keys(raw).map((key) => ({
        path: `${context.path}.${key}`,
        message: `Unknown field "${key}".`,
      }));
      if (issues.length > 0) {
        return { ok: false, issues };
      }
      return { ok: true, value: {} };
    },
    resolveAuth(auth, context) {
      if (auth !== undefined) {
        return {
          ok: false,
          issues: [
            {
              path: `${context.path}.auth`,
              message: "Custom download adapter accepts omitted auth only.",
            },
          ],
        };
      }
      return {
        ok: true,
        value: {
          id: "bearer" as const,
          headerName: "authorization",
          reservedHeaders: ["authorization"],
          createHeaders: (credential: string) => ({
            authorization: `Bearer ${credential}`,
          }),
        },
      };
    },
    validateEndpoint(baseURL) {
      return { ok: true, value: baseURL.normalized };
    },
    createProvider() {
      return {
        name: "custom.download",
        capabilities,
        async *stream() {
          yield { type: "done" as const, finishReason: "stop" as const };
        },
      };
    },
    async getBatch(context, batchId) {
      calls.get.push({ batchId, model: context.model });
      if (handlers.getBatch !== undefined) {
        return handlers.getBatch(context, batchId);
      }
      return sampleJob({ id: batchId });
    },
    async downloadBatchResults(context, resultRef) {
      calls.download.push({ model: context.model, ref: resultRef });
      if (handlers.downloadBatchResults !== undefined) {
        return handlers.downloadBatchResults(context, resultRef);
      }
      return { results: [successResult("req-1", "hello")] };
    },
  };
  return { adapter, calls };
}

function testCredentials(
  env: Record<string, string | undefined>,
): ProviderCredentialService {
  const envVarFor = (connection: {
    readonly apiKeyEnv: string;
  }): string | undefined =>
    env[connection.apiKeyEnv] !== undefined ? connection.apiKeyEnv : undefined;
  return {
    async resolve(connectionName, connection) {
      const envVar = envVarFor(connection);
      if (envVar === undefined) {
        throw new ProviderError(
          `No credential configured for provider connection "${connectionName}".`,
          { category: "credential" },
        );
      }
      return env[envVar] as string;
    },
    async resolveWithSource(connectionName, connection) {
      const envVar = envVarFor(connection);
      const value = await this.resolve(connectionName, connection);
      const source: ProviderCredentialSource = {
        kind: "env",
        envVar: envVar as string,
      };
      return { value, source };
    },
    async status(_connectionName, connection) {
      const envVar = envVarFor(connection);
      return envVar === undefined
        ? { source: "none" as const, keychain: "missing" as const }
        : { source: "env" as const, envVar };
    },
    async set() {
      return undefined;
    },
    async delete() {
      return "absent" as const;
    },
  };
}

async function writeProjectConfig(): Promise<void> {
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(
      {
        providers: {
          primary: {
            adapter: "custom.download",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "DOWNLOAD_KEY",
          },
        },
        models: {
          main: { connection: "primary", model: "main-model" },
          batch: { connection: "primary", model: "batch-model" },
          "no-batch": {
            connection: "primary",
            model: "batch-model",
            capabilityOverrides: { batch: false },
          },
        },
        roles: {
          orchestrator: { candidates: ["main"] },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

interface CaptureOptions {
  readonly adapter?: ProviderAdapterDefinition<DownloadAdapterFields>;
  readonly env?: Record<string, string | undefined>;
  readonly credentials?: ProviderCredentialService;
  readonly fetch?: typeof fetch;
  readonly files?: ReturnType<typeof createNodeProviderCliFilePort>;
  readonly signal?: AbortSignal;
}

function captureProgram(options: CaptureOptions = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? { DOWNLOAD_KEY: SECRET };
  const registry = createDefaultProviderRegistry();
  if (options.adapter !== undefined) {
    registry.register(options.adapter);
  }
  const credentials = options.credentials ?? testCredentials(env);
  const program = new Command()
    .name("mini-agent")
    .option("--output-format <format>", "text | json", "text");
  registerProviderCommands(program, {
    contextFactory: (defaults) =>
      createProviderCliContext({
        ...defaults,
        cwd: root,
        env,
        configPaths: { globalConfigPath, projectConfigPath },
        registry,
        credentials,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.files !== undefined ? { files: options.files } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        io: {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
        },
      }),
  });
  return {
    program,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

async function parseCli(
  program: Command,
  args: readonly string[],
): Promise<unknown> {
  try {
    await program.parseAsync(["node", "mini-agent", ...args]);
    return undefined;
  } catch (error) {
    return error;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readManifest(
  destination: string,
): Promise<Record<string, unknown>> {
  const text = await readFile(
    path.join(destination, PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME),
    "utf8",
  );
  return JSON.parse(text) as Record<string, unknown>;
}

function downloadArgs(
  destination: string,
  extra: readonly string[] = [],
): readonly string[] {
  return [
    "provider",
    "batch",
    "download",
    "batch-1",
    "--model",
    "batch",
    "--destination",
    destination,
    ...extra,
  ];
}

describe("provider batch CLI download result references", () => {
  it("uses the job output file by default and never fetches provider URLs", async () => {
    await writeProjectConfig();
    const results = [
      successResult("req-1", "first"),
      errorResult("req-2", "second failed"),
    ];
    const fetchStub = vi.fn(async () => {
      throw new Error("network forbidden");
    });
    const { adapter, calls } = createDownloadAdapter({
      getBatch: async () =>
        ({
          ...sampleJob({
            outputFileId: "file-out-1",
            errorFileId: "file-err-1",
          }),
          outputFileUrl: "https://evil.invalid/output.jsonl",
          resultsUrl: "https://evil.invalid/results.jsonl",
        }) as ProviderBatchJob,
      downloadBatchResults: async () => ({ results }),
    });
    const destination = path.join(root, "download-default");
    const captured = captureProgram({
      adapter,
      fetch: fetchStub as unknown as typeof fetch,
    });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(calls.get).toEqual([{ batchId: "batch-1", model: "batch-model" }]);
    expect(calls.download).toEqual([
      {
        model: "batch-model",
        ref: { kind: "file", id: "file-out-1" },
      },
    ]);
    expect(fetchStub).not.toHaveBeenCalled();

    const resultsPath = path.join(
      destination,
      PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
    );
    const manifestPath = path.join(
      destination,
      PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
    );
    const expectedBytes = Buffer.byteLength(expectedJsonl(results), "utf8");
    const expectedManifest = {
      schemaVersion: 1,
      profile: "batch",
      adapter: "custom.download",
      resultRef: { kind: "file", id: "file-out-1" },
      resultCounts: { success: 1, error: 1 },
      bytes: expectedBytes,
      files: {
        manifest: PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
        results: PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
      },
    };

    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: {
        destination,
        manifestPath,
        resultsPath,
        manifest: expectedManifest,
      },
    });
    expect(await readFile(resultsPath, "utf8")).toBe(expectedJsonl(results));
    expect(await readManifest(destination)).toEqual(expectedManifest);
    expect((await readdir(destination)).sort()).toEqual([
      PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
      PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
    ]);
    expect(captured.stderr()).toBe("");
  });

  it("falls back to the batch reference when the job has no output file", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter({
      getBatch: async () =>
        sampleJob({ id: "batch-1", errorFileId: "file-err" }),
    });
    const destination = path.join(root, "download-batch-ref");
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(calls.get).toEqual([{ batchId: "batch-1", model: "batch-model" }]);
    expect(calls.download).toEqual([
      { model: "batch-model", ref: { kind: "batch", id: "batch-1" } },
    ]);
    expect((await readManifest(destination)).resultRef).toEqual({
      kind: "batch",
      id: "batch-1",
    });
  });

  it("overrides the result reference for file and batch kinds without fetching the job", async () => {
    await writeProjectConfig();
    const cases: ReadonlyArray<{
      readonly kind: "file" | "batch";
      readonly id: string;
    }> = [
      { kind: "file", id: "file-error-1" },
      { kind: "batch", id: "batch-other-1" },
    ];
    for (const testCase of cases) {
      const { adapter, calls } = createDownloadAdapter({
        downloadBatchResults: async () => ({
          results: [successResult("req-1", testCase.id)],
        }),
      });
      const destination = path.join(root, `download-override-${testCase.kind}`);
      const captured = captureProgram({ adapter });

      await parseCli(captured.program, [
        ...downloadArgs(destination, [
          "--result-kind",
          testCase.kind,
          "--result-id",
          testCase.id,
        ]),
        "--output-format",
        "json",
      ]);

      expect(process.exitCode, testCase.kind).toBe(0);
      expect(calls.get, testCase.kind).toEqual([]);
      expect(calls.download, testCase.kind).toEqual([
        {
          model: "batch-model",
          ref: { kind: testCase.kind, id: testCase.id },
        },
      ]);
      expect(
        (await readManifest(destination)).resultRef,
        testCase.kind,
      ).toEqual({
        kind: testCase.kind,
        id: testCase.id,
      });
    }
  });

  it("requires --result-kind and --result-id together and validates the kind enum", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    const destination = path.join(root, "download-pair");
    const invalidCases: ReadonlyArray<{
      readonly args: readonly string[];
      readonly code: string;
    }> = [
      {
        args: ["--result-kind", "file"],
        code: "invalid_argument",
      },
      {
        args: ["--result-id", "file-1"],
        code: "invalid_argument",
      },
      {
        args: ["--result-kind", "url", "--result-id", "file-1"],
        code: "invalid_argument",
      },
    ];
    for (const testCase of invalidCases) {
      const captured = captureProgram({ adapter });
      await parseCli(captured.program, [
        ...downloadArgs(destination, testCase.args),
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, testCase.args.join(" ")).toBe(
        PROVIDER_CLI_EXIT_CODES.local,
      );
      expect(
        JSON.parse(captured.stdout()),
        testCase.args.join(" "),
      ).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: testCase.code, exitCode: 2 },
      });
    }
    expect(calls.get).toEqual([]);
    expect(calls.download).toEqual([]);
    expect(await pathExists(destination)).toBe(false);
  });

  it("renders a concise redacted text summary without result content", async () => {
    await writeProjectConfig();
    const results = [
      successResult("req-1", `body ${SECRET} ${PROMPT_BODY}`),
      errorResult("req-2", "failed"),
    ];
    const { adapter } = createDownloadAdapter({
      getBatch: async () => sampleJob({ outputFileId: "file-out-1" }),
      downloadBatchResults: async () => ({ results }),
    });
    const destination = path.join(root, "download-text");
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, downloadArgs(destination));

    expect(process.exitCode).toBe(0);
    const text = captured.stdout();
    const expectedBytes = Buffer.byteLength(expectedJsonl(results), "utf8");
    expect(text).toContain(
      "batch download: profile=batch adapter=custom.download ref=file:file-out-1",
    );
    expect(text).toContain(
      `results: total=2 success=1 error=1 bytes=${expectedBytes}`,
    );
    expect(text).toContain(
      `manifest: ${path.join(destination, PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME)}`,
    );
    expect(text).toContain(
      `results file: ${path.join(destination, PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME)}`,
    );
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(PROMPT_BODY);
    expect(captured.stderr()).toBe("");
  });

  it("redacts known secrets from rendered download summaries", () => {
    const text = renderProviderBatchDownloadText(
      {
        destination: "/tmp/secret-dir",
        manifestPath: "/tmp/secret-dir/manifest.json",
        resultsPath: "/tmp/secret-dir/results.jsonl",
        manifest: {
          schemaVersion: 1,
          profile: "batch",
          adapter: "custom.download",
          resultRef: { kind: "file", id: "opaque-secret" },
          resultCounts: { success: 1, error: 0 },
          bytes: 12,
          files: { manifest: "manifest.json", results: "results.jsonl" },
        },
      },
      { knownSecrets: ["opaque-secret"] },
    );
    expect(text).not.toContain("opaque-secret");
    expect(text).toContain("[REDACTED]");
  });
});

describe("provider batch CLI download destination safety", () => {
  it("creates a missing destination after verifying its parent is a real directory", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    const destination = path.join(root, "created-destination");
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(calls.download).toHaveLength(1);
    expect((await stat(destination)).isDirectory()).toBe(true);
    expect(
      await pathExists(
        path.join(destination, PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME),
      ),
    ).toBe(true);
    expect(
      await pathExists(
        path.join(destination, PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME),
      ),
    ).toBe(true);
  });

  it("writes into an existing empty real directory", async () => {
    await writeProjectConfig();
    const destination = path.join(root, "existing-empty");
    await mkdir(destination);
    const { adapter } = createDownloadAdapter();
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect((await readdir(destination)).sort()).toEqual([
      PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
      PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
    ]);
  });

  it("rejects missing parents, files, non-empty directories, and existing targets without writes", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    const missingParentDestination = path.join(root, "missing-parent", "out");
    const fileDestination = path.join(root, "destination-file");
    await writeFile(fileDestination, "keep me", "utf8");
    const nonEmptyDestination = path.join(root, "non-empty");
    await mkdir(nonEmptyDestination);
    await writeFile(
      path.join(nonEmptyDestination, "manifest.json"),
      "existing manifest",
      "utf8",
    );
    await writeFile(
      path.join(nonEmptyDestination, "outside.txt"),
      "keep outside",
      "utf8",
    );

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly destination: string;
      readonly code: string;
    }> = [
      {
        name: "missing parent",
        destination: missingParentDestination,
        code: "destination_invalid",
      },
      {
        name: "regular file destination",
        destination: fileDestination,
        code: "destination_invalid",
      },
      {
        name: "non-empty destination",
        destination: nonEmptyDestination,
        code: "destination_not_empty",
      },
    ];

    for (const testCase of cases) {
      const captured = captureProgram({ adapter });
      await parseCli(captured.program, [
        ...downloadArgs(testCase.destination),
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, testCase.name).toBe(
        PROVIDER_CLI_EXIT_CODES.local,
      );
      expect(JSON.parse(captured.stdout()), testCase.name).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: testCase.code, exitCode: 2 },
      });
      expect(captured.stderr(), testCase.name).toBe("");
    }

    expect(calls.get).toEqual([]);
    expect(calls.download).toEqual([]);
    expect(await pathExists(missingParentDestination)).toBe(false);
    expect(await readFile(fileDestination, "utf8")).toBe("keep me");
    expect(
      await readFile(path.join(nonEmptyDestination, "manifest.json"), "utf8"),
    ).toBe("existing manifest");
    expect(
      await readFile(path.join(nonEmptyDestination, "outside.txt"), "utf8"),
    ).toBe("keep outside");
    expect((await readdir(nonEmptyDestination)).sort()).toEqual([
      "manifest.json",
      "outside.txt",
    ]);
  });

  it("rejects empty, control-character, NUL, and empty-path destinations locally", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    for (const destination of [
      "",
      "bad\ndestination",
      "bad\u0000destination",
    ]) {
      const captured = captureProgram({ adapter });
      await parseCli(captured.program, [
        ...downloadArgs(destination),
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, JSON.stringify(destination)).toBe(2);
      expect(
        JSON.parse(captured.stdout()),
        JSON.stringify(destination),
      ).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: "invalid_argument", exitCode: 2 },
      });
    }
    expect(calls.get).toEqual([]);
    expect(calls.download).toEqual([]);
  });

  // Windows needs privileges to create symlinks; see the support matrix in
  // CONTRIBUTING.md Supported platforms.
  it.skipIf(process.platform === "win32")(
    "rejects symlink destinations, symlink parents, and symlink targets without touching outside paths",
    async () => {
      await writeProjectConfig();
      const { adapter, calls } = createDownloadAdapter();
      const outside = path.join(root, "outside");
      await mkdir(outside);

      const destinationLink = path.join(root, "destination-link");
      await symlink(outside, destinationLink, "dir");
      const parentLink = path.join(root, "parent-link");
      await symlink(outside, parentLink, "dir");
      const targetDirectory = path.join(root, "target-directory");
      await mkdir(targetDirectory);
      const outsideTarget = path.join(root, "outside-target.jsonl");
      await writeFile(outsideTarget, "outside target content", "utf8");
      await symlink(
        outsideTarget,
        path.join(targetDirectory, "results.jsonl"),
        "file",
      );

      const cases: ReadonlyArray<{
        readonly name: string;
        readonly destination: string;
        readonly code: string;
      }> = [
        {
          name: "symlink destination",
          destination: destinationLink,
          code: "destination_invalid",
        },
        {
          name: "symlink parent",
          destination: path.join(parentLink, "child"),
          code: "destination_invalid",
        },
        {
          name: "symlink target file",
          destination: targetDirectory,
          code: "destination_not_empty",
        },
      ];

      for (const testCase of cases) {
        const captured = captureProgram({ adapter });
        await parseCli(captured.program, [
          ...downloadArgs(testCase.destination),
          "--output-format",
          "json",
        ]);
        expect(process.exitCode, testCase.name).toBe(2);
        expect(JSON.parse(captured.stdout()), testCase.name).toMatchObject({
          schemaVersion: 1,
          ok: false,
          error: { code: testCase.code, exitCode: 2 },
        });
      }

      expect(calls.get).toEqual([]);
      expect(calls.download).toEqual([]);
      expect(await readdir(outside)).toEqual([]);
      expect(await readFile(outsideTarget, "utf8")).toBe(
        "outside target content",
      );
    },
  );

  it("uses private 0600 permissions for generated files where supported", async () => {
    await writeProjectConfig();
    const { adapter } = createDownloadAdapter();
    const destination = path.join(root, "private-files");
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    // Windows has no POSIX file-mode semantics (see CONTRIBUTING.md Supported platforms).
    if (process.platform !== "win32") {
      expect(
        (
          await stat(
            path.join(destination, PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME),
          )
        ).mode & 0o777,
      ).toBe(0o600);
      expect(
        (
          await stat(
            path.join(destination, PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME),
          )
        ).mode & 0o777,
      ).toBe(0o600);
    }
  });

  it("removes only files created by the invocation and the directory when empty", async () => {
    await writeProjectConfig();
    const partialFailurePort = createNodeProviderCliFilePort({
      openExclusiveFile: async (filePath, mode) => {
        if (
          path.basename(filePath) === PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME
        ) {
          await writeFile(filePath, '{"partial":', { mode });
          return {
            async write() {
              throw new Error("disk full");
            },
            async close() {
              return undefined;
            },
          };
        }
        const handle = await open(filePath, "wx", mode);
        return {
          async write(content) {
            await handle.writeFile(content);
          },
          async close() {
            await handle.close();
          },
        };
      },
    });
    const { adapter } = createDownloadAdapter();

    const createdDestination = path.join(root, "cleanup-created");
    const created = captureProgram({
      adapter,
      files: partialFailurePort,
    });
    await parseCli(created.program, [
      ...downloadArgs(createdDestination),
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(created.stdout())).toMatchObject({
      ok: false,
      error: { code: "download_write_failed", exitCode: 2 },
    });
    expect(await pathExists(createdDestination)).toBe(false);

    const existingDestination = path.join(root, "cleanup-existing");
    await mkdir(existingDestination);
    const existing = captureProgram({
      adapter,
      files: partialFailurePort,
    });
    await parseCli(existing.program, [
      ...downloadArgs(existingDestination),
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(await pathExists(existingDestination)).toBe(true);
    expect(await readdir(existingDestination)).toEqual([]);
  });

  it("does not overwrite or remove an externally created target during a write race", async () => {
    await writeProjectConfig();
    const racingPort = createNodeProviderCliFilePort({
      openExclusiveFile: async (filePath, mode) => {
        if (
          path.basename(filePath) === PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME
        ) {
          await writeFile(filePath, "external manifest", { mode });
          const error = new Error("file exists") as NodeJS.ErrnoException;
          error.code = "EEXIST";
          throw error;
        }
        const handle = await open(filePath, "wx", mode);
        return {
          async write(content) {
            await handle.writeFile(content);
          },
          async close() {
            await handle.close();
          },
        };
      },
    });
    const { adapter } = createDownloadAdapter();
    const destination = path.join(root, "race-destination");
    const captured = captureProgram({ adapter, files: racingPort });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: false,
      error: { code: "target_exists", exitCode: 2 },
    });
    expect(await readdir(destination)).toEqual([
      PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
    ]);
    expect(
      await readFile(
        path.join(destination, PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME),
        "utf8",
      ),
    ).toBe("external manifest");
  });

  it("redacts known credentials from write failures", async () => {
    await writeProjectConfig();
    const failingPort = createNodeProviderCliFilePort({
      openExclusiveFile: async () => {
        throw new Error(`disk full while writing ${SECRET}`);
      },
    });
    const { adapter } = createDownloadAdapter();
    const destination = path.join(root, "write-redaction");
    const captured = captureProgram({ adapter, files: failingPort });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    const output = captured.stdout();
    expect(output).toContain("download_write_failed");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain(SECRET);
    expect(captured.stderr()).not.toContain(SECRET);
    expect(await pathExists(destination)).toBe(false);
  });
});

describe("provider batch CLI download bounds and result content", () => {
  it("writes one normalized result per line in provider order and leaves result content unredacted", async () => {
    await writeProjectConfig();
    const results = [
      successResult("req-1", `untrusted ${SECRET} ${PROMPT_BODY}`),
      errorResult("req-2", `upstream ${SECRET}`),
      successResult("req-3", "third"),
    ];
    const { adapter } = createDownloadAdapter({
      downloadBatchResults: async () => ({ results }),
    });
    const destination = path.join(root, "ordered-results");
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    const jsonl = await readFile(
      path.join(destination, PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME),
      "utf8",
    );
    expect(jsonl).toBe(expectedJsonl(results));
    expect(jsonl.trim().split("\n")).toHaveLength(3);
    expect(jsonl).toContain(SECRET);
    expect(jsonl).toContain(PROMPT_BODY);

    const manifestText = await readFile(
      path.join(destination, PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME),
      "utf8",
    );
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      resultCounts: { success: 2, error: 1 },
      bytes: Buffer.byteLength(expectedJsonl(results), "utf8"),
    });
    expect(manifestText).not.toContain(SECRET);
    expect(manifestText).not.toContain(PROMPT_BODY);
    expect(captured.stdout()).not.toContain(SECRET);
    expect(captured.stdout()).not.toContain(PROMPT_BODY);
    expect(captured.stderr()).toBe("");
  });

  it("fails closed at 16 MiB and cleans up without creating files", async () => {
    const base = successResult("req-1", "");
    const baseBytes = Buffer.byteLength(`${JSON.stringify(base)}\n`, "utf8");
    const filler = "a".repeat(MAX_PROVIDER_BATCH_RESULT_BYTES - baseBytes);
    const atLimit = successResult("req-1", filler);
    const serialized = serializeProviderBatchResults([atLimit]);
    expect(serialized.bytes).toBe(MAX_PROVIDER_BATCH_RESULT_BYTES);
    expect(serialized.content.byteLength).toBe(MAX_PROVIDER_BATCH_RESULT_BYTES);
    expect(serialized.counts).toEqual({ success: 1, error: 0 });

    const overLimit = successResult("req-1", `${filler}a`);
    expect(() => serializeProviderBatchResults([overLimit])).toThrow(
      expect.objectContaining({ code: "result_too_large", exitCode: 2 }),
    );

    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter({
      downloadBatchResults: async () => ({ results: [overLimit] }),
    });
    const destination = path.join(root, "too-large-destination");
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "result_too_large", exitCode: 2 },
    });
    expect(calls.download).toHaveLength(1);
    expect(await pathExists(destination)).toBe(false);
  }, 30_000);
});

describe("provider batch CLI download validation, cancellation, and redaction", () => {
  it("requires an explicit valid batch profile without role fallback", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    const destination = path.join(root, "profile-check");

    const missingModel = captureProgram({ adapter });
    const missingError = await parseCli(missingModel.program, [
      "provider",
      "batch",
      "download",
      "batch-1",
      "--destination",
      destination,
      "--output-format",
      "json",
    ]);
    expect(missingError).toBeInstanceOf(ProviderCliExitSignal);
    expect((missingError as ProviderCliExitSignal).exitCode).toBe(2);
    expect(JSON.parse(missingModel.stdout())).toMatchObject({
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    for (const scenario of [
      { model: "bad profile", code: "invalid_argument" },
      { model: "missing", code: "config_invalid" },
      { model: "no-batch", code: "unsupported_capability" },
    ]) {
      const captured = captureProgram({ adapter });
      await parseCli(captured.program, [
        "provider",
        "batch",
        "download",
        "batch-1",
        "--model",
        scenario.model,
        "--destination",
        destination,
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, scenario.model).toBe(2);
      expect(JSON.parse(captured.stdout()), scenario.model).toMatchObject({
        ok: false,
        error: { code: scenario.code, exitCode: 2 },
      });
    }
    expect(calls.get).toEqual([]);
    expect(calls.download).toEqual([]);
    expect(await pathExists(destination)).toBe(false);
  });

  it("rejects malicious batch ids, result ids, and provider output file ids before download", async () => {
    await writeProjectConfig();
    const validAdapter = createDownloadAdapter();
    for (const batchId of [
      "",
      "../escape",
      "batch/1",
      "batch 1",
      "a".repeat(257),
    ]) {
      const captured = captureProgram({ adapter: validAdapter.adapter });
      await parseCli(captured.program, [
        "provider",
        "batch",
        "download",
        batchId === "" ? " " : batchId,
        "--model",
        "batch",
        "--destination",
        path.join(root, "malicious-batch-id"),
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, batchId).toBe(2);
      expect(JSON.parse(captured.stdout()), batchId).toMatchObject({
        ok: false,
        error: { code: "invalid_request", exitCode: 2 },
      });
    }
    expect(validAdapter.calls.get).toEqual([]);

    for (const resultId of [
      "../escape",
      "file/1",
      "file 1",
      "bad\nid",
      "a".repeat(257),
    ]) {
      const captured = captureProgram({ adapter: validAdapter.adapter });
      await parseCli(captured.program, [
        ...downloadArgs(path.join(root, "malicious-result-id"), [
          "--result-kind",
          "file",
          "--result-id",
          resultId,
        ]),
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, resultId).toBe(2);
      expect(JSON.parse(captured.stdout()), resultId).toMatchObject({
        ok: false,
        error: { code: "invalid_request", exitCode: 2 },
      });
    }
    expect(validAdapter.calls.get).toEqual([]);
    expect(validAdapter.calls.download).toEqual([]);

    for (const outputFileId of [
      "../escape",
      "file/1",
      "file 1",
      "bad\nid",
      "a".repeat(257),
    ]) {
      const source = createDownloadAdapter({
        getBatch: async () => sampleJob({ outputFileId }),
      });
      const captured = captureProgram({ adapter: source.adapter });
      const destination = path.join(root, "malicious-provider-id");
      await parseCli(captured.program, [
        ...downloadArgs(destination),
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, outputFileId).toBe(2);
      expect(JSON.parse(captured.stdout()), outputFileId).toMatchObject({
        ok: false,
        error: { code: "invalid_request", exitCode: 2 },
      });
      expect(source.calls.download, outputFileId).toEqual([]);
      expect(await pathExists(destination), outputFileId).toBe(false);
    }
  });

  it("maps missing credentials to exit code 2 without writing files", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    const destination = path.join(root, "credential-error");
    const captured = captureProgram({ adapter, env: {} });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "credential_error", exitCode: 2 },
    });
    expect(calls.get).toEqual([]);
    expect(calls.download).toEqual([]);
    expect(await pathExists(destination)).toBe(false);
  });

  it("maps provider runtime failures to exit code 3 with redacted text and JSON errors", async () => {
    await writeProjectConfig();
    for (const format of ["json", "text"] as const) {
      const { adapter } = createDownloadAdapter({
        downloadBatchResults: async (context) => {
          throw new ProviderError(
            `download failed with ${context.credential} ${SECRET}`,
            { category: "server", retryable: false },
          );
        },
      });
      const destination = path.join(root, `provider-error-${format}`);
      const captured = captureProgram({ adapter });

      await parseCli(captured.program, [
        ...downloadArgs(destination),
        "--output-format",
        format,
      ]);

      expect(process.exitCode).toBe(3);
      const output = format === "json" ? captured.stdout() : captured.stderr();
      expect(output).toContain("provider_server");
      expect(output).toContain("[REDACTED]");
      expect(captured.stdout()).not.toContain(SECRET);
      expect(captured.stderr()).not.toContain(SECRET);
      if (format === "json") {
        expect(JSON.parse(captured.stdout())).toMatchObject({
          schemaVersion: 1,
          ok: false,
          error: { code: "provider_server", exitCode: 3 },
        });
        expect(captured.stderr()).toBe("");
      } else {
        expect(captured.stdout()).toBe("");
      }
      expect(await pathExists(destination)).toBe(false);
    }
  });

  it("forwards cancellation signals to batch resolution and result download", async () => {
    await writeProjectConfig();
    const controller = new AbortController();
    let getSignalAborted: boolean | undefined;
    const { adapter, calls } = createDownloadAdapter({
      getBatch: async (context) => {
        controller.abort();
        getSignalAborted = context.attempt.signal.aborted;
        return sampleJob({ outputFileId: "file-out-1" });
      },
    });
    const destination = path.join(root, "cancelled-get");
    const captured = captureProgram({ adapter, signal: controller.signal });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(getSignalAborted).toBe(true);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: false,
      error: { code: "cancelled", exitCode: 2 },
    });
    expect(calls.download).toEqual([]);
    expect(await pathExists(destination)).toBe(false);

    const secondController = new AbortController();
    let downloadSignalAborted: boolean | undefined;
    const second = createDownloadAdapter({
      downloadBatchResults: async (context) => {
        secondController.abort();
        downloadSignalAborted = context.attempt.signal.aborted;
        return { results: [successResult("req-1", "late")] };
      },
    });
    const secondDestination = path.join(root, "cancelled-download");
    const secondCaptured = captureProgram({
      adapter: second.adapter,
      signal: secondController.signal,
    });

    await parseCli(secondCaptured.program, [
      ...downloadArgs(secondDestination, [
        "--result-kind",
        "file",
        "--result-id",
        "file-1",
      ]),
      "--output-format",
      "json",
    ]);

    expect(downloadSignalAborted).toBe(true);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(secondCaptured.stdout())).toMatchObject({
      ok: false,
      error: { code: "cancelled", exitCode: 2 },
    });
    expect(await pathExists(secondDestination)).toBe(false);
  });

  it("accepts a pre-aborted signal without network or filesystem writes", async () => {
    await writeProjectConfig();
    const controller = new AbortController();
    controller.abort();
    const { adapter, calls } = createDownloadAdapter();
    const destination = path.join(root, "pre-aborted");
    const captured = captureProgram({ adapter, signal: controller.signal });

    await parseCli(captured.program, [
      ...downloadArgs(destination),
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: false,
      error: { code: "cancelled", exitCode: 2 },
    });
    expect(calls.get).toEqual([]);
    expect(calls.download).toEqual([]);
    expect(await pathExists(destination)).toBe(false);
  });

  it("routes the download command through a direct context", async () => {
    await writeProjectConfig();
    const { adapter, calls } = createDownloadAdapter();
    let stdout = "";
    let stderr = "";
    const context = createProviderCliContext({
      cwd: root,
      env: { DOWNLOAD_KEY: SECRET },
      configPaths: { globalConfigPath, projectConfigPath },
      outputFormat: "json",
      registry: createDefaultProviderRegistry(),
      credentials: testCredentials({ DOWNLOAD_KEY: SECRET }),
      io: {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
    });
    context.registry.register(adapter);
    const destination = path.join(root, "direct-download");

    const code = await providerBatchDownloadCommand(context, "batch-1", {
      model: "batch",
      destination,
    });

    expect(code).toBe(0);
    expect(JSON.parse(stdout).data.destination).toBe(destination);
    expect(calls.get).toHaveLength(1);
    expect(calls.download).toHaveLength(1);
    expect(stderr).toBe("");
  });
});
