import { describe, expect, it } from "vitest";
import { adapterTokenAccounting } from "./adapter-token-certification.js";
import { NATIVE_LOST_TURN_USAGE_EVIDENCE } from "./native-runtime/native-usage-accounting.js";
import { hasCompleteTokenAccounting, preserveTokenAccounting, tokenAccountingProvenance } from "./token-usage-provenance.js";

describe("token usage provenance", () => {
  const complete = { accountingVersion: "per-run/v1", usageSource: "per_run", usageCompleteness: "complete", accountingReceiptReady: true,
    inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 };

  it("marks only complete per-run usage", () => {
    expect(tokenAccountingProvenance(complete)).toEqual({ version: "per-run/v1", completeness: "complete" });
    for (const change of [{ accountingVersion: "adapter-reported/v1" }, { usageSource: "session_delta" }, { usageCompleteness: "unverified" }, { accountingReceiptReady: false }]) {
      expect(tokenAccountingProvenance({ ...complete, ...change })).toBeUndefined();
    }
    expect(tokenAccountingProvenance(null)).toBeUndefined();
    expect(tokenAccountingProvenance([complete])).toBeUndefined();
  });

  it("marks a ready per-run receipt that the server saved for a native run", () => {
    const receipt = { usageSource: "per_run", accountingReceiptOwner: "native_producer", accountingReceiptReady: true, accountingReceiptId: "receipt-1",
      inputTokens: 120, cachedInputTokens: 40, outputTokens: 12 };
    expect(tokenAccountingProvenance(receipt)).toEqual({ version: "per-run/v1", completeness: "complete" });
    for (const change of [
      { accountingReceiptReady: false },
      { usageSource: "session_cumulative" },
      { usageSource: undefined },
      { accountingReceiptId: undefined },
      { accountingCaptureFailed: true },
      { inputTokens: undefined },
      { outputTokens: -1 },
    ]) {
      expect(tokenAccountingProvenance({ ...receipt, ...change })).toBeUndefined();
    }
    expect(tokenAccountingProvenance({ usageSource: "per_run", accountingReceiptReady: true,
      inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 })).toBeUndefined();
  });

  it("requires adapter certification for receipts without a native producer", () => {
    const receipt = { usageSource: "per_run", accountingReceiptReady: true, accountingReceiptId: "receipt-1",
      inputTokens: 120, cachedInputTokens: 40, outputTokens: 12 };
    expect(tokenAccountingProvenance(receipt)).toBeUndefined();
    expect(tokenAccountingProvenance({ ...receipt, ...adapterTokenAccounting("pi_local", "per_run", true) })).toBeUndefined();
    expect(tokenAccountingProvenance({ ...receipt, accountingReceiptOwner: "other" })).toBeUndefined();
    expect(tokenAccountingProvenance({ ...complete, accountingReceiptId: "receipt-1" })).toEqual({
      version: "per-run/v1", completeness: "complete",
    });
  });

  it("uses the native producer receipt even when the completion adapter is unverified", () => {
    const receipt = { usageSource: "per_run", accountingReceiptOwner: "native_producer", accountingReceiptReady: true, accountingReceiptId: "receipt-1",
      inputTokens: 120, cachedInputTokens: 40, outputTokens: 12 };
    expect(tokenAccountingProvenance({ ...receipt, accountingVersion: "adapter-reported/v1", usageCompleteness: "unverified" }))
      .toEqual({ version: "per-run/v1", completeness: "complete" });
    const lost = { source: "provider_reported", version: "accounting-receipt/v1", evidence: NATIVE_LOST_TURN_USAGE_EVIDENCE };
    expect(tokenAccountingProvenance({ ...receipt, pricingProvenance: lost })).toBeUndefined();
    expect(tokenAccountingProvenance({ ...receipt, accountingVersion: "adapter-reported/v1", pricingProvenance: lost })).toBeUndefined();
  });

  it("keeps the marker through a price correction", () => {
    const marked = { source: "provider_reported", tokenAccounting: { version: "per-run/v1", completeness: "complete" } };
    expect(hasCompleteTokenAccounting(marked)).toBe(true);
    expect(hasCompleteTokenAccounting({ source: "provider_reported" })).toBe(false);
    expect(preserveTokenAccounting({ source: "rate_card" }, marked)).toEqual({ source: "rate_card", tokenAccounting: marked.tokenAccounting });
    expect(preserveTokenAccounting({ source: "rate_card" }, { source: "unknown" })).toEqual({ source: "rate_card" });
  });

  it("records adapter per-run usage as unverified until the adapter is listed", () => {
    expect(adapterTokenAccounting("claude_local", "per_run", true)).toEqual({ accountingVersion: "adapter-reported/v1", usageCompleteness: "unverified" });
    expect(adapterTokenAccounting("claude_local", "per_run", false)).toEqual({ accountingVersion: "adapter-reported/v1", usageCompleteness: "partial" });
    expect(adapterTokenAccounting("claude_local", "session_cumulative", true)).toEqual({});
  });
});
