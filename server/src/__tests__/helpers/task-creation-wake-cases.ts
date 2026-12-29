import { eq } from "drizzle-orm";
import { expect, it, type Mock } from "vitest";
import { agents, agentWakeupRequests, heartbeatRuns, issues, principalPermissionGrants, type Db } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { heartbeatService } from "../../services/heartbeat.js";
import type { PaperclipRunnerToolAuthority } from "../../services/native-runtime/paperclip-runner-tool-authority.js";

type WakeFixture = {
  db: Db;
  companyId: string;
  agentId: string;
  issueId: string;
  authority: PaperclipRunnerToolAuthority;
  enqueueWakeup: Mock;
};

export function registerTaskCreationWakeCases(fixture: () => Promise<WakeFixture>) {
  it("returns the committed task and skipped wake when the assignee is paused", async () => {
    const { db, companyId, agentId, issueId, authority, enqueueWakeup } = await fixture();
    const [assignee] = await db.insert(agents).values({
      companyId, name: "Reviewer", role: "general", status: "paused", adapterType: "paperclip_runner",
    }).returning();
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "agent", principalId: agentId, permissionKey: "tasks:assign",
    });
    enqueueWakeup.mockImplementation(heartbeatService(db).wakeup);
    const call = {
      tool: "create_task",
      callId: "delegate",
      arguments: { idempotencyKey: "delegate", title: "Review", assigneeActorId: assignee!.id },
    };
    const receipt = await authority.execute(call) as { task: { id: string } };
    expect(receipt).toMatchObject({
      disposition: "applied",
      task: { status: "todo", assigneeActorId: assignee!.id },
      scheduledWakeIds: [],
      wake: { status: "skipped", reason: "agent.not_invokable" },
    });
    await expect(authority.execute({ ...call, callId: "retry" })).resolves.toEqual(receipt);

    expect(await db.select().from(issues).where(eq(issues.parentId, issueId))).toMatchObject([
      { id: receipt.task.id, assigneeAgentId: assignee!.id, status: "todo", executionRunId: null },
    ]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, assignee!.id)))
      .toContainEqual(expect.objectContaining({
        status: "skipped",
        reason: "agent.not_invokable",
        runId: null,
        idempotencyKey: `created-child:${receipt.task.id}`,
      }));
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, assignee!.id))).toHaveLength(0);
  });

  it.each([
    conflict("Agent is not invokable in its current state", { reason: "pending_approval" }),
    new Error("Queue unavailable"),
  ])("propagates other wake errors after task creation: %s", async error => {
    const { authority, enqueueWakeup } = await fixture();
    enqueueWakeup.mockRejectedValue(error);
    await expect(authority.execute({
      tool: "create_task",
      callId: "conflict",
      arguments: { idempotencyKey: "conflict", title: "Review" },
    })).rejects.toBe(error);
  });
}
