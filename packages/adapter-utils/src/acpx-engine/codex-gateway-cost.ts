import type { UsageSummary } from "../types.js";

type Receipt = { promptId: string; costUsd: number; usage: UsageSummary };
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/.test(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseReceipt(value: unknown, sessionId: string): Receipt | null {
  const result = record(value);
  const receipt = record(record(result._meta).paperclipCodexUsage);
  if (result.stopReason !== "end_turn" || receipt.sessionId !== sessionId || !id(receipt.promptId)) return null;
  const { amount, currency } = record(receipt.cost);
  if (currency !== "USD" || typeof amount !== "string" || !/^(?:0|[1-9]\d{0,6})(?:\.\d{1,9})?$/.test(amount)) return null;
  const { inputTokens, cachedReadTokens, outputTokens, thoughtTokens, totalTokens } = record(result.usage);
  if (!count(inputTokens) || !count(cachedReadTokens) || !count(outputTokens) || !count(thoughtTokens) || !count(totalTokens) ||
      inputTokens + cachedReadTokens + outputTokens !== totalTokens || thoughtTokens > outputTokens) return null;
  return {
    promptId: receipt.promptId,
    costUsd: Number(amount),
    usage: { inputTokens, outputTokens, cachedInputTokens: cachedReadTokens },
  };
}

/** Observe only the prompt sent for this run, never an unsolicited or replayed receipt. */
export function createCodexGatewayCostCollector() {
  let active: { runId: string; sessionId: string; wireId?: string | number; invalid: boolean; receipt: Receipt | null } | null = null;
  let previous: { sessionId: string; promptId: string } | undefined;
  return {
    begin(runId: string, sessionId: string) {
      active = { runId, sessionId, invalid: false, receipt: null };
    },
    observe(direction: "inbound" | "outbound", value: unknown) {
      if (!active || active.invalid) return;
      const message = record(value);
      if (direction === "outbound") {
        if (message.method !== "session/prompt" || record(message.params).sessionId !== active.sessionId) return;
        if (active.wireId !== undefined || !(id(message.id) || count(message.id))) { active.invalid = true; return; }
        active.wireId = message.id;
        return;
      }
      if (active.wireId === undefined || message.id !== active.wireId || message.method !== undefined) return;
      const receipt = message.error === undefined ? parseReceipt(message.result, active.sessionId) : null;
      if (!receipt || (previous?.sessionId === active.sessionId && previous.promptId === receipt.promptId) ||
          (active.receipt && JSON.stringify(active.receipt) !== JSON.stringify(receipt))) {
        active.invalid = true;
        return;
      }
      active.receipt = receipt;
    },
    finish(runId: string) {
      if (!active || active.runId !== runId) return null;
      const { sessionId, invalid, receipt } = active;
      active = null;
      if (invalid || !receipt) return null;
      previous = { sessionId, promptId: receipt.promptId };
      return receipt;
    },
  };
}
