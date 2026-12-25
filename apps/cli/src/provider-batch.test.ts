import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
  type ProviderBatchJob,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
  type ProviderBatchRequest,
  ProviderError,
  ProviderRequestError,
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
  MAX_PROVIDER_BATCH_INPUT_BYTES,
  parseProviderBatchInput,
  parseProviderBatchListLimit,
  providerBatchCancelCommand,
  providerBatchListCommand,
  providerBatchStatusCommand,
  providerBatchSubmitCommand,
} from "./provider-batch.js";
import {
  renderProviderBatchJobText,
  renderProviderBatchListText,
} from "./provider-batch-text.js";
import {
  createProviderCliContext,
  PROVIDER_CLI_EXIT_CODES,
} from "./provider-cli.js";
import {
  type ProviderCliFilePort,
  ProviderCliFileReadError,
} from "./provider-cli-files.js";
import {
  ProviderCliExitSignal,
  registerProviderCommands,
} from "./provider-command.js";
import {
  createProcessProviderCliInput,
  ProviderBoundedInputError,
  type ProviderCliInput,
} from "./provider-input.js";

let root: string;
let projectConfigPath: string;
let globalConfigPath: string;
let originalExitCode: typeof process.exitCode;

const SECRET = "batch-secret-value-42";
const PROMPT_BODY = "PROMPT-BODY-SHOULD-NOT-LEAK";
const CREATED_MS = Date.parse("2024-09-24T22:52:51.336Z");
const COMPLETED_MS = Date.parse("2024-09-24T23:10:00.000Z");
const EXPIRES_MS = Date.parse("2024-09-25T22:52:51.336Z");

beforeEach(async () => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-provider-batch-"));
  projectConfigPath = path.join(root, ".mini-agent", "config.json");
  globalConfigPath = path.join(root, "global-config.json");
});

afterEach(async () => {
  process.exitCode = originalExitCode;
  await rm(root, { recursive: true, force: true });
});

interface FakeBatchFields {
  readonly tag?: string;
}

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
    status: "in_progress",
    createdAt: CREATED_MS,
    expiresAt: EXPIRES_MS,
    requestCounts: {
      total: 2,
      completed: 0,
      failed: 0,
      processing: 2,
      cancelled: 0,
      expired: 0,
    },
    ...overrides,
  };
}

interface BatchAdapterCalls {
  readonly submit: Array<{
    readonly model: string;
    readonly request: ProviderBatchRequest;
    readonly credential: string;
  }>;
  readonly get: Array<{ readonly batchId: string; readonly model: string }>;
  readonly list: Array<{ readonly request: ProviderBatchListRequest }>;
  readonly cancel: Array<{ readonly batchId: string }>;
}

interface BatchAdapterHandlers {
  readonly capabilities?: CapabilityDescriptor;
  readonly submitBatch?: (
    context: ProviderAdapterOperationContext<FakeBatchFields>,
    request: ProviderBatchRequest,
  ) => Promise<ProviderBatchJob>;
  readonly getBatch?: (
    context: ProviderAdapterOperationContext<FakeBatchFields>,
    batchId: string,
  ) => Promise<ProviderBatchJob>;
  readonly listBatches?: (
    context: ProviderAdapterOperationContext<FakeBatchFields>,
    request: ProviderBatchListRequest,
  ) => Promise<ProviderBatchListResponse>;
  readonly cancelBatch?: (
    context: ProviderAdapterOperationContext<FakeBatchFields>,
    batchId: string,
  ) => Promise<ProviderBatchJob>;
}

