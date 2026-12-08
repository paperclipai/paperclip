import { describe, expect, it } from "vitest";
import {
  copilotAiCredits,
  copilotUsageSince,
  inferCopilotProvider,
  parseCopilotUsageFile,
  readSavedCopilotUsage,
  type CopilotUsageReport,
} from "./usage.js";

const resumedRunUsage = {
  totalPremiumRequestCost: 2,
  totalUserRequests: 3,
  totalNanoAiu: 1_172_300_000,
  tokenDetails: { input: { tokenCount: 56925 }, output: { tokenCount: 88 } },
  modelMetrics: {
    "claude-haiku-5.5": {
      requests: { count: 3, cost: 2 },
      usage: {
        inputTokens: 56925,
        outputTokens: 88,
        cacheReadTokens: 28404,
        cacheWriteTokens: 28515,
        reasoningTokens: 12,
      },
    },
  },
};

describe("parseCopilotUsageFile", () => {
  it("moves cache reads out of the input total and keeps cache writes as a subset of it", () => {
    const report = parseCopilotUsageFile(JSON.stringify(resumedRunUsage));

    expect(report?.usage).toEqual({
      inputTokens: 28521,
      cachedInputTokens: 28404,
      cacheWriteTokens: 28515,
      outputTokens: 88,
    });
    expect(report?.nanoAiu).toBe(1_172_300_000);
    expect(copilotAiCredits(report as CopilotUsageReport)).toBeCloseTo(1.1723, 6);
    expect(report?.premiumRequestCost).toBe(2);
  });

  it("sums every model when Auto routed to several", () => {
    const report = parseCopilotUsageFile(
      JSON.stringify({
        modelMetrics: {
          "mai-code-2-flash": { usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0 } },
          "claude-haiku-5.5": { usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 20 } },
        },
      }),
    );

    expect(report?.usage).toEqual({ inputTokens: 110, cachedInputTokens: 40, cacheWriteTokens: 20, outputTokens: 15 });
    expect(report?.nanoAiu).toBeNull();
    expect(report?.premiumRequestCost).toBeNull();
  });

  it("never reports negative input when the cache read exceeds the reported input", () => {
    const report = parseCopilotUsageFile(
      JSON.stringify({ modelMetrics: { m: { usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 9 } } } }),
    );

    expect(report?.usage.inputTokens).toBe(0);
  });

  it("returns null for malformed, empty or token-less files", () => {
    expect(parseCopilotUsageFile("")).toBeNull();
    expect(parseCopilotUsageFile("{oops")).toBeNull();
    expect(parseCopilotUsageFile("[]")).toBeNull();
    expect(parseCopilotUsageFile(JSON.stringify({ totalNanoAiu: 5 }))).toBeNull();
    expect(parseCopilotUsageFile(JSON.stringify({ modelMetrics: { m: { usage: {} } } }))).toBeNull();
  });
});

describe("copilotUsageSince", () => {
  const report = (
    tokens: [input: number, cached: number, written: number, output: number],
    nanoAiu: number | null,
    premiumRequestCost: number | null,
  ): CopilotUsageReport => ({
    usage: { inputTokens: tokens[0], cachedInputTokens: tokens[1], cacheWriteTokens: tokens[2], outputTokens: tokens[3] },
    nanoAiu,
    premiumRequestCost,
  });

  const afterFirstRun = report([47_155, 205_629, 47_137, 716], 581_575_050, 1);
  const afterSecondRun = report([109_619, 1_195_852, 109_550, 4_565], 1_955_916_900, 2);

  it("returns the report unchanged when the session had reported nothing", () => {
    expect(copilotUsageSince(afterFirstRun, null)).toBe(afterFirstRun);
  });

  it("subtracts every counter, including cache writes and credits, to leave just the new run", () => {
    expect(copilotUsageSince(afterSecondRun, afterFirstRun)).toEqual(
      report([62_464, 990_223, 62_413, 3_849], 1_374_341_850, 1),
    );
  });

  it("subtracts credits exactly instead of through floating-point fractions", () => {
    const since = copilotUsageSince(afterSecondRun, afterFirstRun);

    expect(copilotAiCredits(since)).toBe(1.37434185);
  });

  it("treats a counter that went down as restarted", () => {
    const restarted = report([10, 4, 3, 2], 5, 0.25);

    expect(copilotUsageSince(restarted, afterFirstRun)).toEqual(restarted);
  });

  it("keeps a figure unknown when Copilot did not report it, or reports it only now", () => {
    expect(copilotUsageSince(report([5, 0, 0, 1], null, null), report([2, 0, 0, 1], 9, 1))).toMatchObject({
      nanoAiu: null,
      premiumRequestCost: null,
    });
    expect(copilotUsageSince(report([5, 0, 0, 1], 9, 1), report([2, 0, 0, 1], null, null))).toMatchObject({
      nanoAiu: 9,
      premiumRequestCost: 1,
    });
  });
});

describe("readSavedCopilotUsage", () => {
  it("round-trips a report through JSON", () => {
    const saved: CopilotUsageReport = {
      usage: { inputTokens: 1, cachedInputTokens: 2, cacheWriteTokens: 3, outputTokens: 4 },
      nanoAiu: 5,
      premiumRequestCost: 0.33,
    };

    expect(readSavedCopilotUsage(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(readSavedCopilotUsage({ ...saved, nanoAiu: null, premiumRequestCost: null })).toMatchObject({
      nanoAiu: null,
      premiumRequestCost: null,
    });
  });

  it("ignores anything that is not a complete, non-negative set of token counts", () => {
    const tokens = { inputTokens: 1, cachedInputTokens: 2, cacheWriteTokens: 3, outputTokens: 4 };

    for (const junk of [
      undefined,
      null,
      "totals",
      [],
      {},
      { usage: { ...tokens, outputTokens: "4" } },
      { usage: { ...tokens, inputTokens: -1 } },
      { usage: { ...tokens, cacheWriteTokens: Number.NaN } },
      { usage: { inputTokens: 1, outputTokens: 4 } },
    ]) {
      expect(readSavedCopilotUsage(junk)).toBeNull();
    }
  });
});

describe("inferCopilotProvider", () => {
  it.each([
    ["claude-sonnet-5.5", "anthropic"],
    ["gpt-6.2-sol", "openai"],
    ["o4-mini", "openai"],
    ["gemini-4-neon", "google"],
    ["grok-4.7", "xai"],
    ["mai-code-2", "microsoft"],
    ["auto", "github"],
    ["", "github"],
  ])("maps %s to %s", (model, provider) => {
    expect(inferCopilotProvider(model)).toBe(provider);
  });

  it("treats a missing model as GitHub", () => {
    expect(inferCopilotProvider(null)).toBe("github");
    expect(inferCopilotProvider(undefined)).toBe("github");
  });
});
