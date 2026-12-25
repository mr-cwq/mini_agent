import { describe, expect, it } from "vitest";
import {
  analyzeProviderRequest,
  deriveProviderRequestRequirements,
  estimateProviderRequestInputTokens,
  type ProviderRequest,
  type ProviderRequestRequirements,
} from "./index.js";
import type { Message, ProviderMetadataEntry } from "./types.js";

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "test-model",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
    ...overrides,
  };
}

const readFileTool = {
  name: "read_file",
  description: "Read a file.",
  parameters: {
    type: "object" as const,
    properties: { path: { type: "string" } },
  },
  readOnly: true,
};

const writeFileTool = {
  name: "write_file",
  description: "Write a file.",
  parameters: { type: "object" as const },
  readOnly: false,
};

function inlineSource(mediaType: string, payload: string) {
  return {
    type: "inline" as const,
    base64: Buffer.from(payload, "utf8").toString("base64"),
    mediaType,
    bytes: Buffer.byteLength(payload, "utf8"),
  };
}

describe("deriveProviderRequestRequirements", () => {
  it("derives deterministic capability paths from request options and tools", () => {
    const full = request({
      tools: [readFileTool],
      toolChoice: "required",
      parallelToolCalls: true,
      responseFormat: {
        type: "json_schema",
        name: "answer",
        schema: { type: "object" },
      },
      generation: { reasoning: { effort: "high" } },
      cache: { mode: "explicit", breakpoints: [{ target: "system" }] },
    });

    expect(deriveProviderRequestRequirements(full)).toEqual({
      requiredCapabilities: [
        "tools",
        "toolChoice",
        "parallelToolCalls",
        "structuredOutput",
        "reasoning",
        "promptCaching.explicitBreakpoints",
      ],
      requiredModalities: [],
    });
    expect(deriveProviderRequestRequirements(full)).toEqual(
      deriveProviderRequestRequirements(full),
    );
  });

  it("requires nothing for serial text requests and ignores disabled options", () => {
    const minimal = request({
      tools: [],
      responseFormat: "text",
      parallelToolCalls: false,
      cache: { mode: "off" },
    });

    expect(deriveProviderRequestRequirements(minimal)).toEqual({
      requiredCapabilities: [],
      requiredModalities: [],
    });
  });

  it.each([
    ["auto cache", { cache: { mode: "auto" } }, ["promptCaching.auto"]],
    [
      "json object output",
      { responseFormat: "json_object" },
      ["structuredOutput"],
    ],
    ["tool choice", { toolChoice: "auto" }, ["toolChoice"]],
    ["parallel tool calls", { parallelToolCalls: true }, ["parallelToolCalls"]],
  ] as const)("derives %s requirements", (_name, overrides, capabilities) => {
    expect(
      deriveProviderRequestRequirements(
        request(overrides as Partial<ProviderRequest>),
      ).requiredCapabilities,
    ).toEqual(capabilities);
  });

  it("derives canonical media modalities from message parts and tool-result attachments", () => {
    const messages: Message[] = [
      {
        role: "user",
        parts: [
          { type: "audio", source: inlineSource("audio/mpeg", "wav") },
          { type: "text", text: "look" },
          { type: "image", source: inlineSource("image/png", "png") },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "file",
            isError: false,
            attachments: [
              {
                type: "document",
                source: inlineSource("application/pdf", "%PDF"),
              },
              {
                type: "image",
                source: inlineSource("image/png", "png-2"),
              },
            ],
          },
        ],
      },
    ];

    expect(
      deriveProviderRequestRequirements(request({ messages }))
        .requiredModalities,
    ).toEqual(["image", "document", "audio"]);
  });

  it("ignores malformed raw message and attachment shapes", () => {
    const malformed = [
      null,
      { role: "user", parts: [null] },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "result",
            isError: false,
            attachments: [null, { type: "unknown" }],
          },
        ],
      },
    ];

    expect(
      deriveProviderRequestRequirements(
        request({ messages: malformed as unknown as Message[] }),
      ),
    ).toEqual({
      requiredCapabilities: [],
      requiredModalities: [],
    });
  });
});

