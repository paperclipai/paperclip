import { describe, expect, it } from "vitest";
import type { BoardEventView, LiveEvent } from "@paperclipai/shared";
import {
  buildBoardEventLiveActivityPayload,
  publishCommittedBoardEvent,
} from "../services/headless-board-events-write.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";

function makeBoardEvent(
  overrides: Partial<BoardEventView> = {},
): BoardEventView {
  return {
    cursor: "evt_42",
    seq: 42,
    type: "comment.posted",
    companyId: "company-live-sync-test",
    channel: "general",
    issueId: "11111111-1111-4111-8111-111111111111",
    identifier: "DEM-1",
    actor: {
      type: "user",
      id: "local-board",
      name: null,
      profile: "ci-bot",
    },
    payload: {
      commentId: "22222222-2222-4222-8222-222222222222",
      body: "unit tests brown",
    },
    createdAt: "2026-12-02T16:00:00.000Z",
    ...overrides,
  };
}

describe("headless board events live sync", () => {
  it("maps comment.posted board events to structured issue activity.logged live events", () => {
    const received: LiveEvent[] = [];
    const unsubscribe = subscribeCompanyLiveEvents("company-live-sync-test", (event) => {
      received.push(event);
    });

    try {
      publishCommittedBoardEvent(makeBoardEvent());
    } finally {
      unsubscribe();
    }

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      companyId: "company-live-sync-test",
      type: "activity.logged",
      payload: {
        action: "board.comment.posted",
        entityType: "issue",
        entityId: "11111111-1111-4111-8111-111111111111",
        actorType: "user",
        actorId: "local-board",
        boardEventSeq: 42,
        boardEventCursor: "evt_42",
        boardEventType: "comment.posted",
        channel: "general",
        issueId: "11111111-1111-4111-8111-111111111111",
        identifier: "DEM-1",
        details: {
          identifier: "DEM-1",
          channel: "general",
          actorProfile: "ci-bot",
          commentId: "22222222-2222-4222-8222-222222222222",
          boardEventType: "comment.posted",
          boardEventSeq: 42,
          boardEventCursor: "evt_42",
          source: "headless",
        },
      },
    });
  });

  it("maps interaction and approval board events to their canonical live actions", () => {
    expect(
      buildBoardEventLiveActivityPayload(
        makeBoardEvent({ type: "interaction.created", payload: { interactionId: "int-1" } }),
      ),
    ).toMatchObject({
      action: "issue.thread_interaction_created",
      entityType: "issue",
      entityId: "11111111-1111-4111-8111-111111111111",
    });

    expect(
      buildBoardEventLiveActivityPayload(
        makeBoardEvent({ type: "interaction.resolved", payload: { interactionId: "int-1" } }),
      ),
    ).toMatchObject({
      action: "issue.thread_interaction_resolved",
      entityType: "issue",
      entityId: "11111111-1111-4111-8111-111111111111",
    });

    expect(
      buildBoardEventLiveActivityPayload(
        makeBoardEvent({
          type: "approval.resolved",
          issueId: null,
          identifier: null,
          payload: { approvalId: "approval-1" },
        }),
      ),
    ).toMatchObject({
      action: "approval.decided",
      entityType: "approval",
      entityId: "approval-1",
    });
  });

  it("maps task queue, workflow, and dependency board events onto the target issue", () => {
    for (const type of [
      "task.claimed",
      "task.completed",
      "task.failed",
      "task.dependencies_changed",
      "labels.changed",
    ] as const) {
      expect(
        buildBoardEventLiveActivityPayload(makeBoardEvent({ type, payload: {} })),
      ).toMatchObject({
        action: `board.${type}`,
        entityType: "issue",
        entityId: "11111111-1111-4111-8111-111111111111",
        details: expect.objectContaining({
          identifier: "DEM-1",
          boardEventType: type,
          source: "headless",
        }),
      });
    }
  });
});
