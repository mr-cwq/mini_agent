import { FakeProvider } from "@mini-agent/providers";
import { describe, expect, it } from "vitest";
import {
  CAPABILITY_FINGERPRINT_PATTERN,
  type CapabilityDescriptor,
  type CapabilityOverrides,
  ConfigError,
  capabilityDescriptorSchema,
  computeCapabilityFingerprint,
  createProviderIdentity,
  isCapabilityFingerprint,
  isCapabilitySupported,
  missingCapabilities,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderRequestValidationResult,
  type ProviderValidationIssue,
  preflightProviderRequest,
  resolveCapabilities,
  resolveCapabilitiesWithSources,
  satisfiesCapabilities,
  validateCapabilityDescriptor,
  validateCapabilityRequirements,
  validateProviderRequest,
} from "./index.js";

function capabilities(
  overrides: CapabilityOverrides = {},
): CapabilityDescriptor {
  return resolveCapabilities({ adapterDefaults: overrides });
}

function baseRequest(
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  return {
    model: "test-model",
    system: "System prompt",
    messages: [
      { role: "user", parts: [{ type: "text", text: "hello" }] },
      { role: "assistant", parts: [{ type: "text", text: "hi" }] },
    ],
    tools: [
      {
        name: "read_file",
        description: "Read a file.",
        parameters: { type: "object" },
        readOnly: true,
      },
      {
        name: "write_file",
        description: "Write a file.",
        parameters: { type: "object" },
        readOnly: false,
      },
    ],
    temperature: 0.2,
    maxOutputTokens: 512,
    ...overrides,
  };
}

function invalidIssues(
  result: ProviderRequestValidationResult,
): ProviderValidationIssue[] {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.issues;
}

function issueCodes(issues: readonly ProviderValidationIssue[]): string[] {
  return issues.map((issue) => issue.code ?? "");
}