describe("estimateProviderRequestInputTokens", () => {
  it("counts system text, messages, fixed media, and tool definitions", () => {
    const messages: Message[] = [
      {
        role: "user",
        parts: [
          { type: "text", text: "abcd" },
          { type: "image", source: inlineSource("image/png", "png") },
        ],
      },
      {
        role: "assistant",
        parts: [
          { type: "tool_call", id: "call_1", name: "echo", arguments: "{}" },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "ok",
            isError: false,
            attachments: [
              {
                type: "document",
                source: inlineSource("application/pdf", "%PDF"),
              },
              {
                type: "audio",
                source: inlineSource("audio/mpeg", "wav"),
              },
            ],
          },
        ],
      },
    ];
    const req = request({
      system: "1234",
      messages,
      tools: [readFileTool],
    });

    // 4 system + 4 text + 4 tool name + 2 arguments + 2 result = 16 chars.
    // read_file: 9 name + 12 description + 57 parameters JSON = 78 chars.
    // ceil((16 + 78) / 4) = 24 text tokens + 1600 + 4000 + 1000 media.
    expect(estimateProviderRequestInputTokens(req)).toBe(6624);
    expect(estimateProviderRequestInputTokens(req)).toBe(6624);
  });

  it("does not count readOnly, citation fields, metadata, URLs, base64, or file ids", () => {
    const metadata: ProviderMetadataEntry[] = [
      {
        adapter: "adapter",
        model: "model",
        data: { blob: "m".repeat(100_000) },
      },
    ];
    const hugeUrl = `https://example.test/${"u".repeat(50_000)}`;
    const messages: Message[] = [
      {
        role: "assistant",
        providerMetadata: metadata,
        parts: [
          {
            type: "text",
            text: "abcd",
            citations: [{ url: hugeUrl, title: "t".repeat(20_000) }],
            providerMetadata: metadata,
          },
          {
            type: "image",
            source: {
              type: "inline",
              base64: "A".repeat(400_000),
              mediaType: "image/png",
              bytes: 300_000,
            },
            providerMetadata: metadata,
          },
          {
            type: "document",
            source: { type: "url", url: hugeUrl },
          },
          {
            type: "audio",
            source: {
              type: "fileId",
              fileId: "f".repeat(50_000),
              mediaType: "audio/mpeg",
            },
          },
        ],
      },
    ];

    const withReadOnly = request({ messages, tools: [readFileTool] });
    const withoutReadOnly = request({
      messages,
      tools: [{ ...readFileTool, readOnly: false }],
    });

    // 4 text chars + 78 tool chars => ceil(82 / 4) = 21; plus 6600 media.
    expect(estimateProviderRequestInputTokens(withReadOnly)).toBe(6621);
    expect(estimateProviderRequestInputTokens(withoutReadOnly)).toBe(
      estimateProviderRequestInputTokens(withReadOnly),
    );
  });

  it("clamps oversized text counts to safe integer bounds", () => {
    const huge = request({
      messages: [
        {
          role: "user",
          parts: [
            {
              type: "text",
              text: { length: Number.MAX_SAFE_INTEGER } as unknown as string,
            },
            { type: "image", source: inlineSource("image/png", "png") },
          ],
        },
      ],
      tools: [writeFileTool],
    });

    const estimate = estimateProviderRequestInputTokens(huge);
    expect(Number.isSafeInteger(estimate)).toBe(true);
    expect(estimate).toBe(Math.ceil(Number.MAX_SAFE_INTEGER / 4) + 1600);
  });
});

describe("analyzeProviderRequest", () => {
  it("combines requirements and input-token estimation", () => {
    const analysis = analyzeProviderRequest(
      request({
        system: "abcd",
        messages: [
          {
            role: "user",
            parts: [
              { type: "text", text: "hello" },
              { type: "image", source: inlineSource("image/png", "png") },
            ],
          },
        ],
        tools: [writeFileTool],
      }),
    );
    const expected: ProviderRequestRequirements = {
      requiredCapabilities: ["tools"],
      requiredModalities: ["image"],
    };

    expect(analysis).toEqual({
      ...expected,
      inputTokens: analyzeProviderRequest(
        request({
          system: "abcd",
          messages: [
            {
              role: "user",
              parts: [
                { type: "text", text: "hello" },
                { type: "image", source: inlineSource("image/png", "png") },
              ],
            },
          ],
          tools: [writeFileTool],
        }),
      ).inputTokens,
    });
    expect(analysis.inputTokens).toBeGreaterThan(1600);
  });
});
