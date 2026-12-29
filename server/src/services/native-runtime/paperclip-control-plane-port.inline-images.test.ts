import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";

const { appendHeartbeatRunEventMock, appendHeartbeatRunEventBatchMock } = vi.hoisted(() => ({
  appendHeartbeatRunEventMock: vi.fn(),
  appendHeartbeatRunEventBatchMock: vi.fn(),
}));

vi.mock("../heartbeat-run-events.js", () => ({
  appendHeartbeatRunEvent: appendHeartbeatRunEventMock,
  appendHeartbeatRunEventBatch: appendHeartbeatRunEventBatchMock,
}));

vi.mock("../live-events.js", () => ({
  publishLiveEvent: vi.fn(),
}));

vi.mock("../run-platform-diagnostics.js", () => ({
  extractRunPlatformDiagnosticsFromEvent: () => [],
  recordRunPlatformDiagnostics: vi.fn(),
}));

import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";

const BINDING = {
  companyId: "00000000-0000-4000-8000-000000000001",
  issueId: "00000000-0000-4000-8000-000000000002",
  runId: "00000000-0000-4000-8000-000000000003",
  agentId: "00000000-0000-4000-8000-000000000004",
  sessionId: "session-1",
  completionContractId: "00000000-0000-4000-8000-000000000005",
  completionContractSha256: "a".repeat(64),
  sourceInstanceId: "runner-1",
  controlPlaneSourceInstanceId: "cp-1",
};

function makeDelta(seq: number, text: string): PrpEvent {
  return {
    schema: "paperclip.prp.event.v1",
    schemaVersion: 1,
    priority: 1,
    runId: BINDING.runId,
    normalizedSessionId: BINDING.sessionId,
    sourceKind: "runner",
    sourceInstanceId: BINDING.sourceInstanceId,
    sourceEventId: `evt-${seq}`,
    sourceSeq: seq,
    emittedAt: "2026-12-28T00:00:00.000Z",
    eventType: "item.delta",
    turnId: "turn-1",
    itemId: "item-1",
    payload: {
      itemId: "item-1",
      kind: "agentMessage",
      text,
    },
  } as unknown as PrpEvent;
}

afterEach(() => {
  appendHeartbeatRunEventMock.mockReset();
  appendHeartbeatRunEventBatchMock.mockReset();
});

describe("PaperclipControlPlanePort inline image ordering and replay safety", () => {
  it("preserves FIFO streaming order when an image upload is slower than following text deltas", async () => {
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });

    const committedBatches: Array<Array<{ payload: unknown; canonicalPayload: unknown }>> = [];
    let nextSeq = 1;
    appendHeartbeatRunEventBatchMock.mockImplementation(async (_db: unknown, inputs: Array<{ payload: unknown; nativeSource?: { canonicalPayload: unknown; sourceSeq: number } }>) => {
      committedBatches.push(
        inputs.map((entry) => ({
          payload: entry.payload,
          canonicalPayload: entry.nativeSource?.canonicalPayload,
        })),
      );
      return inputs.map((entry) => ({
        row: {
          seq: nextSeq++,
          eventType: "item.delta",
          stream: "system",
          level: "info",
          message: null,
          payload: entry.payload,
          createdAt: new Date(),
        },
        disposition: "committed" as const,
        highestContiguousSourceSeq: entry.nativeSource?.sourceSeq ?? 0,
      }));
    });

    const port = new PaperclipControlPlanePort({} as Db, BINDING, {
      materializeInlineImages: async (text) => {
        await uploadGate;
        return text.replace(
          ".paperclip/inline-images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
          "/api/attachments/att-1/content",
        );
      },
      streamingBatchMs: 5,
    });

    const controller = new AbortController();
    // Caller starts streaming appends synchronously without awaiting the first receipt.
    const p1 = port.appendEvent(
      makeDelta(1, "\n\n![img](.paperclip/inline-images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)\n\n"),
      { signal: controller.signal, streaming: true },
    );
    const p2 = port.appendEvent(makeDelta(2, "Following paragraph."), {
      signal: controller.signal,
      streaming: true,
    });

    // Give the event loop a tick so any racing non-queued path would have committed p2 first.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(committedBatches).toHaveLength(0);

    releaseUpload();
    await Promise.all([p1, p2]);

    const committedEvents = committedBatches.flat();
    expect(committedEvents).toHaveLength(2);
    const first = committedEvents[0]!;
    const second = committedEvents[1]!;

    // Order is strictly preserved: image delta commits before following text delta.
    expect(((first.payload as { prpEvent: { payload: { text: string } } }).prpEvent).payload.text).toBe(
      "\n\n![img](/api/attachments/att-1/content)\n\n",
    );
    expect(((second.payload as { prpEvent: { payload: { text: string } } }).prpEvent).payload.text).toBe(
      "Following paragraph.",
    );

    // Canonical payload for replay conflict checking stays pre-rewrite so restarts never conflict.
    expect(((first.canonicalPayload as { payload: { text: string } }).payload.text)).toBe(
      "\n\n![img](.paperclip/inline-images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)\n\n",
    );
  });

  it("keeps canonicalPayload identical across restarts even if attachment URLs differ", async () => {
    const recordedCanonicals: unknown[] = [];
    appendHeartbeatRunEventMock.mockImplementation(async (_db: unknown, input: { payload: unknown; nativeSource?: { canonicalPayload: unknown; sourceSeq: number } }) => {
      recordedCanonicals.push(input.nativeSource?.canonicalPayload);
      return {
        row: {
          seq: 1,
          eventType: "item.completed",
          stream: "system",
          level: "info",
          message: null,
          payload: input.payload,
          createdAt: new Date(),
        },
        disposition: "committed" as const,
        highestContiguousSourceSeq: 1,
      };
    });

    const completedEvent: PrpEvent = {
      ...makeDelta(1, "Before\n\n![img](.paperclip/inline-images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png)\n\nAfter"),
      eventType: "item.completed",
    } as unknown as PrpEvent;

    const portBeforeRestart = new PaperclipControlPlanePort({} as Db, BINDING, {
      materializeInlineImages: async (text) =>
        text.replace(
          ".paperclip/inline-images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png",
          "/api/attachments/att-old/content",
        ),
    });
    const portAfterRestart = new PaperclipControlPlanePort({} as Db, BINDING, {
      materializeInlineImages: async (text) =>
        text.replace(
          ".paperclip/inline-images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png",
          "/api/attachments/att-new/content",
        ),
    });

    const controller = new AbortController();
    await portBeforeRestart.appendEvent(completedEvent, { signal: controller.signal });
    await portAfterRestart.appendEvent(completedEvent, { signal: controller.signal });

    expect(recordedCanonicals).toHaveLength(2);
    expect(recordedCanonicals[0]).toEqual(recordedCanonicals[1]);
  });
});
