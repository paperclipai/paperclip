import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  externalObjectMentions,
  externalObjects,
  heartbeatRuns,
  issueComments,
  nativeRunFinalizations,
} from "@paperclipai/db";
import {
  finalizeNativeRun,
  recoverCommittedNativeReviewResponse,
} from "./native-run-finalizer.js";
import {
  db,
  seedPriorCompletionReview,
  seedWaitTurn,
  useExternalChatWaitHarness,
} from "./__tests__/external-chat-wait-harness.js";

describe("native review response external object mention sync", () => {
  useExternalChatWaitHarness();

  it("syncs GitHub PR mentions into external_objects when recoverCommittedNativeReviewResponse materializes a comment", async () => {
    const prUrl = "https://github.com/paperclipai/paperclip/pull/27134";
    const fixture = await seedWaitTurn("telegram", [], {
      summary: `Opened ${prUrl} for review.`,
    });
    await seedPriorCompletionReview(fixture);
    await finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: false,
    });
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, fixture.runId));

    const [coordinator] = await db
      .select()
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, fixture.runId));
    expect(coordinator?.phase).toBe("committed");

    expect(
      await recoverCommittedNativeReviewResponse(db, {
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        runId: fixture.runId,
        decisionId: coordinator!.decisionId!,
        resultId: coordinator!.resultId!,
        assessmentId: coordinator!.assessmentId!,
        onlyWhenDue: true,
      }),
    ).toBe(true);

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.createdByRunId, fixture.runId));
    expect(comments).toHaveLength(1);

    const mentions = await db
      .select({
        sourceRecordId: externalObjectMentions.sourceRecordId,
        sourceKind: externalObjectMentions.sourceKind,
        externalId: externalObjects.externalId,
      })
      .from(externalObjectMentions)
      .innerJoin(
        externalObjects,
        eq(externalObjectMentions.objectId, externalObjects.id),
      )
      .where(
        and(
          eq(externalObjectMentions.companyId, fixture.companyId),
          eq(externalObjectMentions.sourceIssueId, fixture.issueId),
          eq(externalObjectMentions.sourceRecordId, comments[0]!.id),
        ),
      );
    expect(mentions).toEqual([
      {
        sourceKind: "comment",
        sourceRecordId: comments[0]!.id,
        externalId: "paperclipai/paperclip#pull/27134",
      },
    ]);
  });
});
