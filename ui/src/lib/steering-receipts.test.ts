import { describe, expect, it } from "vitest";
import type { HeartbeatRunEvent } from "@paperclipai/shared";
import { steeringReceiptLabels, steeringReceiptsFromEvents } from "./steering-receipts";

const event = (eventType: string, kind: string, itemId: string, turnId = "turn-1") =>
  ({ eventType, payload: { prpEvent: { eventType, itemId, turnId, payload: { kind } } } }) as unknown as HeartbeatRunEvent;
const input = (turnId?: string) => event("item.started", "userMessage", "provider-item", turnId);
const steer = (id: string) => event("item.completed", "steering_acknowledgement", `turn-1:steer:${id}`);

describe("steering receipts", () => {
  it("marks a message as seen only once the model took it as input", () => {
    expect([...steeringReceiptsFromEvents([input(), steer("ape")])]).toEqual([["ape", "delivered"]]);
    expect([...steeringReceiptsFromEvents([input(), steer("ape"), input(), steer("alligator")])])
      .toEqual([["ape", "seen"], ["alligator", "delivered"]]);
  });

  it("accepts a read that arrives before its acknowledgement and ignores a repeated acknowledgement", () => {
    expect([...steeringReceiptsFromEvents([input(), input(), steer("ape"), steer("ape")])]).toEqual([["ape", "seen"]]);
  });

  it("does not let the input of another turn mark a message as seen", () => {
    expect([...steeringReceiptsFromEvents([input(), steer("ape"), input("turn-2"), input("turn-2")])])
      .toEqual([["ape", "delivered"]]);
  });

  it("labels only messages that joined the live run", () => {
    const comments = [
      { id: "ape", steeredIntoRunId: "run-1" },
      { id: "claude", steeredIntoRunId: "run-1", steeringAcknowledged: true },
      { id: "sending", steeredIntoRunId: "run-1", steeringAcknowledged: false },
      { id: "old", steeredIntoRunId: "run-0", steeringAcknowledged: true },
      { id: "plain" },
    ];
    const receipts = new Map([["ape", "seen" as const]]);
    expect([...steeringReceiptLabels({ comments, runId: "run-1", agentName: "Carl", receipts })])
      .toEqual([["ape", "Seen by Carl"], ["claude", "Delivered"]]);
    expect(steeringReceiptLabels({ comments, runId: null, agentName: "Carl", receipts }).size).toBe(0);
  });
});
