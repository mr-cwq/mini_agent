import { describe, expect, it } from "vitest";
import { parseArguments } from "./cli.ts";

describe("eval CLI arguments", () => {
  it("defaults to an offline run", () => {
    expect(parseArguments([])).toEqual({
      live: false,
      update: false,
      list: false,
      help: false,
    });
  });

  it("parses the run flags", () => {
    expect(parseArguments(["--live", "--update", "--list"])).toMatchObject({
      live: true,
      update: true,
      list: true,
    });
  });

  it("accepts a scenario name in both forms", () => {
    expect(parseArguments(["--scenario", "harness-smoke"]).scenarioName).toBe(
      "harness-smoke",
    );
    expect(parseArguments(["--scenario=harness-smoke"]).scenarioName).toBe(
      "harness-smoke",
    );
  });

  it("ignores a leading argument separator", () => {
    expect(parseArguments(["--", "--list"]).list).toBe(true);
  });

  it("reports help without exiting", () => {
    expect(parseArguments(["--help"]).help).toBe(true);
    expect(parseArguments(["-h"]).help).toBe(true);
  });

  it("rejects a missing, empty, or unknown option", () => {
    expect(() => parseArguments(["--scenario"])).toThrow(
      /--scenario requires a scenario name/i,
    );
    expect(() => parseArguments(["--scenario="])).toThrow(
      /--scenario requires a scenario name/i,
    );
    expect(() => parseArguments(["--nope"])).toThrow(/unknown option/i);
  });
});
