import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { PersistedExecutionWaitRefusal } from "../deferred-execution-wait.js";
import { heartbeatService } from "../heartbeat.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

describe("native create_task wakeup refusal handling", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("create-task-paused-");
    db = createDb(temporary.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  async function seed(assigneeStatus: string) {
    const companyId = randomUUID();
    const callerId = randomUUID();
    const assigneeId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paused Delegation",
      issuePrefix: `P${companyId.slice(0, 6)}`,
    });
    await db.insert(agents).values([
      {
        id: callerId,
        companyId,
        name: "Coordinator",
        role: "ceo",
        status: "active",
        adapterType: "paperclip_runner",
      },
      {
        id: assigneeId,
        companyId,
        name: "Intake Queue",
        role: "general",
        status: assigneeStatus,
        adapterType: "paperclip_runner",
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Coordinate work",
      status: "in_progress",
      assigneeAgentId: callerId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: callerId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    return { companyId, callerId, assigneeId, issueId, runId };
  }

  it("returns the created task without error when a paused assignee rejects immediate wakeup", async () => {
    const f = await seed("paused");
    const heartbeat = heartbeatService(db);
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: f.companyId,
      agentId: f.callerId,
      issueId: f.issueId,
      runId: f.runId,
      enqueueWakeup: (agentId, options) => heartbeat.wakeup(agentId, options),
    });

    const call = {
      tool: "create_task",
      callId: "paused-delegate-1",
      arguments: {
        idempotencyKey: "paused-delegate-1",
        title: "Collect request for human review",
        assigneeActorId: f.assigneeId,
      },
    };

    const receipt = await authority.execute(call) as {
      disposition: string;
      scheduledWakeIds: string[];
      wake: { status: string; reason: string; message: string };
      task: { id: string; status: string; assigneeActorId: string };
    };

    expect(receipt).toMatchObject({
      disposition: "applied",
      scheduledWakeIds: [],
      wake: {
        status: "skipped",
        reason: "paused",
        message: "Agent is not invokable in its current state",
      },
      task: {
        status: "todo",
        assigneeActorId: f.assigneeId,
      },
    });

    const children = await db.select().from(issues).where(eq(issues.parentId, f.issueId));
    expect(children).toHaveLength(1);
    expect(children[0]!.id).toBe(receipt.task.id);

    const wakeRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, f.companyId),
          eq(agentWakeupRequests.agentId, f.assigneeId),
        ),
      );
    expect(wakeRows).toHaveLength(1);
    expect(wakeRows[0]).toMatchObject({
      status: "skipped",
      reason: "agent.not_invokable",
      idempotencyKey: `created-child:${receipt.task.id}`,
    });

    const replay = await authority.execute({ ...call, callId: "paused-delegate-replay" });
    expect(replay).toMatchObject({
      disposition: "applied",
      scheduledWakeIds: [],
      wake: {
        status: "skipped",
        reason: "paused",
      },
      task: {
        id: receipt.task.id,
      },
    });
    expect(await db.select().from(issues).where(eq(issues.parentId, f.issueId))).toHaveLength(1);
  });

  it("reports deferred wake status when enqueueWakeup persists an execution wait refusal", async () => {
    const f = await seed("paused");
    const enqueueWakeup = vi.fn().mockRejectedValue(
      new PersistedExecutionWaitRefusal("Agent is not invokable in its current state", {
        status: "paused",
        reason: "paused",
      }),
    );
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: f.companyId,
      agentId: f.callerId,
      issueId: f.issueId,
      runId: f.runId,
      enqueueWakeup,
    });

    const receipt = await authority.execute({
      tool: "create_task",
      callId: "deferred-wait-1",
      arguments: {
        idempotencyKey: "deferred-wait-1",
        title: "Wait for resume",
        assigneeActorId: f.assigneeId,
      },
    }) as {
      disposition: string;
      scheduledWakeIds: string[];
      wake: { status: string; reason: string; message: string };
      task: { id: string };
    };

    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(receipt).toMatchObject({
      disposition: "applied",
      scheduledWakeIds: [],
      wake: {
        status: "deferred",
        reason: "paused",
        message: "Agent is not invokable in its current state",
      },
    });
    expect(await db.select().from(issues).where(eq(issues.parentId, f.issueId))).toHaveLength(1);
  });

  it("still propagates non-409 wakeup failures so idempotent replay can repair dispatch", async () => {
    const f = await seed("active");
    const enqueueWakeup = vi
      .fn()
      .mockRejectedValueOnce(new Error("queue unavailable"))
      .mockResolvedValueOnce({ id: randomUUID() });
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: f.companyId,
      agentId: f.callerId,
      issueId: f.issueId,
      runId: f.runId,
      enqueueWakeup,
    });

    const call = {
      tool: "create_task",
      callId: "transient-wake-1",
      arguments: {
        idempotencyKey: "transient-wake-1",
        title: "Transient dispatch failure",
        assigneeActorId: f.assigneeId,
      },
    };

    await expect(authority.execute(call)).rejects.toThrow("queue unavailable");
    const repaired = await authority.execute({ ...call, callId: "transient-wake-2" }) as {
      scheduledWakeIds: string[];
      task: { id: string };
    };
    expect(repaired.scheduledWakeIds).toEqual([`created-child:${repaired.task.id}`]);
    expect(repaired).not.toHaveProperty("wake");
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(await db.select().from(issues).where(eq(issues.parentId, f.issueId))).toHaveLength(1);
  });
});
