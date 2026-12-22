import { eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  toolActionDeliveries,
  toolActionRequests,
  toolPolicies,
} from "@paperclipai/db";
import { toolActionDeliveryService } from "../services/tool-action-delivery.js";
import {
  createRunFixture,
  createTestToolGatewayService,
  createToolGatewayDbHarness,
  describeToolGatewayEmbeddedPostgres,
  runSessionInput,
} from "./helpers/tool-gateway-service-harness.js";

describeToolGatewayEmbeddedPostgres("tool gateway service: batch action approvals", () => {
  const h = createToolGatewayDbHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = h.db;
  });

  it("instructs agents to batch independent approval-required actions in the same turn, executes approved items immediately while holding wakeup until all 3 settle, and ignores unrelated pending ask_user_questions", async () => {
    const { company, agent, issue, run } = await createRunFixture(db);
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Ask first",
      policyType: "require_approval",
      selectors: { toolName: "mcp-remote-fixture:update_note" },
    });
    await db.insert(issueThreadInteractions).values({
      companyId: company.id,
      issueId: issue.id,
      kind: "ask_user_questions",
      status: "pending",
      title: "Earlier open question",
      payload: {
        version: 1,
        questions: [
          {
            id: "tone",
            prompt: "Which tone should we use?",
            selectionMode: "single",
            required: true,
            options: [{ id: "brief", label: "Brief" }],
          },
        ],
      },
    });

    const wakeup = vi.fn(async (agentId: string, input: any) =>
      (
        await db
          .insert(agentWakeupRequests)
          .values({
            companyId: company.id,
            agentId,
            source: input.source,
            idempotencyKey: input.idempotencyKey,
            payload: input.payload,
          })
          .returning()
      )[0] as any,
    );
    const delivery = toolActionDeliveryService(db, { wakeup });
    const gateway = createTestToolGatewayService(db, { onToolActionSettled: delivery.deliver });
    const session = await gateway.createSession(runSessionInput(company, agent, run));

    for (const noteId of ["batch-1", "batch-2", "batch-3"]) {
      await expect(
        gateway.executeTool({
          sessionToken: session.token,
          tool: "mcp-remote-fixture:update_note",
          parameters: { noteId, body: `reply for ${noteId}` },
        }),
      ).rejects.toMatchObject({
        reasonCode: "approval_required",
        details: {
          instructions: expect.stringMatching(/same turn.*batch/i),
        },
      });
    }

    const requests = await db.select().from(toolActionRequests);
    expect(requests).toHaveLength(3);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run.id));

    const approvedFirst = await gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: requests[0].id,
      actor: { userId: "reviewer" },
    });
    expect(approvedFirst.status).toBe("executed");
    expect(wakeup).not.toHaveBeenCalled();

    await gateway.declineActionRequest({
      companyId: company.id,
      issueId: issue.id,
      interactionId: requests[1].interactionId!,
      actionRequestId: requests[1].id,
      reason: "Skip second reply",
      actor: { userId: "reviewer" },
    });
    expect(wakeup).not.toHaveBeenCalled();

    const approvedThird = await gateway.approveActionRequest({
      companyId: company.id,
      actionRequestId: requests[2].id,
      actor: { userId: "reviewer" },
    });
    expect(approvedThird.status).toBe("executed");
    expect(wakeup).toHaveBeenCalledTimes(1);

    const payload = wakeup.mock.calls[0][1].payload;
    expect(payload.toolActionOutcomeCount).toBe(3);
    expect(payload.interactionIds).toHaveLength(3);
    expect(payload.toolActions).toHaveLength(3);
    expect(payload.toolActions.map((a: any) => a.executionStatus).sort()).toEqual([
      "executed",
      "executed",
      "rejected",
    ]);
    expect((await db.select().from(toolActionDeliveries)).every((row) => row.deliveredAt)).toBe(true);
  });
});