describe("ProviderRequest validation", () => {
  it("keeps the existing flat request shape compatible", () => {
    const request = baseRequest();
    const result = validateProviderRequest(request);

    expect(result).toEqual({ ok: true, request });
    expect(preflightProviderRequest(request)).toBe(request);
  });

  it("accepts all documented request options", () => {
    const fullCapabilities = capabilities({
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
      structuredOutput: true,
      reasoning: { blocks: true, signatures: true, summaries: true },
      inputModalities: { text: true, image: true, document: true, audio: true },
      citations: true,
      promptCaching: { auto: true, explicitBreakpoints: true },
      embeddings: true,
      batch: true,
      modelListing: true,
      tokenCounting: { provider: true, estimated: true },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
    });

    const request = baseRequest({
      n: 1,
      toolChoice: "required",
      parallelToolCalls: true,
      responseFormat: "text",
      providerOptions: {
        "openai-compatible": { store: false, metadata: { trace: "abc" } },
        anthropic: { thinking: { type: "enabled", budget_tokens: 1024 } },
      },
      generation: {
        topP: 0.9,
        topK: 40,
        stop: ["END", "STOP"],
        seed: 42,
        reasoning: { effort: "high", budgetTokens: 2048 },
      },
      cache: {
        mode: "explicit",
        breakpoints: [
          { target: "system", ttlMs: 300_000 },
          { target: "message", index: 0 },
          { target: "tool", index: 1, ttlMs: 60_000 },
        ],
      },
    });

    expect(
      validateProviderRequest(request, {
        adapter: "openai-compatible",
        capabilities: fullCapabilities,
      }),
    ).toEqual({ ok: true, request });
  });

  it("accepts every toolChoice and responseFormat variant", () => {
    const fullCapabilities = capabilities({
      tools: true,
      toolChoice: true,
      parallelToolCalls: true,
      structuredOutput: true,
    });

    const variants: Array<Partial<ProviderRequest>> = [
      { toolChoice: "auto" },
      { toolChoice: "none" },
      { toolChoice: "required" },
      { toolChoice: { name: "read_file" } },
      { parallelToolCalls: false },
      { responseFormat: "json_object" },
      {
        responseFormat: {
          type: "json_schema",
          name: "answer",
          strict: true,
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
        },
      },
    ];

    for (const variant of variants) {
      const result = validateProviderRequest(baseRequest(variant), {
        capabilities: fullCapabilities,
      });
      expect(result.ok, JSON.stringify(variant)).toBe(true);
    }
  });

  it("rejects invalid basic and option values", () => {
    const cases: Array<{
      name: string;
      request: ProviderRequest;
    }> = [
      { name: "empty model", request: baseRequest({ model: "" }) },
      {
        name: "temperature below range",
        request: baseRequest({ temperature: -0.1 }),
      },
      {
        name: "temperature above range",
        request: baseRequest({ temperature: 2.1 }),
      },
      {
        name: "temperature NaN",
        request: baseRequest({ temperature: Number.NaN }),
      },
      {
        name: "maxOutputTokens zero",
        request: baseRequest({ maxOutputTokens: 0 }),
      },
      {
        name: "maxOutputTokens fractional",
        request: baseRequest({ maxOutputTokens: 1.5 }),
      },
      {
        name: "toolChoice invalid string",
        request: baseRequest({
          toolChoice: "sometimes" as unknown as ProviderRequest["toolChoice"],
        }),
      },
      {
        name: "toolChoice empty name",
        request: baseRequest({ toolChoice: { name: "" } }),
      },
      {
        name: "parallelToolCalls non-boolean",
        request: baseRequest({
          parallelToolCalls: "yes" as unknown as boolean,
        }),
      },
      {
        name: "responseFormat unknown",
        request: baseRequest({
          responseFormat:
            "yaml" as unknown as ProviderRequest["responseFormat"],
        }),
      },
      {
        name: "responseFormat schema missing name",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "",
            schema: { type: "object" },
          },
        }),
      },
      {
        name: "responseFormat schema not an object schema",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "answer",
            schema: {
              type: "string",
            } as unknown as ProviderRequest["responseFormat"] extends infer R
              ? R extends { schema: infer S }
                ? S
                : never
              : never,
          },
        }),
      },
      {
        name: "responseFormat schema with non-JSON value",
        request: baseRequest({
          responseFormat: {
            type: "json_schema",
            name: "answer",
            schema: {
              type: "object",
              properties: { bad: Number.NaN },
            } as unknown as ProviderRequest["responseFormat"] extends infer R
              ? R extends { schema: infer S }
                ? S
                : never
              : never,
          },
        }),
      },
      {
        name: "providerOptions not an object",
        request: baseRequest({
          providerOptions: [] as unknown as ProviderRequest["providerOptions"],
        }),
      },
      {
        name: "generation topP above one",
        request: baseRequest({ generation: { topP: 1.1 } }),
      },
      {
        name: "generation topK zero",
        request: baseRequest({ generation: { topK: 0 } }),
      },
      {
        name: "generation stop non-string",
        request: baseRequest({
          generation: {
            stop: ["END", 5] as unknown as string[],
          },
        }),
      },
      {
        name: "generation stop empty string",
        request: baseRequest({ generation: { stop: [""] } }),
      },
      {
        name: "generation seed fractional",
        request: baseRequest({ generation: { seed: 1.5 } }),
      },
      {
        name: "generation reasoning effort invalid",
        request: baseRequest({
          generation: {
            reasoning: {
              effort: "extreme" as unknown as "high",
            },
          },
        }),
      },
      {
        name: "generation reasoning budget zero",
        request: baseRequest({
          generation: { reasoning: { budgetTokens: 0 } },
        }),
      },
      {
        name: "unknown request field",
        request: baseRequest({
          maxTokens: 10,
        } as unknown as Partial<ProviderRequest>),
      },
    ];

    for (const { name, request } of cases) {
      const result = validateProviderRequest(request);
      const issues = invalidIssues(result);
      expect(issues.length, name).toBeGreaterThan(0);
      expect(issueCodes(issues), name).toContain("invalid_request");
    }
  });

  it("rejects single-choice n > 1 and invalid n values", () => {
    expect(validateProviderRequest(baseRequest({ n: 1 })).ok).toBe(true);

    for (const n of [0, -1, 2, 1.5]) {
      const issues = invalidIssues(validateProviderRequest(baseRequest({ n })));
      expect(issues.some((issue) => issue.path === "n")).toBe(true);
    }
  });

  it("validates explicit cache breakpoints and index ranges", () => {
    const cacheOk = validateProviderRequest(
      baseRequest({
        cache: {
          mode: "explicit",
          breakpoints: [
            { target: "system" },
            { target: "message", index: 1 },
            { target: "tool", index: 1 },
          ],
        },
      }),
    );
    expect(cacheOk.ok).toBe(true);

    const cases: Array<{
      name: string;
      cache: NonNullable<ProviderRequest["cache"]>;
      path: string;
    }> = [
      {
        name: "explicit missing breakpoints",
        cache: { mode: "explicit" },
        path: "cache.breakpoints",
      },
      {
        name: "explicit empty breakpoints",
        cache: { mode: "explicit", breakpoints: [] },
        path: "cache.breakpoints",
      },
      {
        name: "auto with breakpoints",
        cache: { mode: "auto", breakpoints: [{ target: "system" }] },
        path: "cache.breakpoints",
      },
      {
        name: "off with breakpoints",
        cache: { mode: "off", breakpoints: [{ target: "system" }] },
        path: "cache.breakpoints",
      },
      {
        name: "system with index",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "system", index: 0 }],
        },
        path: "cache.breakpoints.0.index",
      },
      {
        name: "message missing index",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message" }],
        },
        path: "cache.breakpoints.0.index",
      },
      {
        name: "message negative index",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message", index: -1 }],
        },
        path: "cache.breakpoints.0.index",
      },
      {
        name: "message index out of range",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "message", index: 2 }],
        },
        path: "cache.breakpoints.0.index",
      },
      {
        name: "tool missing index",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "tool" }],
        },
        path: "cache.breakpoints.0.index",
      },
      {
        name: "tool index out of range",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "tool", index: 2 }],
        },
        path: "cache.breakpoints.0.index",
      },
      {
        name: "invalid target",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "user" as unknown as "system", index: 0 }],
        },
        path: "cache.breakpoints.0.target",
      },
      {
        name: "invalid ttlMs",
        cache: {
          mode: "explicit",
          breakpoints: [{ target: "system", ttlMs: 0 }],
        },
        path: "cache.breakpoints.0.ttlMs",
      },
    ];

    for (const { name, cache, path } of cases) {
      const result = validateProviderRequest(baseRequest({ cache }));
      const issues = invalidIssues(result);
      expect(
        issues.some((issue) => issue.path === path),
        `${name}: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
      ).toBe(true);
    }
  });

  it("rejects a message breakpoint when there are no messages", () => {
    const issues = invalidIssues(
      validateProviderRequest(
        baseRequest({
          messages: [],
          cache: {
            mode: "explicit",
            breakpoints: [{ target: "message", index: 0 }],
          },
        }),
      ),
    );
    expect(issues.some((issue) => issue.code === "invalid_cache")).toBe(true);
  });

  describe("providerOptions", () => {
    it("validates only the adapter's own entry and ignores foreign keys", () => {
      const request = baseRequest({
        providerOptions: {
          "openai-compatible": { store: false },
          anthropic: { broken: Number.NaN, extra: undefined } as never,
        },
      });

      const result = validateProviderRequest(request, {
        adapter: "openai-compatible",
      });
      expect(result).toEqual({ ok: true, request });
    });

    it.each([
      ["array", []],
      ["null", null],
      ["primitive", "value"],
      ["Date", new Date()],
      ["NaN", { value: Number.NaN }],
      ["undefined value", { value: undefined }],
      ["bigint", { value: 1n }],
      ["function", { value: () => undefined }],
    ])("rejects invalid own entry: %s", (_name, own) => {
      const request = baseRequest({
        providerOptions: {
          "openai-compatible": own as never,
        },
      });

      const issues = invalidIssues(
        validateProviderRequest(request, { adapter: "openai-compatible" }),
      );
      expect(
        issues.some(
          (issue) => issue.path === "providerOptions.openai-compatible",
        ),
      ).toBe(true);
      expect(
        issues.some((issue) => issue.code === "invalid_provider_options"),
      ).toBe(true);
    });

    it("rejects cyclic providerOptions values", () => {
      const own: Record<string, unknown> = {};
      own.self = own;
      const issues = invalidIssues(
        validateProviderRequest(
          baseRequest({
            providerOptions: {
              "openai-compatible": own,
            } as never,
          }),
          { adapter: "openai-compatible" },
        ),
      );
      expect(
        issues.some(
          (issue) =>
            issue.path === "providerOptions.openai-compatible" &&
            issue.code === "invalid_provider_options",
        ),
      ).toBe(true);
    });

    it("runs an adapter validator on the own entry only", () => {
      const seen: Array<{ adapter: string; keys: string[] }> = [];
      const request = baseRequest({
        providerOptions: {
          "openai-compatible": { unknownKey: true },
          anthropic: { ignored: true },
        },
      });

      const issues = invalidIssues(
        validateProviderRequest(request, {
          adapter: "openai-compatible",
          validateProviderOptions: (options, adapter) => {
            seen.push({ adapter, keys: Object.keys(options) });
            if ("unknownKey" in options) {
              throw new Error("Unknown provider option: unknownKey");
            }
          },
        }),
      );

      expect(seen).toEqual([
        { adapter: "openai-compatible", keys: ["unknownKey"] },
      ]);
      expect(
        issues.some(
          (issue) =>
            issue.path === "providerOptions.openai-compatible" &&
            issue.message.includes("unknownKey") &&
            issue.code === "invalid_provider_options",
        ),
      ).toBe(true);
    });

    it("validates every entry when no adapter is specified", () => {
      const result = validateProviderRequest(
        baseRequest({
          providerOptions: {
            "openai-compatible": { store: false },
            anthropic: { bad: Number.NaN },
          },
        }),
      );
      const issues = invalidIssues(result);
      expect(
        issues.some((issue) => issue.path === "providerOptions.anthropic"),
      ).toBe(true);
    });
  });

  describe("capability preflight", () => {
    it("ignores malformed raw message and attachment shapes during capability checks", () => {
      const malformedMessages = [
        [null],
        [{ role: "user", parts: [null] }],
        [
          {
            role: "tool",
            parts: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "result",
                isError: false,
                attachments: [null],
              },
            ],
          },
        ],
      ];
      for (const messages of malformedMessages) {
        const request = baseRequest({
          tools: [],
          messages: messages as unknown as ProviderRequest["messages"],
        });
        expect(
          validateProviderRequest(request, {
            capabilities: capabilities(),
          }),
        ).toEqual({ ok: true, request });
      }
    });

    it("rejects options unsupported by the effective descriptor", () => {
      const noCapabilities = capabilities();

      const cases: Array<{
        name: string;
        request: ProviderRequest;
        path: string;
        required: CapabilityOverrides;
      }> = [
        {
          name: "tools",
          request: baseRequest(),
          path: "tools",
          required: { tools: true },
        },
        {
          name: "toolChoice",
          request: baseRequest({ toolChoice: "auto" }),
          path: "toolChoice",
          required: { tools: true, toolChoice: true },
        },
        {
          name: "parallelToolCalls true",
          request: baseRequest({ parallelToolCalls: true }),
          path: "parallelToolCalls",
          required: { tools: true, parallelToolCalls: true },
        },
        {
          name: "responseFormat json_object",
          request: baseRequest({ responseFormat: "json_object" }),
          path: "responseFormat",
          required: { tools: true, structuredOutput: true },
        },
        {
          name: "responseFormat json_schema",
          request: baseRequest({
            responseFormat: {
              type: "json_schema",
              name: "answer",
              schema: { type: "object" },
            },
          }),
          path: "responseFormat",
          required: { tools: true, structuredOutput: true },
        },
        {
          name: "generation reasoning",
          request: baseRequest({
            generation: { reasoning: { effort: "high" } },
          }),
          path: "generation.reasoning",
          required: { tools: true, reasoning: { blocks: true } },
        },
        {
          name: "cache auto",
          request: baseRequest({ cache: { mode: "auto" } }),
          path: "cache",
          required: { tools: true, promptCaching: { auto: true } },
        },
        {
          name: "cache explicit",
          request: baseRequest({
            cache: {
              mode: "explicit",
              breakpoints: [{ target: "system" }],
            },
          }),
          path: "cache",
          required: {
            tools: true,
            promptCaching: { explicitBreakpoints: true },
          },
        },
      ];

      for (const { name, request, path, required } of cases) {
        const issues = invalidIssues(
          validateProviderRequest(request, {
            capabilities: noCapabilities,
          }),
        );
        expect(
          issues.some(
            (issue) =>
              issue.path === path && issue.code === "unsupported_capability",
          ),
          name,
        ).toBe(true);

        expect(
          validateProviderRequest(request, {
            capabilities: capabilities(required),
          }).ok,
          `${name} with required capability`,
        ).toBe(true);
      }
    });

    it("allows text output, serial tools, and cache off without the optional capabilities", () => {
      const request = baseRequest({
        responseFormat: "text",
        parallelToolCalls: false,
        cache: { mode: "off" },
      });

      const result = validateProviderRequest(request, {
        capabilities: capabilities({ tools: true }),
      });
      expect(result.ok).toBe(true);
    });
  });
});

describe("CapabilityDescriptor", () => {
  it("exposes typed well-known capabilities and namespaced extras", () => {
    const parsed = capabilityDescriptorSchema.parse({
      streaming: true,
      tools: true,
      toolChoice: true,
      parallelToolCalls: false,
      structuredOutput: true,
      reasoning: { blocks: true, signatures: true, summaries: false },
      inputModalities: {
        text: true,
        image: true,
        document: false,
        audio: false,
      },
      citations: true,
      promptCaching: { auto: false, explicitBreakpoints: true },
      embeddings: false,
      batch: false,
      modelListing: true,
      tokenCounting: { provider: true, estimated: true },
      usageDetails: {
        cacheRead: true,
        cacheWrite: true,
        reasoningTokens: true,
      },
      extras: {
        "openai-compatible.responses": true,
        "vendor:batch_priority": false,
      },
    });

    expect(parsed.streaming).toBe(true);
    expect(parsed.extras?.["openai-compatible.responses"]).toBe(true);
  });

  it("rejects malformed descriptors and non-namespaced extras", () => {
    const missingField = capabilityDescriptorSchema.safeParse({
      streaming: true,
    });
    expect(missingField.success).toBe(false);

    const badExtras = capabilityDescriptorSchema.safeParse({
      ...capabilities(),
      extras: { unnamespaced: true },
    });
    expect(badExtras.success).toBe(false);

    const unknownField = capabilityDescriptorSchema.safeParse({
      ...capabilities(),
      telepathy: true,
    });
    expect(unknownField.success).toBe(false);
  });

  it("validates descriptors with a result helper", () => {
    const valid = validateCapabilityDescriptor(capabilities());
    expect(valid.ok).toBe(true);

    const invalid = validateCapabilityDescriptor({
      ...capabilities(),
      streaming: "yes",
      extras: { nope: true },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.issues.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("resolves capability layers with documented precedence", () => {
    const resolved = resolveCapabilities({
      adapterDefaults: {
        streaming: true,
        tools: true,
        toolChoice: false,
        parallelToolCalls: true,
        reasoning: { blocks: true },
        inputModalities: { text: true, image: false },
        promptCaching: { auto: true },
        tokenCounting: { provider: true, estimated: true },
        extras: { "vendor.feature": true },
      },
      modelMetadata: {
        tools: false,
        structuredOutput: true,
        reasoning: { signatures: true },
        inputModalities: { image: true },
        extras: { "vendor.feature": false, "vendor.other": true },
      },
      profileOverrides: {
        streaming: false,
        toolChoice: true,
        parallelToolCalls: true,
        reasoning: { blocks: true, signatures: false },
        inputModalities: { image: true },
        tokenCounting: { provider: false },
        extras: { "vendor.feature": true, "vendor.other": false },
      },
    });

    expect(resolved.streaming).toBe(false);
    expect(resolved.tools).toBe(false);
    expect(resolved.structuredOutput).toBe(true);
    expect(resolved.toolChoice).toBe(false); // overrides only narrow or confirm
    expect(resolved.parallelToolCalls).toBe(true); // confirm existing true
    expect(resolved.reasoning).toEqual({
      blocks: true,
      signatures: false, // profile narrows model value
      summaries: false,
    });
    expect(resolved.inputModalities.image).toBe(true); // confirm existing true
    expect(resolved.inputModalities.text).toBe(true);
    expect(resolved.promptCaching.auto).toBe(true);
    expect(resolved.tokenCounting).toEqual({
      provider: false,
      estimated: true,
    });
    expect(resolved.extras).toEqual({
      "vendor.feature": false,
      "vendor.other": false,
    });

    const sources = resolveCapabilitiesWithSources({
      adapterDefaults: { streaming: true, tools: false },
      modelMetadata: { tools: true, streaming: false },
      profileOverrides: { streaming: true, tools: true, batch: true },
    });
    expect(sources.capabilities.streaming).toBe(false);
    expect(sources.capabilities.tools).toBe(true);
    expect(sources.capabilities.batch).toBe(false);
    expect(sources.sources.streaming).toBe("model");
    expect(sources.sources.tools).toBe("profile");
    expect(sources.sources.batch).toBeUndefined();
  });

  it("rejects invalid overrides", () => {
    expect(() =>
      resolveCapabilities({
        adapterDefaults: {
          extras: { unnamespaced: true },
        },
      }),
    ).toThrow(ConfigError);

    expect(() =>
      resolveCapabilities({
        profileOverrides: {
          streaming: "yes" as unknown as boolean,
        },
      }),
    ).toThrow(ConfigError);
  });

  it("checks required capabilities and treats unknown names as false", () => {
    const descriptor = capabilities({
      streaming: true,
      tools: true,
      toolChoice: true,
      structuredOutput: true,
      reasoning: { blocks: true },
      inputModalities: { text: true, image: true },
      promptCaching: { explicitBreakpoints: true },
      tokenCounting: { estimated: true },
      usageDetails: { cacheRead: true },
      extras: { "vendor.feature": true },
    });

    expect(isCapabilitySupported(descriptor, "streaming")).toBe(true);
    expect(isCapabilitySupported(descriptor, "tools")).toBe(true);
    expect(isCapabilitySupported(descriptor, "toolChoice")).toBe(true);
    expect(isCapabilitySupported(descriptor, "structuredOutput")).toBe(true);
    expect(isCapabilitySupported(descriptor, "parallelToolCalls")).toBe(false);
    expect(isCapabilitySupported(descriptor, "reasoning")).toBe(true);
    expect(isCapabilitySupported(descriptor, "reasoning.blocks")).toBe(true);
    expect(isCapabilitySupported(descriptor, "reasoning.signatures")).toBe(
      false,
    );
    expect(isCapabilitySupported(descriptor, "input.image")).toBe(true);
    expect(isCapabilitySupported(descriptor, "image")).toBe(true);
    expect(isCapabilitySupported(descriptor, "input.audio")).toBe(false);
    expect(isCapabilitySupported(descriptor, "promptCaching")).toBe(true);
    expect(
      isCapabilitySupported(descriptor, "promptCaching.explicitBreakpoints"),
    ).toBe(true);
    expect(isCapabilitySupported(descriptor, "promptCaching.auto")).toBe(false);
    expect(isCapabilitySupported(descriptor, "tokenCounting")).toBe(true);
    expect(isCapabilitySupported(descriptor, "tokenCounting.estimated")).toBe(
      true,
    );
    expect(isCapabilitySupported(descriptor, "usage.cacheRead")).toBe(true);
    expect(isCapabilitySupported(descriptor, "usageDetails.cacheRead")).toBe(
      true,
    );
    expect(isCapabilitySupported(descriptor, "embeddings")).toBe(false);

    // Unknown capability names are unsupported, including extras.
    expect(isCapabilitySupported(descriptor, "telepathy")).toBe(false);
    expect(isCapabilitySupported(descriptor, "vendor.feature")).toBe(false);

    expect(
      missingCapabilities(descriptor, [
        "streaming",
        "parallelToolCalls",
        "embeddings",
        "telepathy",
      ]),
    ).toEqual(["parallelToolCalls", "embeddings", "telepathy"]);
    expect(
      satisfiesCapabilities(descriptor, ["streaming", "input.image"]),
    ).toBe(true);
    expect(
      satisfiesCapabilities(descriptor, ["streaming", "input.audio"]),
    ).toBe(false);

    expect(
      validateCapabilityRequirements(descriptor, ["streaming", "tools"]),
    ).toEqual({ ok: true });
    const requirementResult = validateCapabilityRequirements(descriptor, [
      "streaming",
      "embeddings",
      "telepathy",
    ]);
    expect(requirementResult.ok).toBe(false);
    if (!requirementResult.ok) {
      expect(requirementResult.missing).toEqual(["embeddings", "telepathy"]);
      expect(requirementResult.issues).toEqual([
        {
          path: "embeddings",
          message: 'Required capability "embeddings" is unsupported.',
          code: "unsupported_capability",
        },
        {
          path: "telepathy",
          message: 'Required capability "telepathy" is unsupported.',
          code: "unsupported_capability",
        },
      ]);
    }
  });
});

describe("computeCapabilityFingerprint", () => {
  const baseCapabilities = capabilities({
    streaming: true,
    tools: true,
    inputModalities: { text: true },
    extras: { "vendor.beta": false, "vendor.alpha": true },
  });

  it("produces a documented, deterministic fingerprint", () => {
    const input = {
      adapter: "openai-compatible",
      model: "gpt-test",
      capabilities: baseCapabilities,
    };
    const first = computeCapabilityFingerprint(input);

    expect(CAPABILITY_FINGERPRINT_PATTERN.test(first)).toBe(true);
    expect(isCapabilityFingerprint(first)).toBe(true);
    expect(first).toMatch(/^cf1-[0-9a-f]{64}$/);
    expect(first).toBe(
      "cf1-e0b3fbc24789f19468f261fdca6180a283846b126240347744e280b1a645e763",
    );
    expect(computeCapabilityFingerprint(input)).toBe(first);
  });

  it("is insensitive to descriptor and extras key ordering", () => {
    const reordered: CapabilityDescriptor = {
      extras: { "vendor.alpha": true, "vendor.beta": false },
      usageDetails: {
        reasoningTokens: false,
        cacheWrite: false,
        cacheRead: false,
      },
      tokenCounting: { estimated: false, provider: false },
      modelListing: false,
      batch: false,
      embeddings: false,
      promptCaching: { explicitBreakpoints: false, auto: false },
      citations: false,
      inputModalities: {
        audio: false,
        document: false,
        image: false,
        text: true,
      },
      reasoning: { summaries: false, signatures: false, blocks: false },
      structuredOutput: false,
      parallelToolCalls: false,
      toolChoice: false,
      tools: true,
      streaming: true,
    };

    expect(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: reordered,
      }),
    ).toBe(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    );
  });

  it("normalizes omitted false capabilities to the same fingerprint", () => {
    const sparse = {
      streaming: true,
      tools: true,
      inputModalities: { text: true },
      extras: { "vendor.alpha": true, "vendor.beta": false },
    } as unknown as CapabilityDescriptor;

    expect(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: sparse,
      }),
    ).toBe(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    );
  });

  it("changes when adapter, model, capabilities, or extras change", () => {
    const base = computeCapabilityFingerprint({
      adapter: "openai-compatible",
      model: "gpt-test",
      capabilities: baseCapabilities,
    });

    expect(
      computeCapabilityFingerprint({
        adapter: "anthropic",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    ).not.toBe(base);
    expect(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-other",
        capabilities: baseCapabilities,
      }),
    ).not.toBe(base);
    expect(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: { ...baseCapabilities, citations: true },
      }),
    ).not.toBe(base);
    expect(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: {
          ...baseCapabilities,
          promptCaching: { auto: true, explicitBreakpoints: false },
        },
      }),
    ).not.toBe(base);
    expect(
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: {
          ...baseCapabilities,
          extras: { "vendor.alpha": true, "vendor.gamma": true },
        },
      }),
    ).not.toBe(base);
  });

  it("rejects incomplete input and invalid descriptor extras", () => {
    expect(() =>
      computeCapabilityFingerprint({
        adapter: "",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "",
        capabilities: baseCapabilities,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: {
          ...baseCapabilities,
          extras: { unnamespaced: true },
        },
      }),
    ).toThrow(ConfigError);
  });
});

describe("createProviderIdentity", () => {
  const baseCapabilities = capabilities({ streaming: true, tools: true });

  it("computes the fingerprint from adapter, model, and capabilities", () => {
    const identity = createProviderIdentity({
      connection: "main",
      adapter: "openai-compatible",
      model: "gpt-test",
      capabilities: baseCapabilities,
    });

    expect(identity).toEqual({
      connection: "main",
      adapter: "openai-compatible",
      model: "gpt-test",
      capabilityFingerprint: computeCapabilityFingerprint({
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    });
    expect(
      CAPABILITY_FINGERPRINT_PATTERN.test(identity.capabilityFingerprint),
    ).toBe(true);
  });

  it("keeps the fingerprint stable across connections and changes it by model", () => {
    const base = createProviderIdentity({
      connection: "main",
      adapter: "openai-compatible",
      model: "gpt-test",
      capabilities: baseCapabilities,
    });
    const otherConnection = createProviderIdentity({
      connection: "backup",
      adapter: "openai-compatible",
      model: "gpt-test",
      capabilities: baseCapabilities,
    });
    const otherModel = createProviderIdentity({
      connection: "main",
      adapter: "openai-compatible",
      model: "gpt-other",
      capabilities: baseCapabilities,
    });

    expect(otherConnection).toEqual({ ...base, connection: "backup" });
    expect(otherModel.capabilityFingerprint).not.toBe(
      base.capabilityFingerprint,
    );
  });

  it("rejects blank or invalid identity fields", () => {
    expect(() =>
      createProviderIdentity({
        connection: "  ",
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createProviderIdentity({
        connection: "main",
        adapter: "",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createProviderIdentity({
        connection: "main",
        adapter: "openai-compatible",
        model: " ",
        capabilities: baseCapabilities,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      createProviderIdentity({
        connection: "bad\nconnection",
        adapter: "openai-compatible",
        model: "gpt-test",
        capabilities: baseCapabilities,
      }),
    ).toThrow(ConfigError);
  });
});

describe("provider compatibility", () => {
  it("preflights and streams an existing flat request through FakeProvider", async () => {
    const provider = new FakeProvider([{ text: "ok" }]);
    const request = preflightProviderRequest({
      model: "fake-model",
      messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
      tools: [],
      temperature: 0,
      maxOutputTokens: 16,
    });

    const events = [];
    for await (const event of provider.stream(request)) {
      events.push(event);
    }

    expect(provider.requests[0]).toBe(request);
    expect(events).toEqual([
      { type: "text_delta", text: "ok" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("throws a structured ProviderRequestError from preflight", () => {
    expect(() => preflightProviderRequest(baseRequest({ n: 2 }))).toThrow(
      ProviderRequestError,
    );

    try {
      preflightProviderRequest(baseRequest({ n: 2 }));
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderRequestError);
      const requestError = error as ProviderRequestError;
      expect(requestError.issues.some((issue) => issue.path === "n")).toBe(
        true,
      );
    }
  });

  it("rejects media input when the adapter lacks that input modality", () => {
    const result = validateProviderRequest(
      baseRequest({
        tools: [],
        messages: [
          {
            role: "user",
            parts: [
              {
                type: "image",
                source: {
                  type: "inline",
                  base64: "",
                  mediaType: "image/png",
                  bytes: 0,
                },
              },
            ],
          },
        ],
      }),
      { capabilities: capabilities({ streaming: true }) },
    );

    const issues = invalidIssues(result);
    expect(issues).toContainEqual(
      expect.objectContaining({
        path: "inputModalities.image",
        code: "unsupported_capability",
      }),
    );
  });
});
