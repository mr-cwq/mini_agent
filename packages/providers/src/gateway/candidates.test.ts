import { describe, expect, it } from "vitest";
import {
  evaluateGatewayCandidate,
  gatewayOutputReserve,
} from "./candidates.js";
import { createGatewayHarness, gatewayRequest } from "./test-harness.js";

function harness() {
  return createGatewayHarness({
    providers: { primary: {} },
    models: {
      a: {
        connection: "primary",
        model: "model-a",
        maxOutputTokens: 7,
      },
    },
    roles: { main: { candidates: ["a"] } },
    behaviors: { "model-a": async function* () {} },
  });
}

describe("gateway candidate budget extension seam", () => {
  it("reserves the explicit output limit over profile defaults", () => {
    const { factory } = harness();
    const candidate = factory.resolveProfile("a");
    expect(gatewayOutputReserve(gatewayRequest(), candidate)).toBe(7);
    expect(
      gatewayOutputReserve(gatewayRequest({ maxOutputTokens: 3 }), candidate),
    ).toBe(3);
  });

  it("filters candidates rejected by the budget hook after context fit", () => {
    const { factory, runtime } = harness();
    const candidate = factory.resolveProfile("a");
    const reserves: number[] = [];
    const result = evaluateGatewayCandidate(candidate, {
      roleRequiredCapabilities: [],
      requestRequiredCapabilities: [],
      requestRequiredModalities: [],
      inputTokens: 10,
      requestMaxOutputTokens: 3,
      runtime,
      checkBudget: (_candidate, reserve) => {
        reserves.push(reserve);
        return false;
      },
    });

    expect(reserves).toEqual([3]);
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.filtered).toMatchObject({
        profile: "a",
        reason: "budget",
      });
    }
  });
});
