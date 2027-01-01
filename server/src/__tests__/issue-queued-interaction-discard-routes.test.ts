import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  issueQuestionResponseDeliveries,
  issueThreadInteractions,
} from "@paperclipai/db";
import { hasQueuedInteractionResponse } from "../services/queued-interaction-response.js";
import {
  buildQuestionResponseDeliveryEnvelope,
  questionResponseDeliveryService,
} from "../services/question-response-delivery.js";
import { nativeSha256 } from "../services/native-runtime/canonical.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import {
  createIssueQueuedCommentsHarness,
  type QueuedCommentsDb,
} from "./helpers/issue-queued-comments-harness.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("queued interaction response discard routes", () => {
  const h = createIssueQueuedCommentsHarness("paperclip-queued-interaction-discard-");
  let db!: QueuedCommentsDb;
  beforeAll(() => {
    db = h.db;
  });
  const { app, seedQueue } = h;

  async function seedQueuedAnsweredQuestion() {
    const seeded = await seedQueue();
    await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.id, seeded.wakeId));
    const interactionId = randomUUID();
    const resolvedAt = new Date("2026-08-22T15:05:00.000Z");
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      kind: "ask_user_questions",
      status: "answered",
      createdByAgentId: seeded.agentId,
      sourceRunId: seeded.runId,
      resolvedByUserId: "queue-owner",
      resolvedAt,
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      title: null,
      payload: {
        version: 1,
        questions: [
          {
            id: "goal",
            prompt: "What are you building?",
            selectionMode: "single",
            required: true,
            options: [{ id: "shop", label: "A shop" }],
          },
        ],
      } as never,
      result: {
        version: 1,
        answers: [{ questionId: "goal", optionIds: ["shop"] }],
      } as never,
    });
    const wakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId: seeded.companyId,
      agentId: seeded.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      status: "deferred_issue_execution",
      requestedByActorType: "system",
      requestedByActorId: "recovery",
      requestedAt: new Date("2026-08-22T15:05:02.000Z"),
      payload: {
        issueId: seeded.issueId,
        mutation: "interaction",
        interactionId,
        interactionStatus: "answered",
        _paperclipWakeContext: {
          issueId: seeded.issueId,
          interactionId,
          interactionKind: "ask_user_questions",
          interactionStatus: "answered",
          source: "issue.interaction_continuation_recovery",
        },
      },
    });
    return { ...seeded, interactionId, wakeId };
  }

  it("discards a queued ask_user_questions response from the composer queue for its author", async () => {
    const seeded = await seedQueuedAnsweredQuestion();
    const path = `/api/issues/${seeded.issueId}/queued-comments`;
    const viewer = app(seeded.companyId, "other-operator");
    const seen = await request(viewer).get(path).expect(200);
    expect(seen.body.entries[0]).toMatchObject({ canDiscard: false });
    expect(
      (
        await request(viewer)
          .delete(`${path}/${seeded.interactionId}`)
          .send({ queueId: seen.body.queueId, revision: seen.body.revision })
      ).status,
    ).toBeGreaterThanOrEqual(400);

    const client = app(seeded.companyId);
    const queue = await request(client).get(path).expect(200);
    expect(queue.body.entries).toEqual([
      expect.objectContaining({
        canEdit: false,
        canDiscard: true,
        source: expect.objectContaining({
          interactionId: seeded.interactionId,
          summary: "Answered: Questions",
        }),
      }),
    ]);
    const discarded = await request(client)
      .delete(`${path}/${seeded.interactionId}`)
      .send({ queueId: queue.body.queueId, revision: queue.body.revision })
      .expect(200);
    expect(discarded.body.entries).toEqual([]);
    expect((await request(client).get(path).expect(200)).body.entries).toEqual([]);
    expect(
      (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, seeded.wakeId)))[0]
        .status,
    ).toBe("cancelled");
    expect(
      await hasQueuedInteractionResponse(db, seeded.companyId, seeded.issueId, seeded.agentId),
    ).toBe(false);
    expect(
      (
        await db
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, seeded.interactionId))
      )[0].status,
    ).toBe("answered");
  });

  it("settles an unfinished question delivery and blocks retries after a queued ask_user_questions response is discarded", async () => {
    const seeded = await seedQueuedAnsweredQuestion();
    const [interaction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, seeded.interactionId));
    await db.insert(issueQuestionResponseDeliveries).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      interactionId: seeded.interactionId,
      sourceRunId: seeded.runId,
      correlationId: `question-response:${seeded.interactionId}`,
      payloadSha256: nativeSha256(buildQuestionResponseDeliveryEnvelope(interaction as never)),
      status: "pending",
    });

    // Control: before discard, a valid delivery reaches heartbeat.wakeup.
    const controlWakeup = vi.fn(async () => null);
    await questionResponseDeliveryService(db, {
      heartbeat: { wakeup: controlWakeup, cancelRun: vi.fn(async () => null) },
    }).deliver(seeded.interactionId);
    expect(controlWakeup).toHaveBeenCalledTimes(1);

    // Put the delivery back in an unfinished delivering state, then discard from the queue.
    await db
      .update(issueQuestionResponseDeliveries)
      .set({ status: "delivering", lastErrorCode: null })
      .where(eq(issueQuestionResponseDeliveries.interactionId, seeded.interactionId));
    const client = app(seeded.companyId);
    const path = `/api/issues/${seeded.issueId}/queued-comments`;
    const queue = await request(client).get(path).expect(200);
    await request(client)
      .delete(`${path}/${seeded.interactionId}`)
      .send({ queueId: queue.body.queueId, revision: queue.body.revision })
      .expect(200);

    const [settled] = await db
      .select()
      .from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, seeded.interactionId));
    expect(settled).toMatchObject({
      status: "failed",
      lastErrorCode: "queued_comment_discarded",
    });

    // Even if a retry reclaims the delivery row, the discarded wake marker blocks re-enqueueing.
    await db
      .update(issueQuestionResponseDeliveries)
      .set({ status: "pending", lastErrorCode: null })
      .where(eq(issueQuestionResponseDeliveries.interactionId, seeded.interactionId));
    const retryWakeup = vi.fn(async () => null);
    const outcome = await questionResponseDeliveryService(db, {
      heartbeat: { wakeup: retryWakeup, cancelRun: vi.fn(async () => null) },
    }).deliver(seeded.interactionId);
    expect(retryWakeup).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "failed", mode: null, targetRunId: null });
    const [afterRetry] = await db
      .select()
      .from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, seeded.interactionId));
    expect(afterRetry).toMatchObject({
      status: "failed",
      lastErrorCode: "queued_comment_discarded",
    });
    expect((await request(client).get(path).expect(200)).body.entries).toEqual([]);
  });
});
