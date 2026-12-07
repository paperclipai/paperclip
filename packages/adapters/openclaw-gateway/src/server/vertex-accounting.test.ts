import { describe, expect, it, vi } from "vitest";
import { createVertexAccounting, readVertexBilling } from "./vertex-accounting.js";

export const billing = {
  model: "gemini-3.8-flash", location: "eu", rateCards: [
    { version: "eu-2026-12", validFrom: "2026-12-01T00:00:00Z", validUntil: "2027-01-01T00:00:00Z",
      inputUsdPerMillion: "0.825", cachedInputUsdPerMillion: "0.0825", outputUsdPerMillion: "4.125", evidence: "Published non-global standard rates" },
    { version: "eu-2027-01", validFrom: "2027-01-01T00:00:00Z", validUntil: "2027-02-01T00:00:00Z",
      inputUsdPerMillion: "1.65", cachedInputUsdPerMillion: "0.165", outputUsdPerMillion: "8.25", evidence: "Published non-global standard rates from January" },
  ],
};
export const key = "agent:main:paperclip:run:run-1";
export const message = (id = "message-1", timestamp = Date.parse("2026-12-07T10:00:00Z")) => ({
  event: "session.message", payload: { sessionKey: key, messageId: id,
    message: { role: "assistant", provider: "google-vertex", model: billing.model, timestamp,
      __openclaw: { runId: "run-1" }, content: [{ text: "Private text must not enter the receipt" }],
      usage: { input: 80, cacheRead: 20, cacheWrite: 0, output: 15, cost: { total: 0 }, usageReport: { state: "available" } } } },
});
const settings = () => readVertexBilling(billing, Date.parse("2026-12-07"))!;

describe("OpenClaw Vertex accounting", () => {
  it("prices disjoint input/cache/output, includes thoughts once and deduplicates messages", async () => {
    const onUsage = vi.fn(async () => {});
    const a = createVertexAccounting({ settings: settings(), sessionKey: key, runId: "run-1",
      trackedRunIds: new Set(["run-1"]), onUsage, onFailure: vi.fn() });
    a.event(message()); a.event(message());
    a.event({ ...message("foreign"), payload: { ...message().payload, sessionKey: "another-session" } });
    const result = await a.finish(true);
    expect(result).toMatchObject({ provider: "google-vertex", biller: "google-vertex", billingType: "api",
      costUsdExact: "0.000129525", costStatus: "estimated", complete: true,
      usage: { inputTokens: 80, cachedInputTokens: 20, outputTokens: 15, cacheWriteTokens: 0 } });
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(onUsage.mock.calls)).not.toContain("Private text");
    a.event(message("after-close"));
    expect(onUsage).toHaveBeenCalledTimes(2);
  });

  it("selects rates by each message's timestamp across the announced price change", async () => {
    const a = createVertexAccounting({ settings: settings(), sessionKey: key, runId: "run-1",
      trackedRunIds: new Set(["run-1"]), onUsage: async () => {}, onFailure: vi.fn() });
    a.event(message("dec", Date.parse("2026-12-31T23:59:59Z")));
    a.event(message("jan", Date.parse("2027-01-01T00:00:00Z")));
    const r = await a.finish(true);
    expect(r.costUsdExact).toBe("0.000388575");
    expect(r.pricingProvenance?.evidence).toContain("eu-2026-12");
    expect(r.pricingProvenance?.evidence).toContain("eu-2027-01");
  });

  it("retains observed output and refuses completeness when a message receipt is missing", async () => {
    const a = createVertexAccounting({ settings: settings(), sessionKey: key, runId: "run-1",
      trackedRunIds: new Set(["run-1"]), onUsage: async () => {}, onFailure: vi.fn() });
    a.event({ event: "agent", payload: { sessionKey: key, runId: "run-1", stream: "usage", data: { outputTokens: 30 } } });
    a.event(message());
    expect(await a.finish(true)).toMatchObject({ complete: false, usage: { outputTokens: 30 }, costUsdExact: "0.000129525" });
  });

  it.each(["unknown-model", "bad-counter", "unavailable"])("stops on %s and keeps known spend", async kind => {
    const onFailure = vi.fn();
    const a = createVertexAccounting({ settings: settings(), sessionKey: key, runId: "run-1",
      trackedRunIds: new Set(["run-1"]), onUsage: async () => {}, onFailure });
    a.event(message());
    const bad = message("bad");
    if (kind === "unknown-model") bad.payload.message.model = "unknown";
    if (kind === "bad-counter") bad.payload.message.usage.input = -1;
    if (kind === "unavailable") bad.payload.message.usage.usageReport.state = "unavailable";
    a.event(bad);
    await expect(a.finish(true)).rejects.toThrow();
    expect(await a.partial()).toMatchObject({ costUsdExact: "0.000129525", complete: false });
    expect(onFailure).toHaveBeenCalled();
  });

  it("does not swallow checkpoint sink failure", async () => {
    const onFailure = vi.fn();
    const a = createVertexAccounting({ settings: settings(), sessionKey: key, runId: "run-1",
      trackedRunIds: new Set(["run-1"]), onUsage: async () => { throw new Error("ledger unavailable"); }, onFailure });
    a.event(message());
    await expect(a.finish(true)).rejects.toThrow("ledger unavailable");
    expect(onFailure).toHaveBeenCalled();
  });

  it("rejects expired, overlapping, zero and ambiguous rate cards before dispatch", () => {
    expect(() => readVertexBilling(billing, Date.parse("2027-02-01"))).toThrow("No current");
    expect(() => readVertexBilling({ ...billing, rateCards: [billing.rateCards[0], billing.rateCards[0]] })).toThrow("overlap");
    expect(() => readVertexBilling({ ...billing, rateCards: [{ ...billing.rateCards[0], inputUsdPerMillion: "0" }] })).toThrow("positive");
    expect(() => readVertexBilling({ ...billing, location: "global" })).toThrow("non-global");
  });
});
