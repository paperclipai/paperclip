import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  goals,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issueInboxArchives,
  issueRelations,
  issueTreeHolds,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

/**
 * Stale-holder recovery at every status (issue-ownership spec rev 3, T4):
 * adoption of a terminal/missing foreign holder works at any non-terminal
 * issue status except blocked — a blocked issue keeps its recovery hold and
 * is never moved out of blocked as a side effect of adoption — and a LIVE
 * foreign holder 409s checkout and release at every status: a live holder is
 * never silently cleared.
 */
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issueService stale-holder recovery at every status (T4)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-stale-any-status-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueTreeHolds);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  /** Issue assigned to the actor agent, latched to a foreign holder run. */
  async function seedLatchedIssue(params: {
    holderStatus: "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
    issueStatus: "todo" | "blocked" | "in_progress" | "in_review" | "backlog";
    withUnlatchedExecution?: boolean;
  }) {
    const companyId = randomUUID();
    const holderAgentId = randomUUID();
    const actorAgentId = randomUUID();
    const holderRunId = randomUUID();
    const actorRunId = randomUUID();
    const issueId = randomUUID();
    const holderStatus = params.holderStatus;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const agentRows = [
      {
        id: holderAgentId,
        companyId,
        name: "Holder",
        role: "engineer" as const,
        status: "active" as const,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: actorAgentId,
        companyId,
        name: "Actor",
        role: "engineer" as const,
        status: "active" as const,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ];
    await db.insert(agents).values(agentRows);
    await db.insert(heartbeatRuns).values([
      {
        id: holderRunId,
        companyId,
        agentId: holderAgentId,
        status: holderStatus,
        invocationSource: "manual",
        startedAt: holderStatus === "running" ? new Date() : null,
        finishedAt: holderStatus === "running" ? null : new Date(),
      },
      {
        id: actorRunId,
        companyId,
        agentId: actorAgentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date(),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale holder at any status",
      status: params.issueStatus,
      priority: "high",
      assigneeAgentId: actorAgentId,
      checkoutRunId: params.withUnlatchedExecution ? null : holderRunId,
      executionRunId: params.withUnlatchedExecution ? holderRunId : holderRunId,
      executionLockedAt: new Date(),
      ...(params.issueStatus === "blocked"
        ? { unblockDescriptor: { owner: "board" as const, action: "clear the stale holder latch" }, blockedTransitionAt: new Date() }
        : {}),
    });
    return { companyId, holderAgentId, actorAgentId, holderRunId, actorRunId, issueId };
  }

  it.each(["todo", "in_review", "backlog"] as const)(
    "adopts a terminal foreign holder at %s and moves the issue to in_progress",
    async (issueStatus) => {
      const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus });

      const ownership = await svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);

      // The terminal holder is swept by the terminal-lock clears first, then
      // the unowned-adoption path claims the latch — matching the pre-T4
      // in_progress semantics, now at every non-terminal status.
      expect(ownership.checkoutRunId).toBe(seeded.actorRunId);
      expect(ownership.executionRunId).toBe(seeded.actorRunId);
      expect(ownership.adoptedFromRunId).toBeNull();
      expect(ownership.status).toBe("in_progress");
      const after = await svc.getById(seeded.issueId);
      expect(after?.checkoutRunId).toBe(seeded.actorRunId);
    },
  );

  it("declines adoption from blocked: the recovery hold survives", async () => {
    const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus: "blocked" });

    await expect(svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId))
      .rejects.toMatchObject({ status: 409 });

    // The terminal holder's latch is still swept (pre-existing behavior), but
    // the issue itself stays blocked with its recovery-hold bookkeeping.
    const after = await svc.getById(seeded.issueId);
    expect(after?.status).toBe("blocked");
    expect(after?.unblockDescriptor).not.toBeNull();
    expect(after?.blockedTransitionAt).not.toBeNull();
    expect(after?.checkoutRunId).toBeNull();
    expect(after?.executionRunId).toBeNull();
  });

  it.each(["todo", "blocked", "in_progress"] as const)(
    "refuses to adopt a LIVE foreign holder at %s: checkout 409s and the latch is untouched",
    async (issueStatus) => {
      const seeded = await seedLatchedIssue({ holderStatus: "running", issueStatus });

      await expect(svc.checkout(seeded.issueId, seeded.actorAgentId, [issueStatus], seeded.actorRunId))
        .rejects.toMatchObject({ status: 409 });
      const after = await svc.getById(seeded.issueId);
      expect(after?.checkoutRunId).toBe(seeded.holderRunId);
    },
  );

  it.each(["todo", "blocked", "in_progress"] as const)(
    "refuses an assignee release over a LIVE foreign holder at %s",
    async (issueStatus) => {
      const seeded = await seedLatchedIssue({ holderStatus: "running", issueStatus });

      await expect(svc.release(seeded.issueId, seeded.actorAgentId, seeded.actorRunId))
        .rejects.toMatchObject({ status: 409 });
      const after = await svc.getById(seeded.issueId);
      expect(after?.checkoutRunId).toBe(seeded.holderRunId);
    },
  );

  it.each(["todo", "blocked"] as const)(
    "an assignee release clears a terminal foreign holder at %s",
    async (issueStatus) => {
      const seeded = await seedLatchedIssue({ holderStatus: "succeeded", issueStatus });

      const released = await svc.release(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);

      expect(released?.checkoutRunId).toBeNull();
      expect(released?.executionRunId).toBeNull();
    },
  );

  it("the same-run latch holder owns the issue at a non-terminal status", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Holder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Creator latch held by live run",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionLockedAt: new Date(),
    });

    const ownership = await svc.assertCheckoutOwner(issueId, agentId, runId);

    expect(ownership.checkoutRunId).toBe(runId);
    expect(ownership.adoptedFromRunId).toBeNull();
  });

  it("adopts a foreign terminal executionRunId with no checkout latch at todo", async () => {
    const seeded = await seedLatchedIssue({
      holderStatus: "failed",
      issueStatus: "todo",
      withUnlatchedExecution: true,
    });

    const checkedOut = await svc.checkout(seeded.issueId, seeded.actorAgentId, ["todo"], seeded.actorRunId);

    expect(checkedOut.checkoutRunId).toBe(seeded.actorRunId);
    expect(checkedOut.executionRunId).toBe(seeded.actorRunId);
    expect(checkedOut.status).toBe("in_progress");
  });

  it("checkout with an explicit blocked expected-status clears stale blocked bookkeeping (route-guarded path)", async () => {
    const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus: "blocked" });

    const checkedOut = await svc.checkout(seeded.issueId, seeded.actorAgentId, ["blocked"], seeded.actorRunId);

    expect(checkedOut.status).toBe("in_progress");
    expect(checkedOut.unblockDescriptor).toBeNull();
    expect(checkedOut.blockedTransitionAt).toBeNull();
  });

  /** Open blocker issue related to the seeded issue with a "blocks" relation. */
  async function seedUnresolvedBlocker(seeded: { companyId: string; issueId: string }) {
    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId,
      companyId: seeded.companyId,
      title: "Unresolved blocker",
      status: "todo",
      priority: "medium",
    });
    await db.insert(issueRelations).values({
      companyId: seeded.companyId,
      issueId: blockerId,
      relatedIssueId: seeded.issueId,
      type: "blocks",
    });
    return blockerId;
  }

  it("declines widened adoption while the issue has unresolved blockers: the todo issue stays todo", async () => {
    const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus: "todo" });
    await seedUnresolvedBlocker(seeded);

    await expect(svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId))
      .rejects.toMatchObject({ status: 409 });

    // The latch was swept (terminal holder), but the widened adoption was
    // declined by the dependency-readiness gate: no status move, no new locks.
    const after = await svc.getById(seeded.issueId);
    expect(after?.status).toBe("todo");
    expect(after?.checkoutRunId).toBeNull();
    expect(after?.executionRunId).toBeNull();
  });

  it("declines widened adoption while a subtree pause hold is active: the todo issue stays todo", async () => {
    const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus: "todo" });
    const treeControl = issueTreeControlService(db);
    const created = await treeControl.createHold(seeded.companyId, seeded.issueId, {
      mode: "pause",
      reason: "operator pause",
      actor: { actorType: "user", actorId: "board-user", userId: "board-user" },
    });
    expect(created.hold.status).toBe("active");

    await expect(svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId))
      .rejects.toMatchObject({ status: 409 });

    const after = await svc.getById(seeded.issueId);
    expect(after?.status).toBe("todo");
    expect(after?.checkoutRunId).toBeNull();
    expect(after?.executionRunId).toBeNull();
  });

  it("in_progress adoption still proceeds with unresolved blockers: locks only, no transition", async () => {
    const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus: "in_progress" });
    await seedUnresolvedBlocker(seeded);

    const ownership = await svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);

    expect(ownership.checkoutRunId).toBe(seeded.actorRunId);
    const after = await svc.getById(seeded.issueId);
    expect(after?.status).toBe("in_progress");
  });

  it("in_progress adoption still proceeds under an active pause hold: locks only, no transition", async () => {
    const seeded = await seedLatchedIssue({ holderStatus: "failed", issueStatus: "in_progress" });
    const treeControl = issueTreeControlService(db);
    await treeControl.createHold(seeded.companyId, seeded.issueId, {
      mode: "pause",
      reason: "operator pause",
      actor: { actorType: "user", actorId: "board-user", userId: "board-user" },
    });

    const ownership = await svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);

    expect(ownership.checkoutRunId).toBe(seeded.actorRunId);
    const after = await svc.getById(seeded.issueId);
    expect(after?.status).toBe("in_progress");
  });
});
