import * as mainExports from "@mini-agent/providers";
import { describe, expect, it } from "vitest";

describe("shared transport public exports", () => {
  it("exposes the transport API from the main providers entry", () => {
    expect(mainExports).toHaveProperty("ProviderHttpTransport");
    expect(mainExports).toHaveProperty("parseProviderSseStream");
    expect(mainExports).toHaveProperty("readProviderJsonStream");
    expect(mainExports).toHaveProperty("DEFAULT_PROVIDER_TRANSPORT_LIMITS");
  });

  it("does not leak internal transport helpers", () => {
    for (const internal of [
      "resolveProviderTransportLimits",
      "resolveLimit",
      "bytesStream",
      "createTestContext",
      "readChunkWithAbort",
      "cancelReader",
      "releaseReader",
      "concatBytes",
      "abortReason",
      "throwIfAborted",
      "createFetchError",
      "createStreamReadError",
      "createProtocolError",
      "createHttpStatusError",
      "toProviderErrorOptions",
      "sanitizeAndBoundRequestId",
      "extractRequestId",
      "parseRetryAfterHeader",
      "isTimeoutLikeError",
      "errorMessageForTransport",
    ]) {
      expect(mainExports, internal).not.toHaveProperty(internal);
    }
  });
});
