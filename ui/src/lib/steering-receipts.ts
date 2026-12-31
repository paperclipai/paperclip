import type { HeartbeatRunEvent } from "@paperclipai/shared";

export type SteeringReceipt = "delivered" | "seen";

export interface SteeringReceiptComment {
  id: string;
  authorAgentId?: string | null;
  steeredIntoRunId?: string | null;
  steeringAcknowledged?: boolean;
}

const STEER_ITEM = /:steer:(.+)$/;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function steeringReceiptsFromEvents(events: readonly HeartbeatRunEvent[]): Map<string, SteeringReceipt> {
  const receipts = new Map<string, SteeringReceipt>();
  const unread: Array<{ id: string; turnId: unknown }> = [];
  const inputs = new Map<unknown, number>();
  const earlyReads = new Map<unknown, number>();
  for (const event of events) {
    const envelope = record(record(event.payload).prpEvent);
    const kind = record(envelope.payload).kind;
    const turnId = envelope.turnId ?? null;
    if (event.eventType === "item.completed" && kind === "steering_acknowledgement") {
      const id = STEER_ITEM.exec(typeof envelope.itemId === "string" ? envelope.itemId : "")?.[1];
      if (!id || receipts.has(id)) continue;
      const early = earlyReads.get(turnId) ?? 0;
      receipts.set(id, early > 0 ? "seen" : "delivered");
      if (early > 0) earlyReads.set(turnId, early - 1);
      else unread.push({ id, turnId });
    } else if (event.eventType === "item.started" && kind === "userMessage") {
      const count = (inputs.get(turnId) ?? 0) + 1;
      inputs.set(turnId, count);
      if (count === 1) continue;
      const index = unread.findIndex((entry) => entry.turnId === turnId);
      if (index >= 0) receipts.set(unread.splice(index, 1)[0]!.id, "seen");
      else earlyReads.set(turnId, (earlyReads.get(turnId) ?? 0) + 1);
    }
  }
  return receipts;
}

export function steeringReceiptLabels(input: {
  comments: readonly SteeringReceiptComment[];
  runId: string | null | undefined;
  agentName: string | null | undefined;
  receipts: ReadonlyMap<string, SteeringReceipt> | undefined;
}): Map<string, string> {
  const labels = new Map<string, string>();
  if (!input.runId) return labels;
  for (const comment of input.comments) {
    if (comment.authorAgentId || comment.steeredIntoRunId !== input.runId) continue;
    const receipt = input.receipts?.get(comment.id) ?? (comment.steeringAcknowledged ? "delivered" : null);
    if (receipt) labels.set(comment.id, receipt === "seen" ? `Seen by ${input.agentName ?? "the agent"}` : "Delivered");
  }
  return labels;
}
