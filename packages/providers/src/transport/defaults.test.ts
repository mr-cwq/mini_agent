import { ProviderError } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { readProviderJsonStream } from "./json.js";
import { parseProviderSseStream } from "./sse.js";
import { bytesStream, encodeText } from "./test-helpers.js";

async function captureFailure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected operation to reject.");
}

describe("default transport bounds", () => {
  it("enforces the 1 MiB default SSE line bound", async () => {
    const maxLineBytes = 1_048_576;
    const fixture = bytesStream([`data: ${"a".repeat(maxLineBytes - 6 + 1)}`], {
      holdOpen: true,
    });

    const error = await captureFailure(async () => {
      for await (const _event of parseProviderSseStream(fixture.stream)) {
        // Should fail before yielding.
      }
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toContain("1");
    expect((error as ProviderError).message).toContain("line exceeded");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("enforces the 4 MiB default SSE event bound", async () => {
    const maxLineBytes = 1_048_576;
    const payload = "b".repeat(maxLineBytes - 6);
    const chunks = Array.from({ length: 5 }, () => `data: ${payload}\n`);
    const fixture = bytesStream(chunks, { holdOpen: true });

    const error = await captureFailure(async () => {
      for await (const _event of parseProviderSseStream(fixture.stream)) {
        // Should fail before dispatching a 5 MiB event.
      }
    });

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toContain("event exceeded");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });

  it("enforces the 16 MiB default JSON body bound", async () => {
    const megabyte = encodeText("x".repeat(1_048_576));
    const chunks = Array.from({ length: 17 }, () => megabyte);
    const fixture = bytesStream(chunks, { holdOpen: true });

    const error = await captureFailure(() =>
      readProviderJsonStream(fixture.stream),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ category: "protocol", retryable: false });
    expect((error as ProviderError).message).toContain("16777216");
    expect(fixture.state.cancelCalls).toBeGreaterThanOrEqual(1);
  });
});
