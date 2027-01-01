import type { JsonObject, Message } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { buildAnthropicBatchRequestBody } from "./anthropic/batch.js";
import { buildAnthropicTokenCountRequestBody } from "./anthropic/token-count.js";
import { buildGoogleGeminiBatchRequestBody } from "./google-gemini/batch.js";
import { buildOpenAIBatchJsonl } from "./openai/batch.js";
import { resolveOpenAICompatibleConfig } from "./openai/fields.js";
import { buildOpenAIResponsesBatchJsonl } from "./openai-responses/batch.js";
import { buildOpenAIResponsesTokenCountRequestBody } from "./openai-responses/token-count.js";

function assistantReasoningMessage(
  adapter: string,
  model: string,
  data: JsonObject,
  connection?: string,
): Message {
  return {
    role: "assistant",
    parts: [
      {
        type: "reasoning",
        text: "think",
        providerMetadata: [
          {
            adapter,
            model,
            ...(connection !== undefined ? { connection } : {}),
            data,
          },
        ],
      },
      { type: "text", text: "answer" },
    ],
  };
}

function anthropicThinkingData() {
  return {
    kind: "thinking",
    signature: "sig",
    dialect: "anthropic-thinking",
  };
}

describe("connection propagation to batch and token-count request builders", () => {
  it("filters Anthropic token-count and batch history by the configured connection", () => {
    const request = (connection?: string) => ({
      model: "claude-test",
      messages: [
        {
          role: "user" as const,
          parts: [{ type: "text" as const, text: "hi" }],
        },
        assistantReasoningMessage(
          "anthropic",
          "claude-test",
          anthropicThinkingData(),
          connection,
        ),
      ],
      tools: [],
      maxOutputTokens: 256,
    });
    const primaryCount = buildAnthropicTokenCountRequestBody(
      request("primary"),
      {
        adapterName: "anthropic",
        connection: "primary",
      },
    );
    expect(JSON.stringify(primaryCount)).toContain('"type":"thinking"');

    for (const connection of ["secondary", undefined]) {
      const body = buildAnthropicTokenCountRequestBody(request(connection), {
        adapterName: "anthropic",
        connection: "primary",
      });
      expect(JSON.stringify(body)).not.toContain('"type":"thinking"');
    }

    const batch = (connection?: string) => ({
      items: [
        {
          customId: "item-1",
          request: {
            messages: request(connection).messages,
            tools: [],
            maxOutputTokens: 256,
          },
        },
      ],
    });
    const primaryBatch = buildAnthropicBatchRequestBody(batch("primary"), {
      adapterName: "anthropic",
      connection: "primary",
      model: "claude-test",
    });
    expect(JSON.stringify(primaryBatch)).toContain('"type":"thinking"');
    expect(
      JSON.stringify(
        buildAnthropicBatchRequestBody(batch("secondary"), {
          adapterName: "anthropic",
          connection: "primary",
          model: "claude-test",
        }),
      ),
    ).not.toContain('"type":"thinking"');
  });

  it("filters OpenAI Responses token-count and batch history by the configured connection", () => {
    const reasoningData = (connection?: string) => ({
      kind: "reasoning",
      dialect: "openai-responses-reasoning",
      itemId: `rs_${connection ?? "legacy"}`,
      encryptedContent: `enc_${connection ?? "legacy"}`,
    });
    const messages = (connection?: string) => [
      { role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] },
      assistantReasoningMessage(
        "openai-responses",
        "gpt-test",
        reasoningData(connection),
        connection,
      ),
    ];
    const primaryCount = buildOpenAIResponsesTokenCountRequestBody(
      { model: "gpt-test", messages: messages("primary"), tools: [] },
      { adapterName: "openai-responses", connection: "primary" },
    );
    expect(JSON.stringify(primaryCount)).toContain('"id":"rs_primary"');
    for (const connection of ["secondary", undefined]) {
      const body = buildOpenAIResponsesTokenCountRequestBody(
        { model: "gpt-test", messages: messages(connection), tools: [] },
        { adapterName: "openai-responses", connection: "primary" },
      );
      expect(JSON.stringify(body)).not.toContain('"type":"reasoning"');
    }

    const batch = (connection?: string) =>
      new TextDecoder().decode(
        buildOpenAIResponsesBatchJsonl(
          {
            items: [
              {
                customId: "item-1",
                request: {
                  messages: messages(connection),
                  tools: [],
                },
              },
            ],
          },
          {
            adapterName: "openai-responses",
            connection: "primary",
            model: "gpt-test",
          },
        ),
      );
    expect(batch("primary")).toContain("rs_primary");
    expect(batch("secondary")).not.toContain("rs_secondary");
    expect(batch(undefined)).not.toContain("rs_legacy");
  });

  it("filters Gemini batch history by the configured connection", () => {
    const metadata = (connection?: string) => [
      {
        adapter: "google-gemini",
        model: "gemini-test",
        ...(connection !== undefined ? { connection } : {}),
        data: {
          kind: "thought_signature",
          dialect: "google-gemini-thought",
          apiVersion: "v1beta",
          partIndex: 0,
          partKind: "text",
          signature: "sig",
        },
      },
    ];
    const batch = (connection?: string) => ({
      items: [
        {
          customId: "item-1",
          request: {
            messages: [
              {
                role: "user" as const,
                parts: [{ type: "text" as const, text: "hi" }],
              },
              {
                role: "assistant" as const,
                providerMetadata: metadata(connection),
                parts: [{ type: "text" as const, text: "answer" }],
              },
            ],
            tools: [],
          },
        },
      ],
    });
    const primary = buildGoogleGeminiBatchRequestBody(batch("primary"), {
      adapterName: "google-gemini",
      connection: "primary",
      apiVersion: "v1beta",
      model: "gemini-test",
    });
    expect(JSON.stringify(primary)).toContain("thoughtSignature");
    for (const connection of ["secondary", undefined]) {
      const body = buildGoogleGeminiBatchRequestBody(batch(connection), {
        adapterName: "google-gemini",
        connection: "primary",
        apiVersion: "v1beta",
        model: "gemini-test",
      });
      expect(JSON.stringify(body)).not.toContain("thoughtSignature");
    }
  });

  it("filters OpenAI-compatible batch history by the configured connection", () => {
    const config = resolveOpenAICompatibleConfig({ dialect: "deepseek" });
    const capabilities = {
      ...config.dialect.createCapabilities(config.variant),
      batch: true,
    };
    const tool = {
      name: "lookup",
      description: "Lookup.",
      parameters: { type: "object" as const, properties: {} },
      readOnly: true,
    };
    const batch = (connection?: string) => ({
      items: [
        {
          customId: "item-1",
          request: {
            messages: [
              {
                role: "user" as const,
                parts: [{ type: "text" as const, text: "hi" }],
              },
              assistantReasoningMessage(
                "openai-compatible",
                "deepseek-chat",
                { dialect: "deepseek" },
                connection,
              ),
            ],
            tools: [tool],
          },
        },
      ],
    });
    const build = (connection?: string) =>
      new TextDecoder().decode(
        buildOpenAIBatchJsonl(batch(connection), {
          preflight: {
            capabilities,
            dialect: config.dialect,
            variant: config.variant,
            adapterName: "openai-compatible",
            connection: "primary",
          },
          model: "deepseek-chat",
        }),
      );
    expect(build("primary")).toContain("reasoning_content");
    expect(build("secondary")).not.toContain("reasoning_content");
    expect(build(undefined)).not.toContain("reasoning_content");
  });
});