function createBatchAdapter(handlers: BatchAdapterHandlers = {}): {
  adapter: ProviderAdapterDefinition<FakeBatchFields>;
  calls: BatchAdapterCalls;
} {
  const capabilities = handlers.capabilities ?? batchCapabilities();
  const calls: BatchAdapterCalls = {
    submit: [],
    get: [],
    list: [],
    cancel: [],
  };
  const adapter: ProviderAdapterDefinition<FakeBatchFields> = {
    id: "custom.batch",
    defaultCredentialEnv: "BATCH_KEY",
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
              message: "Custom batch adapter accepts omitted auth only.",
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
        name: "custom.batch",
        capabilities,
        async *stream() {
          yield { type: "done" as const, finishReason: "stop" as const };
        },
      };
    },
    async submitBatch(context, request) {
      calls.submit.push({
        model: context.model,
        request,
        credential: context.credential,
      });
      if (handlers.submitBatch !== undefined) {
        return handlers.submitBatch(context, request);
      }
      return sampleJob();
    },
    async getBatch(context, batchId) {
      calls.get.push({ batchId, model: context.model });
      if (handlers.getBatch !== undefined) {
        return handlers.getBatch(context, batchId);
      }
      return sampleJob({ id: batchId });
    },
    async listBatches(context, request) {
      calls.list.push({ request });
      if (handlers.listBatches !== undefined) {
        return handlers.listBatches(context, request);
      }
      return {
        jobs: [sampleJob()],
        hasMore: false,
        firstId: "batch-1",
        lastId: "batch-1",
      };
    },
    async cancelBatch(context, batchId) {
      calls.cancel.push({ batchId });
      if (handlers.cancelBatch !== undefined) {
        return handlers.cancelBatch(context, batchId);
      }
      return sampleJob({ id: batchId, status: "cancelled" });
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

async function writeBatchProject(): Promise<void> {
  await mkdir(path.dirname(projectConfigPath), { recursive: true });
  await writeFile(
    projectConfigPath,
    `${JSON.stringify(
      {
        providers: {
          primary: {
            adapter: "custom.batch",
            baseURL: "https://example.com/v1",
            apiKeyEnv: "BATCH_KEY",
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

function validInputObject(): Record<string, unknown> {
  return {
    items: [
      {
        customId: "req-1",
        request: {
          messages: [
            {
              role: "user",
              parts: [{ type: "text", text: PROMPT_BODY }],
            },
          ],
          tools: [],
          maxOutputTokens: 32,
        },
      },
    ],
  };
}

function validInputText(): string {
  return JSON.stringify(validInputObject());
}

async function writeInputFile(
  name: string,
  content: string | Buffer,
): Promise<string> {
  const filePath = path.join(root, name);
  await writeFile(filePath, content, "utf8");
  return filePath;
}

interface CaptureOptions {
  readonly adapter?: ProviderAdapterDefinition<FakeBatchFields>;
  readonly env?: Record<string, string | undefined>;
  readonly input?: ProviderCliInput;
  readonly files?: ProviderCliFilePort;
  readonly fetch?: typeof fetch;
  readonly credentials?: ProviderCredentialService;
  readonly signal?: AbortSignal;
}

function captureProgram(options: CaptureOptions = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? { BATCH_KEY: SECRET };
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
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.files !== undefined ? { files: options.files } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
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

function fakeFiles(options: {
  readonly text?: string;
  readonly error?: unknown;
  readonly onRead?: (filePath: string, maxBytes: number) => void;
}): ProviderCliFilePort {
  return {
    async readTextFile() {
      throw new Error("unexpected unbounded file read");
    },
    async readBoundedTextFile(filePath, maxBytes) {
      options.onRead?.(filePath, maxBytes);
      if (options.error !== undefined) {
        throw options.error;
      }
      return options.text ?? "";
    },
    async atomicReplaceTextFile() {
      throw new Error("unexpected file write");
    },
    async preflightDownloadDestination() {
      throw new Error("unexpected download destination preflight");
    },
    async writeExclusiveDownloadFiles() {
      throw new Error("unexpected download write");
    },
  };
}

function fakeInput(options: {
  readonly text?: string;
  readonly error?: unknown;
  readonly onRead?: (maxBytes: number) => void;
}): ProviderCliInput {
  return {
    isTTY: false,
    async readSecret() {
      throw new Error("unexpected secret read");
    },
    async readStdin(maxBytes) {
      options.onRead?.(maxBytes);
      if (options.error !== undefined) {
        throw options.error;
      }
      return options.text ?? "";
    },
  };
}

describe("provider batch input parsing", () => {
  it("parses only a strict items object and rejects forbidden keys via core preflight", () => {
    const parsed = parseProviderBatchInput(validInputText());
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.customId).toBe("req-1");

    const cases: Array<{ input: string; expected: string }> = [
      { input: "[]", expected: "object" },
      { input: JSON.stringify({ items: [] }), expected: "at least one" },
      {
        input: JSON.stringify({ ...validInputObject(), extra: true }),
        expected: "Unrecognized batch request option",
      },
      {
        input: JSON.stringify({ ...validInputObject(), signal: {} }),
        expected: "signal",
      },
      {
        input: JSON.stringify({
          items: [
            {
              customId: "req-1",
              request: {
                model: "override-model",
                messages: [],
                tools: [],
              },
            },
          ],
        }),
        expected: "must not set model",
      },
      {
        input: JSON.stringify({
          items: [
            {
              customId: "req-1",
              request: {
                signal: {},
                messages: [],
                tools: [],
              },
            },
          ],
        }),
        expected: "must not set signal",
      },
      {
        input: JSON.stringify({
          items: [
            { customId: "req-1", request: { messages: [], tools: [] } },
            { customId: "req-1", request: { messages: [], tools: [] } },
          ],
        }),
        expected: "Duplicate batch item customId",
      },
    ];
    for (const testCase of cases) {
      expect(() => parseProviderBatchInput(testCase.input)).toThrow(
        ProviderRequestError,
      );
      let caught: unknown;
      try {
        parseProviderBatchInput(testCase.input);
      } catch (error) {
        caught = error;
      }
      expect((caught as Error).message).toContain(testCase.expected);
      expect((caught as ProviderRequestError).issues[0]?.code).toBe(
        "invalid_request",
      );
    }
  });

  it("reports malformed JSON without echoing input content", () => {
    let caught: unknown;
    try {
      parseProviderBatchInput(`{"items": [${SECRET}`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "invalid_input", exitCode: 2 });
    expect((caught as Error).message).not.toContain(SECRET);
  });

  it("parses list limits strictly as integers in 1..100", () => {
    expect(parseProviderBatchListLimit(undefined)).toBeUndefined();
    expect(parseProviderBatchListLimit("1")).toBe(1);
    expect(parseProviderBatchListLimit("100")).toBe(100);
    for (const value of ["0", "101", "-1", "1.5", "abc", "", " 1"]) {
      expect(() => parseProviderBatchListLimit(value)).toThrow(
        expect.objectContaining({ code: "invalid_argument", exitCode: 2 }),
      );
    }
  });
});

describe("provider batch CLI submit", () => {
  it("submits strict file input through the profile batch operation without polling", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const fetchStub = vi.fn(async () => {
      throw new Error("network forbidden");
    });
    const inputPath = await writeInputFile("batch.json", validInputText());
    const captured = captureProgram({
      adapter,
      fetch: fetchStub as unknown as typeof fetch,
    });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "batch",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    const envelope = JSON.parse(captured.stdout());
    expect(envelope).toEqual({
      schemaVersion: 1,
      ok: true,
      data: sampleJob(),
    });
    expect(calls.submit).toHaveLength(1);
    expect(calls.submit[0]?.model).toBe("batch-model");
    expect(calls.submit[0]?.credential).toBe(SECRET);
    expect(calls.submit[0]?.request.items).toEqual(
      (validInputObject() as { items: unknown[] }).items,
    );
    expect(calls.get).toEqual([]);
    expect(calls.list).toEqual([]);
    expect(calls.cancel).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(captured.stdout()).not.toContain(SECRET);
    expect(captured.stdout()).not.toContain(PROMPT_BODY);
    expect(captured.stderr()).toBe("");
  });

  it("forwards the provider CLI cancellation signal to batch operations", async () => {
    await writeBatchProject();
    const sawSignal: AbortSignal[] = [];
    const { adapter } = createBatchAdapter({
      submitBatch: async (_context, request) => {
        if (request.signal !== undefined) {
          sawSignal.push(request.signal);
        }
        return sampleJob();
      },
    });
    const controller = new AbortController();
    const inputPath = await writeInputFile("batch.json", validInputText());
    const captured = captureProgram({
      adapter,
      signal: controller.signal,
    });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "batch",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(sawSignal).toEqual([controller.signal]);
  });

  it("reads strict JSON from stdin and passes the 16 MiB bound", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const stream = new PassThrough();
    Object.defineProperty(stream, "isTTY", {
      value: false,
      configurable: true,
    });
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const captured = captureProgram({ adapter, input });

    const pending = parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      "-",
      "--output-format",
      "json",
    ]);
    stream.end(validInputText());
    await pending;

    expect(process.exitCode).toBe(0);
    expect(calls.submit).toHaveLength(1);
    expect(calls.submit[0]?.model).toBe("main-model");
    expect(JSON.parse(captured.stdout()).data).toEqual(sampleJob());

    let recordedMaxBytes = 0;
    const bounded = captureProgram({
      adapter: createBatchAdapter().adapter,
      input: fakeInput({
        text: validInputText(),
        onRead: (maxBytes) => {
          recordedMaxBytes = maxBytes;
        },
      }),
    });
    await parseCli(bounded.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      "-",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(recordedMaxBytes).toBe(MAX_PROVIDER_BATCH_INPUT_BYTES);
    expect(MAX_PROVIDER_BATCH_INPUT_BYTES).toBe(16 * 1024 * 1024);
  });

  it("passes the bounded read limit to the file port and rejects oversized input without network I/O", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    let recordedMaxBytes = 0;
    const filePath = path.join(root, "bounded.json");
    const bounded = captureProgram({
      adapter,
      files: fakeFiles({
        text: validInputText(),
        onRead: (readPath, maxBytes) => {
          expect(readPath).toBe(filePath);
          recordedMaxBytes = maxBytes;
        },
      }),
    });

    await parseCli(bounded.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      filePath,
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(recordedMaxBytes).toBe(MAX_PROVIDER_BATCH_INPUT_BYTES);

    const oversized = captureProgram({
      adapter,
      files: fakeFiles({
        error: new ProviderCliFileReadError(
          "too_large",
          "too large",
          MAX_PROVIDER_BATCH_INPUT_BYTES,
        ),
      }),
    });
    await parseCli(oversized.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      filePath,
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(PROVIDER_CLI_EXIT_CODES.local);
    expect(JSON.parse(oversized.stdout())).toMatchObject({
      ok: false,
      error: { code: "input_too_large", exitCode: 2 },
    });
    expect(calls.submit).toHaveLength(1);
  });

  it("maps stdin bounds, invalid UTF-8, read failures, and malformed input to local errors", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const cases: Array<{
      readonly name: string;
      readonly options: CaptureOptions;
      readonly args?: readonly string[];
      readonly expectedCode: string;
    }> = [
      {
        name: "stdin too large",
        options: {
          adapter,
          input: fakeInput({
            error: new ProviderBoundedInputError(
              "too_long",
              "too long",
              MAX_PROVIDER_BATCH_INPUT_BYTES,
            ),
          }),
        },
        args: ["--model", "main", "--input", "-"],
        expectedCode: "input_too_large",
      },
      {
        name: "stdin invalid utf8",
        options: {
          adapter,
          input: fakeInput({
            error: new ProviderBoundedInputError(
              "invalid_utf8",
              "bad utf8",
              MAX_PROVIDER_BATCH_INPUT_BYTES,
            ),
          }),
        },
        args: ["--model", "main", "--input", "-"],
        expectedCode: "invalid_input",
      },
      {
        name: "stdin closed",
        options: {
          adapter,
          input: fakeInput({
            error: new ProviderBoundedInputError("closed", "closed", 1),
          }),
        },
        args: ["--model", "main", "--input", "-"],
        expectedCode: "input_read_failed",
      },
      {
        name: "file invalid utf8",
        options: {
          adapter,
          files: fakeFiles({
            error: new ProviderCliFileReadError(
              "invalid_utf8",
              "bad utf8",
              MAX_PROVIDER_BATCH_INPUT_BYTES,
            ),
          }),
        },
        expectedCode: "invalid_input",
      },
      {
        name: "file read failure",
        options: {
          adapter,
          files: fakeFiles({
            error: Object.assign(new Error("permission denied"), {
              code: "EACCES",
            }),
          }),
        },
        expectedCode: "input_read_failed",
      },
      {
        name: "malformed JSON",
        options: { adapter, files: fakeFiles({ text: "{" }) },
        expectedCode: "invalid_input",
      },
      {
        name: "bare array",
        options: { adapter, files: fakeFiles({ text: "[]" }) },
        expectedCode: "invalid_request",
      },
      {
        name: "extra key",
        options: {
          adapter,
          files: fakeFiles({
            text: JSON.stringify({ ...validInputObject(), extra: 1 }),
          }),
        },
        expectedCode: "invalid_request",
      },
      {
        name: "per-item model",
        options: {
          adapter,
          files: fakeFiles({
            text: JSON.stringify({
              items: [
                {
                  customId: "req-1",
                  request: {
                    model: "override",
                    messages: [],
                    tools: [],
                  },
                },
              ],
            }),
          }),
        },
        expectedCode: "invalid_request",
      },
    ];

    for (const testCase of cases) {
      const captured = captureProgram(testCase.options);
      const args = testCase.args ?? [
        "--model",
        "main",
        "--input",
        path.join(root, "input.json"),
      ];
      await parseCli(captured.program, [
        "provider",
        "batch",
        "submit",
        ...args,
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, testCase.name).toBe(2);
      expect(JSON.parse(captured.stdout()), testCase.name).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: testCase.expectedCode, exitCode: 2 },
      });
      expect(captured.stderr(), testCase.name).toBe("");
    }
    expect(calls.submit).toEqual([]);
  });

  it("rejects a real oversized file without invoking the adapter", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const oversizedPath = path.join(root, "oversized.json");
    await writeFile(
      oversizedPath,
      Buffer.alloc(MAX_PROVIDER_BATCH_INPUT_BYTES + 1, 0x20),
    );
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "batch",
      "--input",
      oversizedPath,
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: false,
      error: { code: "input_too_large", exitCode: 2 },
    });
    expect(calls.submit).toEqual([]);
  }, 30_000);

  it("maps missing and non-UTF-8 real input files to local errors", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();

    const missing = captureProgram({ adapter });
    await parseCli(missing.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      path.join(root, "does-not-exist.json"),
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(missing.stdout())).toMatchObject({
      ok: false,
      error: { code: "input_read_failed", exitCode: 2 },
    });

    const invalidPath = path.join(root, "invalid-utf8.json");
    await writeFile(invalidPath, Buffer.from([0xff, 0xfe, 0x00]));
    const invalid = captureProgram({ adapter });
    await parseCli(invalid.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      invalidPath,
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(invalid.stdout())).toMatchObject({
      ok: false,
      error: { code: "invalid_input", exitCode: 2 },
    });
    expect(calls.submit).toEqual([]);
  });

  it("requires an explicit valid model profile with no role fallback", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const inputPath = await writeInputFile("batch.json", validInputText());

    const missing = captureProgram({ adapter });
    const missingError = await parseCli(missing.program, [
      "provider",
      "batch",
      "submit",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);
    expect(missingError).toBeInstanceOf(ProviderCliExitSignal);
    expect((missingError as ProviderCliExitSignal).exitCode).toBe(2);
    expect(JSON.parse(missing.stdout())).toMatchObject({
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    const invalid = captureProgram({ adapter });
    await parseCli(invalid.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "bad profile",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(invalid.stdout())).toMatchObject({
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    const unknown = captureProgram({ adapter });
    await parseCli(unknown.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "missing",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(unknown.stdout())).toMatchObject({
      ok: false,
      error: { code: "config_invalid", exitCode: 2 },
    });
    expect(calls.submit).toEqual([]);
  });

  it("rejects profiles without the batch capability locally", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const inputPath = await writeInputFile("batch.json", validInputText());
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "no-batch",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: false,
      error: { code: "unsupported_capability", exitCode: 2 },
    });
    expect(calls.submit).toEqual([]);
  });

  it("renders text summaries safely without bodies or secrets", async () => {
    await writeBatchProject();
    const { adapter } = createBatchAdapter({
      submitBatch: async () =>
        sampleJob({
          id: "batch-failed",
          status: "failed",
          completedAt: COMPLETED_MS,
          failedAt: COMPLETED_MS,
          requestCounts: {
            total: 3,
            completed: 1,
            failed: 2,
            processing: 0,
            cancelled: 0,
            expired: 0,
          },
          error: {
            code: "batch_failed",
            message: `upstream failed ${SECRET}\nsecond line`,
          },
        }),
    });
    const inputPath = await writeInputFile("batch.json", validInputText());
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "batch",
      "--input",
      inputPath,
    ]);

    expect(process.exitCode).toBe(0);
    const text = captured.stdout();
    expect(text).toContain("batch batch-failed: status=failed");
    expect(text).toContain(
      "counts: total=3 completed=1 failed=2 processing=0 cancelled=0 expired=0",
    );
    expect(text).toContain(
      `times: createdAt=${new Date(CREATED_MS).toISOString()} completedAt=${new Date(COMPLETED_MS).toISOString()} expiresAt=${new Date(EXPIRES_MS).toISOString()} failedAt=${new Date(COMPLETED_MS).toISOString()}`,
    );
    expect(text).toContain('error: code="batch_failed"');
    expect(text).toContain("upstream failed [REDACTED] second line");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(PROMPT_BODY);
    expect(text.split("\n")).toHaveLength(5);
  });

  it("redacts normalized job error fields in JSON responses", async () => {
    await writeBatchProject();
    const { adapter } = createBatchAdapter({
      submitBatch: async () =>
        sampleJob({
          id: "batch-failed",
          status: "failed",
          error: {
            code: "batch_failed",
            message: `upstream failed ${SECRET}`,
          },
        }),
    });
    const inputPath = await writeInputFile("batch.json", validInputText());
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "batch",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(captured.stdout()).not.toContain(SECRET);
    expect(JSON.parse(captured.stdout()).data.error.message).toBe(
      "upstream failed [REDACTED]",
    );
  });
});

describe("provider batch CLI status and cancel", () => {
  it("fetches one normalized job by id through the explicit profile", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "status",
      "batch-42",
      "--model",
      "batch",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: sampleJob({ id: "batch-42" }),
    });
    expect(calls.get).toEqual([{ batchId: "batch-42", model: "batch-model" }]);

    const text = captureProgram({ adapter: createBatchAdapter().adapter });
    await parseCli(text.program, [
      "provider",
      "batch",
      "status",
      "batch-42",
      "--model",
      "main",
    ]);
    expect(process.exitCode).toBe(0);
    expect(text.stdout()).toContain("batch batch-42: status=in_progress");
  });

  it("validates batch ids before loading the adapter", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const invalidIds = [
      "",
      "../escape",
      "batch/1",
      "batch 1",
      "batch\n1",
      "a".repeat(257),
    ];
    for (const batchId of invalidIds) {
      const captured = captureProgram({ adapter });
      await parseCli(captured.program, [
        "provider",
        "batch",
        "status",
        batchId === "" ? " " : batchId,
        "--model",
        "main",
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, batchId).toBe(2);
      expect(JSON.parse(captured.stdout()), batchId).toMatchObject({
        ok: false,
        error: { code: "invalid_request", exitCode: 2 },
      });
    }
    expect(calls.get).toEqual([]);

    const cancel = captureProgram({ adapter });
    await parseCli(cancel.program, [
      "provider",
      "batch",
      "cancel",
      "batch/1",
      "--model",
      "main",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(cancel.stdout())).toMatchObject({
      ok: false,
      error: { code: "invalid_request", exitCode: 2 },
    });
    expect(calls.cancel).toEqual([]);
  });

  it("cancels one job and returns the normalized job in text and JSON", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "cancel",
      "batch-7",
      "--model",
      "batch",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: sampleJob({ id: "batch-7", status: "cancelled" }),
    });
    expect(calls.cancel).toEqual([{ batchId: "batch-7" }]);

    const text = captureProgram({ adapter: createBatchAdapter().adapter });
    await parseCli(text.program, [
      "provider",
      "batch",
      "cancel",
      "batch-7",
      "--model",
      "main",
    ]);
    expect(process.exitCode).toBe(0);
    expect(text.stdout()).toContain("batch batch-7: status=cancelled");
  });
});

describe("provider batch CLI list", () => {
  it("passes bounded paging to the adapter and returns paging metadata in JSON and text", async () => {
    await writeBatchProject();
    const listResponse: ProviderBatchListResponse = {
      jobs: [sampleJob({ id: "batch-1" }), sampleJob({ id: "batch-2" })],
      hasMore: true,
      firstId: "batch-1",
      lastId: "batch-2",
      nextCursor: "cursor-token-2",
    };
    const { adapter, calls } = createBatchAdapter({
      listBatches: async () => listResponse,
    });
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "list",
      "--model",
      "batch",
      "--limit",
      "25",
      "--cursor",
      "cursor-token-1",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual({
      schemaVersion: 1,
      ok: true,
      data: listResponse,
    });
    expect(calls.list).toEqual([
      { request: { limit: 25, cursor: "cursor-token-1" } },
    ]);

    const text = captureProgram({ adapter: createBatchAdapter().adapter });
    await parseCli(text.program, [
      "provider",
      "batch",
      "list",
      "--model",
      "main",
      "--after",
      "batch-1",
    ]);

    expect(process.exitCode).toBe(0);
    const output = text.stdout();
    expect(output).toContain("batch list: 1 job(s)");
    expect(output).toContain("batch-1: status=in_progress");
    expect(output).toContain(
      "counts=[total=2 completed=0 failed=0 processing=2 cancelled=0 expired=0]",
    );
    expect(output).toContain("paging: hasMore=false");
    expect(output).toContain("firstId=batch-1");
    expect(output).toContain("lastId=batch-1");
    expect(output).toContain("nextCursor=-");
    expect(output).not.toContain(SECRET);
  });

  it("renders paging metadata from the provider list response", async () => {
    const text = renderProviderBatchListText({
      jobs: [sampleJob({ id: "batch-1" })],
      hasMore: true,
      firstId: "batch-1",
      lastId: "batch-1",
      nextCursor: "opaque-token",
    });

    expect(text).toContain("batch list: 1 job(s)");
    expect(text).toContain(
      "paging: hasMore=true firstId=batch-1 lastId=batch-1 nextCursor=opaque-token",
    );
  });

  it("rejects cursor/after conflicts and invalid limits without calling the adapter", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();

    const conflict = captureProgram({ adapter });
    await parseCli(conflict.program, [
      "provider",
      "batch",
      "list",
      "--model",
      "main",
      "--cursor",
      "token",
      "--after",
      "batch-1",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(conflict.stdout())).toMatchObject({
      ok: false,
      error: { code: "invalid_argument", exitCode: 2 },
    });

    for (const limit of ["0", "101", "1.5", "abc"]) {
      const invalid = captureProgram({ adapter });
      await parseCli(invalid.program, [
        "provider",
        "batch",
        "list",
        "--model",
        "main",
        "--limit",
        limit,
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, limit).toBe(2);
      expect(JSON.parse(invalid.stdout()), limit).toMatchObject({
        ok: false,
        error: { code: "invalid_argument", exitCode: 2 },
      });
    }

    for (const extra of [
      ["--cursor", ""],
      ["--after", "../escape"],
    ] as const) {
      const invalid = captureProgram({ adapter });
      await parseCli(invalid.program, [
        "provider",
        "batch",
        "list",
        "--model",
        "main",
        ...extra,
        "--output-format",
        "json",
      ]);
      expect(process.exitCode, extra.join(" ")).toBe(2);
      expect(JSON.parse(invalid.stdout()), extra.join(" ")).toMatchObject({
        ok: false,
        error: { code: "invalid_request", exitCode: 2 },
      });
    }
    expect(calls.list).toEqual([]);

    const after = captureProgram({ adapter });
    await parseCli(after.program, [
      "provider",
      "batch",
      "list",
      "--model",
      "main",
      "--limit",
      "10",
      "--after",
      "batch-9",
      "--output-format",
      "json",
    ]);
    expect(process.exitCode).toBe(0);
    expect(calls.list).toEqual([{ request: { limit: 10, after: "batch-9" } }]);
  });
});

describe("provider batch CLI error mapping and redaction", () => {
  it("maps provider runtime failures to exit code 3 and redacts resolved credentials", async () => {
    await writeBatchProject();
    for (const format of ["json", "text"] as const) {
      const { adapter } = createBatchAdapter({
        getBatch: async (context) => {
          throw new ProviderError(
            `upstream failed with ${context.credential} ${SECRET}`,
            { category: "server", retryable: false },
          );
        },
      });
      const captured = captureProgram({ adapter });
      await parseCli(captured.program, [
        "provider",
        "batch",
        "status",
        "batch-1",
        "--model",
        "main",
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
    }
  });

  it("maps adapter preflight failures to local invalid_request errors", async () => {
    await writeBatchProject();
    const { adapter } = createBatchAdapter({
      submitBatch: async () => {
        throw new ProviderRequestError([
          {
            path: "items.0.request.providerOptions",
            message: "adapter rejected options",
            code: "invalid_request",
          },
        ]);
      },
    });
    const inputPath = await writeInputFile("batch.json", validInputText());
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "submit",
      "--model",
      "main",
      "--input",
      inputPath,
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_request", exitCode: 2 },
    });
  });

  it("maps missing credentials to exit code 2 without touching the adapter", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const captured = captureProgram({ adapter, env: {} });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "status",
      "batch-1",
      "--model",
      "main",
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
  });

  it("maps unsupported batch profiles to local unsupported_capability errors", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    const captured = captureProgram({ adapter });

    await parseCli(captured.program, [
      "provider",
      "batch",
      "cancel",
      "batch-1",
      "--model",
      "no-batch",
      "--output-format",
      "json",
    ]);

    expect(process.exitCode).toBe(2);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "unsupported_capability", exitCode: 2 },
    });
    expect(calls.cancel).toEqual([]);
  });
});

describe("provider batch text renderers", () => {
  it("formats job summary values safely and escapes control characters", () => {
    const text = renderProviderBatchJobText({
      id: "batch-1",
      status: "failed",
      createdAt: CREATED_MS,
      failedAt: COMPLETED_MS,
      requestCounts: { total: 1, completed: 0, failed: 1 },
      error: {
        code: "bad\ncode",
        message: `boom ${SECRET}\u001b[31m`,
      },
    });

    expect(text).toContain("batch batch-1: status=failed");
    expect(text).toContain(
      `times: createdAt=${new Date(CREATED_MS).toISOString()} failedAt=${new Date(COMPLETED_MS).toISOString()}`,
    );
    expect(text).toContain("counts: total=1 completed=0 failed=1");
    expect(text).toContain('code="bad code"');
    expect(text).toContain("boom batch-secret-value-42");
    expect(text).not.toContain("\u001b");
  });

  it("redacts known secrets from rendered error fields", () => {
    const text = renderProviderBatchJobText(
      {
        id: "batch-1",
        status: "failed",
        error: { code: "failed", message: "leaked opaque-secret" },
      },
      { knownSecrets: ["opaque-secret"] },
    );
    expect(text).not.toContain("opaque-secret");
    expect(text).toContain("[REDACTED]");
  });
});

describe("provider batch direct command functions", () => {
  it("can be invoked directly with an explicit context", async () => {
    await writeBatchProject();
    const { adapter, calls } = createBatchAdapter();
    let stdout = "";
    let stderr = "";
    const context = createProviderCliContext({
      cwd: root,
      env: { BATCH_KEY: SECRET },
      configPaths: { globalConfigPath, projectConfigPath },
      outputFormat: "json",
      registry: createDefaultProviderRegistry(),
      credentials: testCredentials({ BATCH_KEY: SECRET }),
      io: {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
      input: fakeInput({ text: validInputText() }),
    });
    context.registry.register(adapter);
    const inputPath = await writeInputFile("batch.json", validInputText());

    const submitCode = await providerBatchSubmitCommand(context, {
      model: "batch",
      input: inputPath,
    });
    expect(submitCode).toBe(0);
    expect(JSON.parse(stdout).data).toEqual(sampleJob());

    stdout = "";
    const statusCode = await providerBatchStatusCommand(context, "batch-1", {
      model: "batch",
    });
    expect(statusCode).toBe(0);
    expect(JSON.parse(stdout).data).toEqual(sampleJob({ id: "batch-1" }));

    stdout = "";
    const listCode = await providerBatchListCommand(context, {
      model: "batch",
      limit: "5",
    });
    expect(listCode).toBe(0);
    expect(JSON.parse(stdout).data.jobs).toHaveLength(1);

    stdout = "";
    const cancelCode = await providerBatchCancelCommand(context, "batch-1", {
      model: "batch",
    });
    expect(cancelCode).toBe(0);
    expect(JSON.parse(stdout).data.status).toBe("cancelled");
    expect(stderr).toBe("");
    expect(calls.submit).toHaveLength(1);
    expect(calls.get).toHaveLength(1);
    expect(calls.list).toEqual([{ request: { limit: 5 } }]);
    expect(calls.cancel).toHaveLength(1);
  });
});
