import { describe, expect, it } from "vitest";
import {
  boundRawFinishReason,
  FINISH_REASONS,
  normalizeFinishReason,
} from "./events.js";
import { MAX_RAW_FINISH_REASON_LENGTH } from "./limits.js";

describe("finish reason normalization", () => {
  it("exposes the normalized finish reason vocabulary", () => {
    expect([...FINISH_REASONS]).toEqual([
      "stop",
      "tool_calls",
      "length",
      "content_filter",
      "cancelled",
      "incomplete",
      "error",
    ]);
  });

  it("maps provider finish reasons onto the normalized union", () => {
    const cases: Array<[string | null | undefined, string | null]> = [
      ["stop", "stop"],
      ["tool_calls", "tool_calls"],
      ["function_call", "tool_calls"],
      ["length", "length"],
      ["max_tokens", "length"],
      ["content_filter", "content_filter"],
      ["cancelled", "cancelled"],
      ["canceled", "cancelled"],
      ["incomplete", "incomplete"],
      ["error", "error"],
      ["future_reason", "incomplete"],
      ["", null],
      [null, null],
      [undefined, null],
    ];

    for (const [raw, expected] of cases) {
      expect(normalizeFinishReason(raw), String(raw)).toBe(expected);
    }
  });

  it("bounds raw finish reasons and drops empty values", () => {
    expect(boundRawFinishReason(null)).toBeUndefined();
    expect(boundRawFinishReason("   ")).toBeUndefined();
    expect(boundRawFinishReason("stop")).toBe("stop");

    const bounded = boundRawFinishReason("x".repeat(1_000));
    expect(bounded).toHaveLength(MAX_RAW_FINISH_REASON_LENGTH);
    expect(bounded?.startsWith("x")).toBe(true);
    expect(bounded?.endsWith("…")).toBe(true);
  });
});
