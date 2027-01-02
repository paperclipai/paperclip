import { describe, expect, it } from "vitest";
import { createCodexGatewayCostCollector } from "./codex-gateway-cost.js";

describe("Codex gateway cost receipts", () => {
  it("does not settle a receipt from an earlier turn on the same ACP client", () => {
    const collector = createCodexGatewayCostCollector();
    const sessionId = "fixture-session";
    function settle(runId: string, wireId: number, promptId: string, amount: string) {
      collector.begin(runId, sessionId);
      collector.observe("outbound", { id: wireId, method: "session/prompt", params: { sessionId } });
      collector.observe("inbound", {
        id: wireId,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 2, thoughtTokens: 0, totalTokens: 12 },
          _meta: { paperclipCodexUsage: { sessionId, promptId, cost: { amount, currency: "USD" } } },
        },
      });
      return collector.finish(runId);
    }

    expect(settle("run-1", 1, "prompt-1", "0.001")).toMatchObject({ costUsd: 0.001 });
    expect(settle("run-2", 2, "prompt-1", "0.001")).toBeNull();
    expect(settle("run-3", 3, "prompt-3", "0.040")).toMatchObject({ costUsd: 0.04 });
  });
});
