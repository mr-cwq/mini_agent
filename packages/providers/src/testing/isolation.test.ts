import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as mainExports from "@mini-agent/providers";
import * as testingExports from "@mini-agent/providers/testing";
import { describe, expect, it } from "vitest";

const TESTING_EXPORT_NAMES = [
  "MockProviderServer",
  "MockHttpServer",
  "startMockProviderServer",
  "createMockProviderServer",
  "startMockHttpServer",
  "collectProviderStream",
  "runContractScenario",
  "runProviderContractScenario",
  "runContractScenarios",
  "runProviderContractScenarios",
  "ContractAssertionError",
  "assertProviderEvents",
  "assertProviderError",
  "assertProviderUsage",
  "assertCapturedRequests",
  "assertProviderRequests",
  "assertProviderResult",
  "ManualProviderClock",
  "createManualProviderClock",
] as const;

describe("testing subpath isolation", () => {
  it("does not re-export testing helpers from the main providers entry", () => {
    expect(mainExports).toHaveProperty("FakeProvider");
    expect(mainExports).toHaveProperty("OpenAICompatibleProvider");
    for (const name of TESTING_EXPORT_NAMES) {
      expect(mainExports, name).not.toHaveProperty(name);
    }
    expect(Object.keys(mainExports)).not.toContain("testing");

    for (const name of TESTING_EXPORT_NAMES) {
      expect(testingExports, name).toHaveProperty(name);
    }
  });

  it("has no production source import of the testing subpath", () => {
    const sourceDir = fileURLToPath(new URL("../", import.meta.url));
    const productionFiles = readdirSync(sourceDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts"),
      )
      .map((entry) => entry.name);
    expect(productionFiles).toContain("fake.ts");
    expect(productionFiles).toContain("openai-compatible.ts");
    expect(productionFiles).toContain("index.ts");

    const importPattern =
      /(?:from\s+|import\s*\(\s*)["'][^"']*(?:testing)[^"']*["']/;
    for (const file of productionFiles) {
      const contents = readFileSync(`${sourceDir}${file}`, "utf8");
      expect(contents, file).not.toMatch(importPattern);
      expect(contents, file).not.toContain("MockProviderServer");
      expect(contents, file).not.toContain("ContractAssertionError");
    }
  });

  it("publishes the testing subpath alongside the unchanged main export", () => {
    const packageJsonPath = fileURLToPath(
      new URL("../../package.json", import.meta.url),
    );
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      exports?: Record<string, unknown>;
    };
    expect(packageJson.exports?.["."]).toEqual({
      types: "./dist/index.d.mts",
      import: "./dist/index.mjs",
    });
    expect(packageJson.exports?.["./testing"]).toEqual({
      types: "./dist/testing/index.d.mts",
      import: "./dist/testing/index.mjs",
    });
  });
});
