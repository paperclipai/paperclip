import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  approvals,
  companies,
  createDb,
  applyPendingMigrations,
  executionWorkspaces,
  heartbeatRuns,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import type { Issue } from "@paperclipai/shared";
import { issueService } from "../services/issues.js";
import { buildIssueGraphLivenessIncidentKey } from "../services/recovery/origins.js";

import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKER_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue blocker attention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// The inferred list() return type drops the attention fields that its rows carry at runtime.
type IssueServiceWithListProjection = Omit<ReturnType<typeof issueService>, "list"> & {
  list(
    ...args: Parameters<ReturnType<typeof issueService>["list"]>
  ): Promise<Array<Awaited<ReturnType<ReturnType<typeof issueService>["list"]>>[number] & Pick<Issue, "blockedBy" | "blockerAttention" | "blockedInboxAttention">>>;
};

describeEmbeddedPostgres("issue blocker attention", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: IssueServiceWithListProjection;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-blocker-attention-");
    db = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 6 });
    svc = issueService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function createCompany(prefix = "PBA") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const pausedAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Company ${prefix}`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: `${prefix} Agent`,
        role: "engineer",
        status: "idle",
      },
      {
        id: pausedAgentId,
        companyId,
        name: `${prefix} Paused`,
        role: "engineer",
        status: "paused",
      },
    ]);
    return { companyId, agentId, pausedAgentId };
  }

  async function insertIssue(input: {
    companyId: string;
    id?: string;
    identifier: string;
    title: string;
    status: string;
    parentId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    originKind?: string | null;
    originId?: string | null;
    originFingerprint?: string | null;
    executionState?: Record<string, unknown> | null;
    description?: string | null;
    unblockDescriptor?: { owner: { agentId: string } | { userId: string } | "board"; action: string } | null;
    ownerNotified?: boolean;
  }) {
    const id = input.id ?? randomUUID();
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      identifier: input.identifier,
      title: input.title,
      status: input.status,
      priority: "medium",
      parentId: input.parentId ?? null,
      assigneeAgentId: input.assigneeAgentId ?? null,
      assigneeUserId: input.assigneeUserId ?? null,
      originKind: input.originKind ?? "manual",
      originId: input.originId ?? null,
      originFingerprint: input.originFingerprint ?? "default",
      executionState: input.executionState ?? null,
      description: input.description ?? null,
      unblockDescriptor: input.unblockDescriptor ?? null,
      // Mirrors routable-blocked delivery: the owner was woken for this transition.
      ...(input.ownerNotified ? { blockedTransitionAt: new Date(), blockedOwnerNotifiedAt: new Date() } : {}),
    });
    return id;
  }

  async function block(input: { companyId: string; blockerIssueId: string; blockedIssueId: string }) {
    await db.insert(issueRelations).values({
      companyId: input.companyId,
      issueId: input.blockerIssueId,
      relatedIssueId: input.blockedIssueId,
      type: "blocks",
    });
  }

  async function pendingInteraction(input: {
    companyId: string;
    issueId: string;
    continuationPolicy?: string;
    dismissedAt?: Date;
  }) {
    await db.insert(issueThreadInteractions).values({
      companyId: input.companyId,
      issueId: input.issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: input.continuationPolicy ?? "wake_assignee",
      payload: { version: 1, prompt: "Proceed?" },
      dismissedAt: input.dismissedAt ?? null,
    });
  }

  async function activeRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    status?: string;
    current?: boolean;
    scheduledRetryAt?: Date;
  }) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: input.status ?? "running",
      contextSnapshot: { issueId: input.issueId },
      scheduledRetryAt: input.scheduledRetryAt,
    });
    if (input.current !== false) {
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, input.issueId));
    }
    return runId;
  }

  it("classifies a blocked parent as covered when its child has a running execution path", async () => {
    const { companyId, agentId } = await createCompany("PBC");
    const parentId = await insertIssue({ companyId, identifier: "PBC-1", title: "Parent", status: "blocked" });
    const childId = await insertIssue({
      companyId,
      identifier: "PBC-2",
      title: "Running child",
      status: "todo",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: childId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: childId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_child",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBC-2",
    });
  });

  it("classifies a blocked parent as covered when its child's wake already created a queued run that has not started", async () => {
    const { companyId, agentId } = await createCompany("PBQ");
    const parentId = await insertIssue({ companyId, identifier: "PBQ-1", title: "Parent", status: "blocked" });
    const childId = await insertIssue({
      companyId,
      identifier: "PBQ-2",
      title: "Queued child",
      status: "todo",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: childId, blockedIssueId: parentId });
    const runId = await activeRun({ companyId, agentId, issueId: childId, status: "queued", current: false });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "assignment",
      status: "queued",
      runId,
      payload: { issueId: childId },
    });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_child",
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
    });
  });

  it("classifies a blocked parent whose children are all done as covered while its own children-completed run is queued", async () => {
    const { companyId, agentId } = await createCompany("PBS");
    const parentId = await insertIssue({
      companyId,
      identifier: "PBS-1",
      title: "Parent",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    for (const identifier of ["PBS-2", "PBS-3"]) {
      const childId = await insertIssue({
        companyId,
        identifier,
        title: `Done child ${identifier}`,
        status: "done",
        parentId,
        assigneeAgentId: agentId,
      });
      await block({ companyId, blockerIssueId: childId, blockedIssueId: parentId });
    }
    await activeRun({ companyId, agentId, issueId: parentId, status: "queued" });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: null,
      unresolvedBlockerCount: 0,
      attentionBlockerCount: 0,
      blockingTreeLive: true,
      terminalBlockerIssueId: null,
    });
  });

  it("keeps a blocked issue with no unresolved blockers and no active run as needs_attention", async () => {
    const { companyId, agentId } = await createCompany("PBN");
    const parentId = await insertIssue({
      companyId,
      identifier: "PBN-1",
      title: "Parent",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const childId = await insertIssue({
      companyId,
      identifier: "PBN-2",
      title: "Done child",
      status: "done",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: childId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: parentId, status: "succeeded" });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      terminalBlockerIssueId: parentId,
    });
  });

  it("does not cover a blocked parent through a wake whose created run already finished", async () => {
    const { companyId, agentId } = await createCompany("PBF");
    const parentId = await insertIssue({ companyId, identifier: "PBF-1", title: "Parent", status: "blocked" });
    const childId = await insertIssue({
      companyId,
      identifier: "PBF-2",
      title: "Finished child run",
      status: "todo",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: childId, blockedIssueId: parentId });
    const runId = await activeRun({ companyId, agentId, issueId: childId, status: "failed", current: false });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "assignment",
      status: "queued",
      runId,
      payload: { issueId: childId },
    });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
    });
  });

  it("classifies an assigned backlog blocker leaf without a waiting path as attention-needed", async () => {
    const { companyId, agentId } = await createCompany("PBB");
    const parentId = await insertIssue({ companyId, identifier: "PBB-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBB-2",
      title: "Parked assigned blocker",
      status: "backlog",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      stalledBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBB-2",
    });
  });

  it("treats a human-owned backlog blocker as a covered waiting path", async () => {
    const { companyId } = await createCompany("PBU");
    const parentId = await insertIssue({ companyId, identifier: "PBU-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBU-2",
      title: "Human-owned parked blocker",
      status: "backlog",
      assigneeUserId: "board-user-1",
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBU-2",
    });
  });

  it("does not treat a pending interaction as a covered path when its host has no assignee", async () => {
    const { companyId } = await createCompany("PBI");
    const parentId = await insertIssue({ companyId, identifier: "PBI-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBI-2",
      title: "Assignee-less blocker with a pending interaction",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await pendingInteraction({ companyId, issueId: blockerId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBI-2",
    });
  });

  it("treats a pending interaction on an assigned, open blocker as a covered waiting path", async () => {
    const { companyId, agentId } = await createCompany("PBW");
    const parentId = await insertIssue({ companyId, identifier: "PBW-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBW-2",
      title: "Assigned blocker with a pending interaction",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await pendingInteraction({ companyId, issueId: blockerId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBW-2",
    });
  });

  it("does not treat a pending interaction as a covered path when its continuation policy cannot wake anyone", async () => {
    const { companyId, agentId } = await createCompany("PBN");
    const parentId = await insertIssue({ companyId, identifier: "PBN-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBN-2",
      title: "Assigned blocker with a non-waking pending interaction",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await pendingInteraction({ companyId, issueId: blockerId, continuationPolicy: "none" });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBN-2",
    });
  });

  it("treats a pending interaction with continuation policy wake_assignee_on_accept as a covered waiting path", async () => {
    const { companyId, agentId } = await createCompany("PBA2");
    const parentId = await insertIssue({ companyId, identifier: "PBA2-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBA2-2",
      title: "Assigned blocker with a wake_assignee_on_accept interaction",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await pendingInteraction({ companyId, issueId: blockerId, continuationPolicy: "wake_assignee_on_accept" });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBA2-2",
    });
  });

  it("keeps mixed blockers attention-required when any path lacks active work", async () => {
    const { companyId, agentId } = await createCompany("PBM");
    const parentId = await insertIssue({ companyId, identifier: "PBM-1", title: "Parent", status: "blocked" });
    const activeChildId = await insertIssue({
      companyId,
      identifier: "PBM-2",
      title: "Running child",
      status: "todo",
      parentId,
      assigneeAgentId: agentId,
    });
    const idleBlockerId = await insertIssue({
      companyId,
      identifier: "PBM-3",
      title: "Idle blocker",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: activeChildId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: idleBlockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: activeChildId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 2,
      coveredBlockerCount: 1,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBM-3",
    });
  });

  it("ignores cancelled direct children when counting unresolved blocker attention", async () => {
    const { companyId, agentId } = await createCompany("PBD");
    const parentId = await insertIssue({ companyId, identifier: "PBD-1", title: "Parent", status: "blocked" });
    const activeBlockerOneId = await insertIssue({
      companyId,
      identifier: "PBD-2",
      title: "Running dependency one",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const activeBlockerTwoId = await insertIssue({
      companyId,
      identifier: "PBD-3",
      title: "Running dependency two",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await insertIssue({
      companyId,
      identifier: "PBD-4",
      title: "Cancelled child",
      status: "cancelled",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: activeBlockerOneId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: activeBlockerTwoId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: activeBlockerOneId });
    await activeRun({ companyId, agentId, issueId: activeBlockerTwoId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 2,
      coveredBlockerCount: 2,
      stalledBlockerCount: 0,
      attentionBlockerCount: 0,
    });
    expect(parent?.blockerAttention?.sampleBlockerIdentifier).not.toBe("PBD-4");
  });

  it("flags a blocked issue that has no blocker edges at all", async () => {
    const { companyId, agentId } = await createCompany("PBE");
    const issueId = await insertIssue({
      companyId,
      identifier: "PBE-1",
      title: "Blocked in prose only",
      status: "blocked",
      assigneeAgentId: agentId,
      description: "Waiting on the vendor, no first-class blocker recorded.",
    });

    const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

    expect(issue?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 0,
      coveredBlockerCount: 0,
      stalledBlockerCount: 0,
      attentionBlockerCount: 0,
    });
  });

  it("keeps a blocked parent attention-needed when its only child was cancelled", async () => {
    const { companyId, agentId } = await createCompany("PBF");
    const parentId = await insertIssue({ companyId, identifier: "PBF-1", title: "Parent", status: "blocked" });
    await insertIssue({
      companyId,
      identifier: "PBF-2",
      title: "Cancelled child",
      status: "cancelled",
      parentId,
      assigneeAgentId: agentId,
    });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 0,
    });
  });

  it("covers recursive blocker chains when the downstream leaf has active work", async () => {
    const { companyId, agentId } = await createCompany("PBR");
    const parentId = await insertIssue({ companyId, identifier: "PBR-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({ companyId, identifier: "PBR-2", title: "Blocked dependency", status: "blocked" });
    const leafId = await insertIssue({
      companyId,
      identifier: "PBR-3",
      title: "Running leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: leafId, blockedIssueId: blockerId });
    await activeRun({ companyId, agentId, issueId: leafId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBR-3",
    });
  });

  it("does not let another company's active run cover the blocker", async () => {
    const { companyId, agentId } = await createCompany("PBS");
    const other = await createCompany("PBT");
    const parentId = await insertIssue({ companyId, identifier: "PBS-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBS-2",
      title: "Same-company blocker",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({ companyId: other.companyId, agentId: other.agentId, issueId: blockerId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBS-2",
    });
  });

  it("does not cover a blocker from a stale run the issue no longer owns", async () => {
    const { companyId, agentId } = await createCompany("PBX");
    const parentId = await insertIssue({ companyId, identifier: "PBX-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBX-2",
      title: "Previously running blocker",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: blockerId, current: false });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBX-2",
    });
  });

  it("flags a chain whose leaf is in_review without an action path as stalled", async () => {
    const { companyId, agentId } = await createCompany("PBV");
    const parentId = await insertIssue({ companyId, identifier: "PBV-1", title: "Parent", status: "blocked" });
    const reviewLeafId = await insertIssue({
      companyId,
      identifier: "PBV-2",
      title: "Stalled review leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: reviewLeafId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "stalled_review",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      stalledBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBV-2",
      sampleStalledBlockerIdentifier: "PBV-2",
    });
  });

  it("does not flag an in_review leaf as stalled when an active run is still progressing it", async () => {
    const { companyId, agentId } = await createCompany("PBW");
    const parentId = await insertIssue({ companyId, identifier: "PBW-1", title: "Parent", status: "blocked" });
    const reviewLeafId = await insertIssue({
      companyId,
      identifier: "PBW-2",
      title: "Active review leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: reviewLeafId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: reviewLeafId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      stalledBlockerCount: 0,
    });
  });

  it("flags a deep chain whose leaf is stalled in_review through multiple layers", async () => {
    const { companyId, agentId } = await createCompany("PBZ");
    const rootId = await insertIssue({ companyId, identifier: "PBZ-1", title: "Root", status: "blocked" });
    const midId = await insertIssue({ companyId, identifier: "PBZ-2", title: "Mid blocker", status: "blocked" });
    const leafId = await insertIssue({
      companyId,
      identifier: "PBZ-3",
      title: "Stalled leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: midId, blockedIssueId: rootId });
    await block({ companyId, blockerIssueId: leafId, blockedIssueId: midId });

    const root = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === rootId);

    expect(root?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "stalled_review",
      stalledBlockerCount: 1,
      sampleStalledBlockerIdentifier: "PBZ-3",
    });
  });

  it("returns the direct path and link details when an intermediate blocker is selected", async () => {
    const { companyId, agentId } = await createCompany("PBI");
    const rootId = await insertIssue({ companyId, identifier: "PBI-1", title: "Root", status: "blocked" });
    const directId = await insertIssue({
      companyId,
      identifier: "PBI-2",
      title: "Direct blocker",
      status: "blocked",
    });
    const intermediateId = await insertIssue({
      companyId,
      identifier: "PBI-3",
      title: "Stalled intermediate review",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    const leafId = await insertIssue({
      companyId,
      identifier: "PBI-4",
      title: "Downstream leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: directId, blockedIssueId: rootId });
    await block({ companyId, blockerIssueId: intermediateId, blockedIssueId: directId });
    await block({ companyId, blockerIssueId: leafId, blockedIssueId: intermediateId });

    const root = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === rootId);

    expect(root?.blockerAttention).toMatchObject({
      state: "stalled",
      directBlockerIssueId: directId,
      terminalBlockerIssueId: intermediateId,
      terminalBlocker: {
        id: intermediateId,
        identifier: "PBI-3",
        title: "Stalled intermediate review",
      },
    });
  });

  it("prefers needs_attention over stalled when the chain also has a hard attention case", async () => {
    const { companyId, agentId } = await createCompany("PBQ");
    const parentId = await insertIssue({ companyId, identifier: "PBQ-1", title: "Parent", status: "blocked" });
    const reviewLeafId = await insertIssue({
      companyId,
      identifier: "PBQ-2",
      title: "Stalled review leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    const cancelledLeafId = await insertIssue({
      companyId,
      identifier: "PBQ-3",
      title: "Cancelled blocker",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: reviewLeafId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: cancelledLeafId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      coveredBlockerCount: 0,
      stalledBlockerCount: 1,
      attentionBlockerCount: 1,
      sampleStalledBlockerIdentifier: "PBQ-2",
    });
  });

  it("treats open liveness escalation blockers as covered waiting paths", async () => {
    const { companyId, agentId } = await createCompany("PBL");
    const parentId = await insertIssue({ companyId, identifier: "PBL-1", title: "Parent", status: "blocked" });
    const cancelledLeafId = await insertIssue({
      companyId,
      identifier: "PBL-2",
      title: "Cancelled blocker",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    const incidentKey = [
      "harness_liveness",
      companyId,
      parentId,
      "blocked_by_cancelled_issue",
      cancelledLeafId,
    ].join(":");
    const escalationId = await insertIssue({
      companyId,
      identifier: "PBL-3",
      title: "Liveness escalation",
      status: "todo",
      assigneeAgentId: agentId,
      originKind: "harness_liveness_escalation",
      originId: incidentKey,
      originFingerprint: [
        "harness_liveness_leaf",
        companyId,
        "blocked_by_cancelled_issue",
        cancelledLeafId,
      ].join(":"),
    });
    await block({ companyId, blockerIssueId: cancelledLeafId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: escalationId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked,todo" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 2,
      coveredBlockerCount: 2,
      attentionBlockerCount: 0,
    });
  });

  it("does not treat cancelled liveness escalation issues as covered waiting paths", async () => {
    const { companyId, agentId } = await createCompany("PBLX");
    const parentId = await insertIssue({ companyId, identifier: "PBLX-1", title: "Parent", status: "blocked" });
    const cancelledLeafId = await insertIssue({
      companyId,
      identifier: "PBLX-2",
      title: "Cancelled blocker",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await insertIssue({
      companyId,
      identifier: "PBLX-3",
      title: "Cancelled liveness escalation",
      status: "cancelled",
      assigneeAgentId: agentId,
      originKind: "harness_liveness_escalation",
      originId: [
        "harness_liveness",
        companyId,
        parentId,
        "blocked_by_cancelled_issue",
        cancelledLeafId,
      ].join(":"),
    });
    await block({ companyId, blockerIssueId: cancelledLeafId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { attention: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockedInboxAttention).toMatchObject({
      state: "needs_attention",
      reason: "blocked_by_cancelled_issue",
      leafIssue: { id: cancelledLeafId, identifier: "PBLX-2" },
    });
  });

  it("does not treat an expired scheduled retry as actively covered work", async () => {
    const pinnedNow = new Date("2026-08-20T12:00:00.000Z");
    const expiredRetryAt = new Date(pinnedNow.getTime() - 60_000);
    const { companyId, agentId } = await createCompany("PBY");
    const parentId = await insertIssue({ companyId, identifier: "PBY-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBY-2",
      title: "Retrying blocker",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({
      companyId,
      agentId,
      issueId: blockerId,
      status: "scheduled_retry",
      scheduledRetryAt: expiredRetryAt,
    });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBY-2",
    });
  });

  it("returns blocked inbox attention for an unassigned blocker leaf and supports count/search", async () => {
    const { companyId } = await createCompany("BIA");
    const parentId = await insertIssue({ companyId, identifier: "BIA-1", title: "Blocked source", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "BIA-2",
      title: "Unassigned leaf",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });

    const rows = await svc.list(companyId, { attention: "blocked", q: "BIA-2" });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(parentId);
    expect(rows[0]?.blockedBy).toEqual([
      expect.objectContaining({ id: blockerId, identifier: "BIA-2" }),
    ]);
    expect(rows[0]?.blockedInboxAttention).toMatchObject({
      kind: "blocked",
      state: "needs_attention",
      reason: "blocked_by_unassigned_issue",
      severity: "critical",
      owner: { type: "unknown", agentId: null, userId: null },
      action: { label: "Assign blocker" },
      leafIssue: { id: blockerId, identifier: "BIA-2" },
      redaction: { secretFieldsOmitted: true },
    });
    await expect(svc.count(companyId, { attention: "blocked" })).resolves.toBe(1);
  });

  it("surfaces cancelled-blocker attention on an assigned todo source", async () => {
    const { companyId, agentId } = await createCompany("BICX");
    const sourceId = await insertIssue({
      companyId,
      identifier: "BICX-1",
      title: "Dispatch-suppressed source",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const blockerId = await insertIssue({
      companyId,
      identifier: "BICX-2",
      title: "Cancelled dependency",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: sourceId });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const source = rows.find((issue) => issue.id === sourceId);

    expect(source?.blockedInboxAttention).toMatchObject({
      kind: "blocked",
      state: "needs_attention",
      reason: "blocked_by_cancelled_issue",
      owner: { type: "agent", agentId },
      action: { label: "Replace blocker" },
      leafIssue: { id: blockerId, identifier: "BICX-2" },
    });
  });

  it("redacts external wait details from blocked inbox payloads and search", async () => {
    const { companyId } = await createCompany("BIX");
    const owner = "Private Vendor Security Team";
    const action = "Send the confidential access token for customer Alpha";
    const issueId = await insertIssue({
      companyId,
      identifier: "BIX-1",
      title: "Blocked on vendor",
      status: "blocked",
      description: [
        "Public context stays visible.",
        `external owner: ${owner}`,
        `external action: ${action}`,
        "Continue after the vendor confirms receipt.",
      ].join("\n"),
    });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const issue = rows.find((row) => row.id === issueId);

    expect(issue?.description).toContain("Public context stays visible.");
    expect(issue?.description).toContain("Continue after the vendor confirms receipt.");
    expect(issue?.description).not.toContain(owner);
    expect(issue?.description).not.toContain(action);
    expect(issue?.blockedInboxAttention).toMatchObject({
      state: "external_wait",
      reason: "external_owner_action",
      owner: { type: "external", label: null },
      action: { label: "External owner action", detail: null },
      redaction: { externalDetailsRedacted: true, secretFieldsOmitted: true },
    });
    expect(JSON.stringify(issue?.blockedInboxAttention)).not.toContain(owner);
    expect(JSON.stringify(issue?.blockedInboxAttention)).not.toContain(action);

    await expect(svc.list(companyId, { attention: "blocked", q: owner })).resolves.toEqual([]);
    await expect(svc.count(companyId, { attention: "blocked", q: action })).resolves.toBe(0);
    await expect(svc.count(companyId, { attention: "blocked", q: "Public context" })).resolves.toBe(1);
  });

  it("detects external_wait blockedInboxAttention on the normal issue list path", async () => {
    const { companyId } = await createCompany("BIXN");
    const issueId = await insertIssue({
      companyId,
      identifier: "BIXN-1",
      title: "Blocked on vendor normal list",
      status: "blocked",
      description: [
        "Waiting on external review.",
        "external owner: Vendor Security Team",
        "external action: Approve the staging certificate",
      ].join("\n"),
    });

    const rows = await svc.list(companyId, { includeBlockedInboxAttention: true });
    const issue = rows.find((row) => row.id === issueId);

    expect(issue?.description).toContain("Waiting on external review.");
    expect(issue?.blockedInboxAttention).toMatchObject({
      state: "external_wait",
      reason: "external_owner_action",
      owner: { type: "external", label: null },
      action: { label: "External owner action", detail: null },
      redaction: { externalDetailsRedacted: true, secretFieldsOmitted: true },
    });
  });

  it("excludes healthy active blockers from blocked inbox attention", async () => {
    const { companyId, agentId } = await createCompany("BIB");
    const parentId = await insertIssue({ companyId, identifier: "BIB-1", title: "Blocked source", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "BIB-2",
      title: "Running leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: blockerId });

    expect(await svc.list(companyId, { attention: "blocked" })).toEqual([]);
  });

  it("classifies assigned backlog and invalid review leaves for blocked inbox attention", async () => {
    const { companyId, agentId, pausedAgentId } = await createCompany("BIC");
    const backlogParentId = await insertIssue({ companyId, identifier: "BIC-1", title: "Blocked by parked work", status: "blocked" });
    const backlogLeafId = await insertIssue({
      companyId,
      identifier: "BIC-2",
      title: "Parked blocker",
      status: "backlog",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: backlogLeafId, blockedIssueId: backlogParentId });

    const reviewId = await insertIssue({
      companyId,
      identifier: "BIC-3",
      title: "Invalid review",
      status: "in_review",
      assigneeAgentId: agentId,
      executionState: {
        status: "pending",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: pausedAgentId },
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(backlogParentId)?.blockedInboxAttention).toMatchObject({
      reason: "blocked_by_assigned_backlog_issue",
      severity: "high",
      owner: { type: "agent", agentId },
      leafIssue: { id: backlogLeafId },
    });
    expect(byId.get(reviewId)?.blockedInboxAttention).toMatchObject({
      reason: "invalid_review_participant",
      severity: "critical",
      action: { label: "Repair review participant" },
    });
  });

  it("classifies recovery issues and missing successful-run dispositions", async () => {
    const { companyId, agentId } = await createCompany("BID");
    const sourceId = await insertIssue({ companyId, identifier: "BID-1", title: "Stopped source", status: "blocked" });
    const leafId = await insertIssue({ companyId, identifier: "BID-2", title: "Stopped leaf", status: "todo" });
    const recoveryId = await insertIssue({
      companyId,
      identifier: "BID-3",
      title: "Recovery issue",
      status: "todo",
      assigneeAgentId: agentId,
      originKind: "harness_liveness_escalation",
      originId: buildIssueGraphLivenessIncidentKey({
        companyId,
        issueId: sourceId,
        state: "blocked_by_unassigned_issue",
        blockerIssueId: leafId,
      }),
    });
    const handoffId = await insertIssue({
      companyId,
      identifier: "BID-4",
      title: "Needs disposition",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_required",
      entityType: "issue",
      entityId: handoffId,
      agentId,
      details: { sourceRunId: randomUUID(), detectedProgressSummary: "Progress was made" },
    });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(recoveryId)?.blockedInboxAttention).toMatchObject({
      state: "recovery_open",
      reason: "open_recovery_issue",
      sourceIssue: { id: sourceId },
      leafIssue: { id: leafId },
      recoveryIssue: { id: recoveryId },
    });
    expect(byId.get(handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
      owner: { type: "agent", agentId },
      action: { label: "Choose disposition" },
    });

    const handoffRunId = await activeRun({ companyId, agentId, issueId: handoffId, current: false });
    const liveRows = await svc.list(companyId, { attention: "blocked" });
    expect(liveRows.some((row) => row.id === handoffId)).toBe(false);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, handoffRunId));
    const stoppedRows = await svc.list(companyId, { attention: "blocked" });
    expect(stoppedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });

    const scheduledRetryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: scheduledRetryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      contextSnapshot: { taskId: handoffId },
      scheduledRetryAt: new Date(Date.now() + 60_000),
      scheduledRetryAttempt: 1,
    });
    const scheduledRows = await svc.list(companyId, { attention: "blocked" });
    expect(scheduledRows.some((row) => row.id === handoffId)).toBe(false);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, scheduledRetryRunId));
    const exhaustedRows = await svc.list(companyId, { attention: "blocked" });
    expect(exhaustedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });

    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_escalated",
      entityType: "issue",
      entityId: handoffId,
      agentId,
      details: { sourceRunId: randomUUID() },
    });
    const escalatedRows = await svc.list(companyId, { attention: "blocked" });
    expect(escalatedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });

    const escalatedLiveRunId = await activeRun({ companyId, agentId, issueId: handoffId, current: false });
    const escalatedLiveRows = await svc.list(companyId, { attention: "blocked" });
    expect(escalatedLiveRows.some((row) => row.id === handoffId)).toBe(false);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, escalatedLiveRunId));
    const escalatedStoppedRows = await svc.list(companyId, { attention: "blocked" });
    expect(escalatedStoppedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });
  });

  it("applies assigneeAgentId='null' as an IS NULL filter on the blocked-inbox path", async () => {
    const { companyId, agentId } = await createCompany("BAN");
    const unassignedParentId = await insertIssue({
      companyId,
      identifier: "BAN-1",
      title: "Unassigned blocked parent",
      status: "blocked",
    });
    const unassignedLeafId = await insertIssue({
      companyId,
      identifier: "BAN-2",
      title: "Unassigned leaf",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: unassignedLeafId, blockedIssueId: unassignedParentId });

    const assignedParentId = await insertIssue({
      companyId,
      identifier: "BAN-3",
      title: "Assigned blocked parent",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const assignedLeafId = await insertIssue({
      companyId,
      identifier: "BAN-4",
      title: "Unassigned leaf for assigned parent",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: assignedLeafId, blockedIssueId: assignedParentId });

    const rows = await svc.list(companyId, { attention: "blocked", assigneeAgentId: "null" });
    expect(rows.map((row) => row.id)).toEqual([unassignedParentId]);

    await expect(svc.count(companyId, { attention: "blocked", assigneeAgentId: "null" })).resolves.toBe(1);
  });

  it("applies a UUID assigneeAgentId filter on the blocked-inbox path", async () => {
    const { companyId, agentId } = await createCompany("BAU");
    const unassignedParentId = await insertIssue({
      companyId,
      identifier: "BAU-1",
      title: "Unassigned blocked parent",
      status: "blocked",
    });
    const unassignedLeafId = await insertIssue({
      companyId,
      identifier: "BAU-2",
      title: "Unassigned leaf",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: unassignedLeafId, blockedIssueId: unassignedParentId });

    const assignedParentId = await insertIssue({
      companyId,
      identifier: "BAU-3",
      title: "Assigned blocked parent",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const assignedLeafId = await insertIssue({
      companyId,
      identifier: "BAU-4",
      title: "Unassigned leaf for assigned parent",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: assignedLeafId, blockedIssueId: assignedParentId });

    const rows = await svc.list(companyId, { attention: "blocked", assigneeAgentId: agentId });
    expect(rows.map((row) => row.id)).toEqual([assignedParentId]);

    await expect(svc.count(companyId, { attention: "blocked", assigneeAgentId: agentId })).resolves.toBe(1);
  });

  it("rejects malformed assigneeAgentId filter values on the blocked-inbox path", async () => {
    const { companyId } = await createCompany("BAM");
    await expect(
      svc.list(companyId, { attention: "blocked", assigneeAgentId: "not-a-uuid" }),
    ).rejects.toThrow(/assigneeAgentId/i);
    await expect(
      svc.count(companyId, { attention: "blocked", assigneeAgentId: "not-a-uuid" }),
    ).rejects.toThrow(/assigneeAgentId/i);
  });

  it("maintains in_review attention via taskId fallbacks and partial-index recovery issues", async () => {
    const { companyId, agentId } = await createCompany("RVM");
    const strandedSourceId = await insertIssue({
      companyId, identifier: "RVM-1", title: "Stranded review", status: "in_review", assigneeAgentId: agentId,
    });
    const livenessSourceId = await insertIssue({
      companyId, identifier: "RVM-2", title: "Liveness review", status: "in_review", assigneeAgentId: agentId,
    });
    const taskIdRunReviewId = await insertIssue({
      companyId, identifier: "RVM-3", title: "TaskId active run review", status: "in_review", assigneeAgentId: agentId,
    });
    const taskIdWakeReviewId = await insertIssue({
      companyId, identifier: "RVM-4", title: "TaskId queued wake review", status: "in_review", assigneeAgentId: agentId,
    });
    const unattendedReviewId = await insertIssue({
      companyId, identifier: "RVM-5", title: "Unattended review", status: "in_review", assigneeAgentId: agentId,
    });

    await db.insert(issues).values([
      {
        companyId, identifier: "RVM-6", title: "Stranded recovery", status: "todo",
        originKind: "stranded_issue_recovery", originId: strandedSourceId,
      },
      {
        companyId, identifier: "RVM-7", title: "Liveness recovery", status: "in_progress",
        originKind: "harness_liveness_escalation",
        originId: buildIssueGraphLivenessIncidentKey({
          companyId, issueId: livenessSourceId, state: "needs_review_attention",
        }),
      },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "running", contextSnapshot: { taskId: taskIdRunReviewId },
    });
    await db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "automation", status: "queued", payload: { taskId: taskIdWakeReviewId },
    });

    const rows = await svc.list(companyId, {
      issueIds: [strandedSourceId, livenessSourceId, taskIdRunReviewId, taskIdWakeReviewId, unattendedReviewId],
    }) as Array<Issue>;
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(strandedSourceId)?.reviewAttention?.state).toBe("covered");
    expect(byId.get(strandedSourceId)?.reviewAttention?.paths.some((p) => p.kind === "recovery")).toBe(true);
    expect(byId.get(livenessSourceId)?.reviewAttention?.state).toBe("covered");
    expect(byId.get(livenessSourceId)?.reviewAttention?.paths.some((p) => p.kind === "recovery")).toBe(true);
    expect(byId.get(taskIdRunReviewId)?.reviewAttention?.state).toBe("covered");
    expect(byId.get(taskIdRunReviewId)?.reviewAttention?.paths.some((p) => p.kind === "active_run")).toBe(true);
    expect(byId.get(taskIdWakeReviewId)?.reviewAttention?.state).toBe("covered");
    expect(byId.get(taskIdWakeReviewId)?.reviewAttention?.paths.some((p) => p.kind === "queued_wake")).toBe(true);
    expect(byId.get(unattendedReviewId)?.reviewAttention?.state).toBe("stalled");
  });

  it("short-circuits Wave 2/3 when edgeCount === 0, skips workspace_operations when no done workspace blockers exist, and probes issues_active_liveness_recovery_incident_uq under force_generic_plan", async () => {
    const { companyId, agentId } = await createCompany("BPF");
    const standaloneBlockedId = await insertIssue({
      companyId,
      identifier: "BPF-1",
      title: "Standalone blocked root",
      status: "blocked",
      assigneeAgentId: agentId,
    });

    const recordedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      recordedQueries.push({
        sql: typeof args[0] === "string" ? args[0] : "",
        params: Array.isArray(args[1]) ? args[1] : [],
      });
      return Reflect.apply(origUnsafe, this, args);
    };
    try {
      const batch = await svc.listBlockerAttentionBatch(companyId, [
        {
          id: standaloneBlockedId,
          companyId,
          parentId: null,
          identifier: "BPF-1",
          title: "Standalone blocked root",
          status: "blocked",
          executionRunId: null,
          assigneeAgentId: agentId,
          assigneeUserId: null,
        },
      ]);
      expect(batch.edgeCount).toBe(0);
      expect(batch.attention.get(standaloneBlockedId)?.state).toBe("needs_attention");
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    // With 0 edges, no executionRunId and no preloaded facts: the blocked-root pre-probe finds no live work, so
    // the root is judged by its own waiting path: the fused recursive graph query + activeWakeRows, plus
    // interactions, approvals, recovery, recovery actions, agents, queued runs and unblock owner (0 workspace_operations!).
    {
      // No separate `listPendingFinalizeBlockerIssueIds` round-trip runs, and the
      // fused recursive graph query short-circuits `workspace_operations` to 0 loops
      // when no `done` workspace blockers exist.
      const separateWorkspaceOpQueries = recordedQueries.filter(
        (q) => q.sql.includes("workspace_operations") && !q.sql.toLowerCase().includes("with recursive"),
      );
      expect(separateWorkspaceOpQueries).toHaveLength(0);
      const recursiveGraphQuery = recordedQueries.find(
        (q) => q.sql.includes("workspace_operations") && q.sql.toLowerCase().includes("with recursive"),
      );
      if (recursiveGraphQuery) {
        const explainRows = (await db.$client.unsafe(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${recursiveGraphQuery.sql}`,
          recursiveGraphQuery.params as never[],
        )) as Array<{ "QUERY PLAN": unknown }>;
        const collectWorkspaceOpLoops = (node: unknown, out: number[] = []): number[] => {
          if (!node || typeof node !== "object") return out;
          if (Array.isArray(node)) {
            for (const item of node) collectWorkspaceOpLoops(item, out);
            return out;
          }
          const rec = node as Record<string, unknown>;
          if (rec["Relation Name"] === "workspace_operations" && typeof rec["Actual Loops"] === "number") {
            out.push(rec["Actual Loops"]);
          }
          if (rec.Plan) collectWorkspaceOpLoops(rec.Plan, out);
          if (rec.Plans) collectWorkspaceOpLoops(rec.Plans, out);
          return out;
        };
        const loops = collectWorkspaceOpLoops(explainRows[0]?.["QUERY PLAN"]);
        for (const count of loops) expect(count).toBe(0);
      }
    }
    expect(recordedQueries).toHaveLength(10);

    // Now test with an open blocker and many historical closed liveness escalations:
    const blockerId = await insertIssue({
      companyId,
      identifier: "BPF-2",
      title: "Open blocker",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: standaloneBlockedId,
      type: "blocks",
    });
    await db.insert(issues).values(
      Array.from({ length: 80 }, (_, idx) => ({
        companyId,
        identifier: `BPF-HIST-${idx}`,
        title: `Closed escalation ${idx}`,
        status: "done",
        originKind: "harness_liveness_escalation",
        originId: `closed-escalation-${idx}`,
      })),
    );
    await db.$client.unsafe("VACUUM ANALYZE issues");

    recordedQueries.length = 0;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      recordedQueries.push({
        sql: typeof args[0] === "string" ? args[0] : "",
        params: Array.isArray(args[1]) ? args[1] : [],
      });
      return Reflect.apply(origUnsafe, this, args);
    };
    try {
      await svc.listBlockerAttentionBatch(companyId, [
        {
          id: standaloneBlockedId,
          companyId,
          parentId: null,
          identifier: "BPF-1",
          title: "Standalone blocked root",
          status: "blocked",
          executionRunId: null,
          assigneeAgentId: agentId,
          assigneeUserId: null,
        },
      ]);
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    {
      // No separate `listPendingFinalizeBlockerIssueIds` round-trip runs, and the
      // fused recursive graph query short-circuits `workspace_operations` to 0 loops
      // when no `done` workspace blockers exist.
      const separateWorkspaceOpQueries = recordedQueries.filter(
        (q) => q.sql.includes("workspace_operations") && !q.sql.toLowerCase().includes("with recursive"),
      );
      expect(separateWorkspaceOpQueries).toHaveLength(0);
      const recursiveGraphQuery = recordedQueries.find(
        (q) => q.sql.includes("workspace_operations") && q.sql.toLowerCase().includes("with recursive"),
      );
      if (recursiveGraphQuery) {
        const explainRows = (await db.$client.unsafe(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${recursiveGraphQuery.sql}`,
          recursiveGraphQuery.params as never[],
        )) as Array<{ "QUERY PLAN": unknown }>;
        const collectWorkspaceOpLoops = (node: unknown, out: number[] = []): number[] => {
          if (!node || typeof node !== "object") return out;
          if (Array.isArray(node)) {
            for (const item of node) collectWorkspaceOpLoops(item, out);
            return out;
          }
          const rec = node as Record<string, unknown>;
          if (rec["Relation Name"] === "workspace_operations" && typeof rec["Actual Loops"] === "number") {
            out.push(rec["Actual Loops"]);
          }
          if (rec.Plan) collectWorkspaceOpLoops(rec.Plan, out);
          if (rec.Plans) collectWorkspaceOpLoops(rec.Plans, out);
          return out;
        };
        const loops = collectWorkspaceOpLoops(explainRows[0]?.["QUERY PLAN"]);
        for (const count of loops) expect(count).toBe(0);
      }
    }
    const recoveryQuery = recordedQueries.find((q) => q.sql.includes("harness_liveness_escalation"));
    expect(recoveryQuery).toBeDefined();
    const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
    const genericRecoveryPlan = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE blocker_recovery_plan AS ${recoveryQuery!.sql}`);
      const plan = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE blocker_recovery_plan(${recoveryQuery!.params.map(literal).join(", ")})`,
      );
      await tx.unsafe("DEALLOCATE blocker_recovery_plan");
      return JSON.stringify(plan);
    });
    expect(genericRecoveryPlan).toContain("issues_active_liveness_recovery_incident_uq");

    // Keyset paging over >500 completed workspace blockers finds a trailing unfinalized blocker
    // and stops early once rowLimit unresolved blockers establish truncation:
    const [workspace] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "bpf-rollup-ws",
      })
      .returning();
    const rollupRootId = await insertIssue({
      companyId,
      identifier: "BPF-ROLLUP",
      title: "Rollup blocked root",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const insertedDoneBlockers = await db
      .insert(issues)
      .values(
        Array.from({ length: 520 }, (_, idx) => ({
          companyId,
          identifier: `BPF-DONE-${idx}`,
          title: `Completed workspace blocker ${idx}`,
          status: "done",
          executionWorkspaceId: workspace!.id,
        })),
      )
      .returning({ id: issues.id });
    await db.insert(issueRelations).values(
      insertedDoneBlockers.map((blocker) => ({
        companyId,
        issueId: blocker.id,
        relatedIssueId: rollupRootId,
        type: "blocks" as const,
      })),
    );
    const sortedDoneIds = insertedDoneBlockers.map((row) => row.id).sort();
    const trailingDoneId = sortedDoneIds.at(-1)!;
    const [prepRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        issueId: trailingDoneId,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "succeeded",
      })
      .returning();
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId: workspace!.id,
      heartbeatRunId: prepRun!.id,
      issueId: trailingDoneId,
      phase: "workspace_prepare",
      status: "succeeded",
    });

    // Finalize the shared workspace first so only explicit unfinalized operations remain pending,
    // then add a newer unfinalized operation on trailingDoneId.
    const baseTime = new Date("2026-06-01T00:00:00.000Z");
    await db.insert(workspaceOperations).values([
      {
        companyId,
        executionWorkspaceId: workspace!.id,
        heartbeatRunId: prepRun!.id,
        issueId: null,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: baseTime,
        createdAt: baseTime,
      },
      {
        companyId,
        executionWorkspaceId: workspace!.id,
        heartbeatRunId: prepRun!.id,
        issueId: trailingDoneId,
        phase: "workspace_prepare",
        status: "succeeded",
        startedAt: new Date(baseTime.getTime() + 10_000),
        createdAt: new Date(baseTime.getTime() + 10_000),
      },
    ]);

    const fillerRoots = Array.from({ length: 1995 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      parentId: null,
      identifier: `BPF-FILL-${idx}`,
      title: `Filler ${idx}`,
      status: "blocked",
      executionRunId: null,
      assigneeAgentId: null,
      assigneeUserId: null,
    }));
    const rollupInput = [
      {
        id: rollupRootId,
        companyId,
        parentId: null,
        identifier: "BPF-ROLLUP",
        title: "Rollup blocked root",
        status: "blocked",
        executionRunId: null,
        assigneeAgentId: agentId,
        assigneeUserId: null,
      },
      ...fillerRoots,
    ];
    const trailingBatch = await svc.listBlockerAttentionBatch(companyId, rollupInput);
    expect(trailingBatch.deferredRootIds.has(rollupRootId)).toBe(false);
    expect(trailingBatch.attention.get(rollupRootId)?.pendingFinalizeBlockerIssueIds).toEqual([
      trailingDoneId,
    ]);

    // When the first 6 sorted blockers (>= rowLimit = 5) have pending finalize, Stage 1 stops
    // after the first 250-row finalize chunk without paging through the remaining completed rows.
    await db.insert(workspaceOperations).values(
      sortedDoneIds.slice(0, 6).map((issueId, idx) => ({
        companyId,
        executionWorkspaceId: workspace!.id,
        heartbeatRunId: prepRun!.id,
        issueId,
        phase: "workspace_prepare",
        status: "succeeded",
        startedAt: new Date(baseTime.getTime() + 20_000 + idx),
        createdAt: new Date(baseTime.getTime() + 20_000 + idx),
      })),
    );
    recordedQueries.length = 0;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      recordedQueries.push({
        sql: typeof args[0] === "string" ? args[0] : "",
        params: Array.isArray(args[1]) ? args[1] : [],
      });
      return Reflect.apply(origUnsafe, this, args);
    };
    try {
      const earlyStopBatch = await svc.listBlockerAttentionBatch(companyId, rollupInput);
      expect(earlyStopBatch.deferredRootIds.has(rollupRootId)).toBe(true);
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }
    const workspaceOpQueries = recordedQueries.filter(
      (q) => q.sql.includes("workspace_operations") && !q.sql.toLowerCase().includes("with recursive"),
    );
    expect(workspaceOpQueries).toHaveLength(1);
  });

  it("matches canonical depth-by-depth BFS with 1 single SQL query across multi-depth chains, diamonds, cycles, done workspace blockers, and depth>8 truncation", async () => {
    const { companyId, agentId } = await createCompany("PAR");
    const svc = issueService(db);

    const [workspace] = await db
      .insert(executionWorkspaces)
      .values({
        companyId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "recursive-parity-ws",
      })
      .returning();
    const [prepRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
      })
      .returning();
    const [liveRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
      })
      .returning();

    // 1. Multi-depth diamond + cycle + finalized & pending-finalize done blockers
    const rootDiamondId = await insertIssue({ companyId, identifier: "PAR-ROOT-1", title: "Diamond root", status: "blocked", assigneeAgentId: agentId });
    const midAId = await insertIssue({ companyId, identifier: "PAR-MID-A", title: "Mid A", status: "blocked", assigneeAgentId: agentId });
    const midBId = await insertIssue({ companyId, identifier: "PAR-MID-B", title: "Mid B", status: "blocked", assigneeAgentId: agentId, parentId: rootDiamondId });
    const sharedLeafId = await insertIssue({ companyId, identifier: "PAR-LEAF-LIVE", title: "Live leaf", status: "in_progress", assigneeAgentId: agentId });
    const finalizedDoneId = await insertIssue({
      companyId, identifier: "PAR-DONE-FIN", title: "Finalized done blocker", status: "done",
      assigneeAgentId: agentId,
    });
    const pendingDoneId = await insertIssue({
      companyId, identifier: "PAR-DONE-PEND", title: "Pending finalize blocker", status: "done",
      assigneeAgentId: agentId,
    });
    await db.update(issues).set({ executionRunId: liveRun!.id }).where(eq(issues.id, sharedLeafId));
    await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, finalizedDoneId));
    await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, pendingDoneId));
    const pendingDoneChildId = await insertIssue({
      companyId, identifier: "PAR-DONE-PEND-CHILD", title: "Open child of pending finalize", status: "todo",
      assigneeAgentId: agentId, parentId: pendingDoneId,
    });
    const rootPendingDoneId = await insertIssue({ companyId, identifier: "PAR-ROOT-2", title: "Root blocked by done workspace blockers", status: "blocked", assigneeAgentId: agentId });

    // Cycle + overlapping explicit & child edge: rootDiamond -> midB is BOTH a child
    // (`parentId = rootDiamondId`) AND an explicit `blocks` relation, verifying
    // `step_edges` deduplicates before applying `LIMIT` so downstream blockers are never skipped.
    await db.insert(issueRelations).values([
      { companyId, issueId: midAId, relatedIssueId: rootDiamondId, type: "blocks" },
      { companyId, issueId: midBId, relatedIssueId: rootDiamondId, type: "blocks" },
      { companyId, issueId: midBId, relatedIssueId: midAId, type: "blocks" },
      { companyId, issueId: midAId, relatedIssueId: midBId, type: "blocks" },
      { companyId, issueId: sharedLeafId, relatedIssueId: midAId, type: "blocks" },
      { companyId, issueId: sharedLeafId, relatedIssueId: midBId, type: "blocks" },
      { companyId, issueId: finalizedDoneId, relatedIssueId: rootPendingDoneId, type: "blocks" },
      { companyId, issueId: pendingDoneId, relatedIssueId: rootPendingDoneId, type: "blocks" },
    ]);

    const t0 = new Date("2026-12-01T10:00:00Z");
    await db.insert(workspaceOperations).values([
      {
        companyId, executionWorkspaceId: workspace!.id, heartbeatRunId: prepRun!.id,
        issueId: finalizedDoneId, phase: "workspace_finalize", status: "succeeded",
        startedAt: t0, createdAt: t0,
      },
      {
        companyId, executionWorkspaceId: workspace!.id, heartbeatRunId: prepRun!.id,
        issueId: pendingDoneId, phase: "workspace_prepare", status: "succeeded",
        startedAt: new Date(t0.getTime() + 10_000), createdAt: new Date(t0.getTime() + 10_000),
      },
    ]);

    // 2. Depth > 8 chain (must mark truncated identically to canonical BFS)
    const deepChainIds: string[] = [];
    for (let depth = 0; depth <= 9; depth += 1) {
      const id = await insertIssue({
        companyId,
        identifier: `PAR-DEEP-${depth}`,
        title: `Deep node ${depth}`,
        status: depth === 9 ? "in_progress" : "blocked",
        assigneeAgentId: agentId,
      });
      if (depth === 9) {
        await db.update(issues).set({ executionRunId: liveRun!.id }).where(eq(issues.id, id));
      }
      deepChainIds.push(id);
    }
    await db.insert(issueRelations).values(
      deepChainIds.slice(1).map((blockerId, idx) => ({
        companyId,
        issueId: blockerId,
        relatedIssueId: deepChainIds[idx]!,
        type: "blocks" as const,
      })),
    );
    void pendingDoneChildId;

    const roots = [
      { id: rootDiamondId, companyId, parentId: null, identifier: "PAR-ROOT-1", title: "Diamond root", status: "blocked", executionRunId: null, assigneeAgentId: agentId, assigneeUserId: null },
      { id: rootPendingDoneId, companyId, parentId: null, identifier: "PAR-ROOT-2", title: "Root blocked by done workspace blockers", status: "blocked", executionRunId: null, assigneeAgentId: agentId, assigneeUserId: null },
      { id: deepChainIds[0]!, companyId, parentId: null, identifier: "PAR-DEEP-0", title: "Deep node 0", status: "blocked", executionRunId: null, assigneeAgentId: agentId, assigneeUserId: null },
    ];
    const preloaded = {
      activeRuns: [{ id: liveRun!.id, companyId, issueId: sharedLeafId, agentId, status: "running", createdAt: t0 }],
      activeWakes: [],
      pendingInteractions: [],
      pendingOrRevisionApprovals: [],
      livenessEscalationIssues: [],
      activeRecoveryActions: [],
      agents: [{ id: agentId, companyId, status: "idle", runtimeConfig: {} }],
    };

    const countQueries = async (fn: () => ReturnType<typeof svc.listBlockerAttentionBatch>) => {
      const sqls: string[] = [];
      const origUnsafe = db.$client.unsafe;
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
        if (typeof args[0] === "string") sqls.push(args[0]);
        return Reflect.apply(origUnsafe, this, args);
      };
      try {
        const res = await fn();
        return { res, sqls };
      } finally {
        (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
      }
    };

    const fast = await countQueries(() => svc.listBlockerAttentionBatch(companyId, roots, db, { preloaded }));
    const canonical = await countQueries(() =>
      svc.listBlockerAttentionBatch(companyId, roots, db, { preloaded, disableRecursiveFastPath: true }),
    );

    // Exact result parity for every root:
    for (const root of roots) {
      expect(fast.res.attention.get(root.id)).toEqual(canonical.res.attention.get(root.id));
    }
    expect(fast.res.deferredRootIds).toEqual(canonical.res.deferredRootIds);
    expect(fast.res.nodeCount).toBe(canonical.res.nodeCount);
    expect(fast.res.edgeCount).toBe(canonical.res.edgeCount);

    // Dramatic query-count reduction: 1 single graph SQL query vs 10+ serial BFS + finalize queries!
    // The other 2 are the blocked roots' own waiting path (queued runs and unblock owner), which no
    // preloaded fact covers.
    expect(fast.sqls.filter((q) => q.toLowerCase().includes("with recursive"))).toHaveLength(1);
    expect(fast.sqls).toHaveLength(3);
    expect(canonical.sqls.length).toBeGreaterThanOrEqual(10);

    // Passing a `{ status: "capped" }` preloaded graph goes straight to the canonical
    // depth-by-depth traversal without repeating the recursive query!
    const cappedFallback = await countQueries(() =>
      svc.listBlockerAttentionBatch(companyId, roots, db, {
        preloaded,
        preloadedGraph: { status: "capped" },
      }),
    );
    expect(cappedFallback.sqls.some((q) => q.toLowerCase().includes("with recursive"))).toBe(false);
    for (const root of roots) {
      expect(cappedFallback.res.attention.get(root.id)).toEqual(canonical.res.attention.get(root.id));
    }

    // Densely-connected cyclic graph exceeding `walkRowCap` (2,001 `(node_id, depth)` rows):
    // `preloadBlockerAttentionGraph` caps early and returns `{ status: "capped" }`, and
    // handing that result to `listBlockerAttentionBatch` skips re-running `with recursive`.
    const denseRootId = await insertIssue({
      companyId, identifier: "PAR-DENSE-ROOT", title: "Dense cyclic root", status: "blocked", assigneeAgentId: agentId,
    });
    const ringSize = 270;
    const ringIds = Array.from({ length: ringSize }, () => randomUUID());
    await db.insert(issues).values(
      ringIds.map((id, idx) => ({
        id,
        companyId,
        identifier: `PAR-RING-${idx}`,
        title: `Ring node ${idx}`,
        status: "blocked",
        assigneeAgentId: agentId,
      })),
    );
    await db.insert(issueRelations).values([
      ...ringIds.map((blockerId) => ({ companyId, issueId: blockerId, relatedIssueId: denseRootId, type: "blocks" as const })),
      ...ringIds.map((blockerId, idx) => ({
        companyId,
        issueId: blockerId,
        relatedIssueId: ringIds[(idx + 1) % ringSize]!,
        type: "blocks" as const,
      })),
    ]);
    const denseRoot = {
      id: denseRootId, companyId, parentId: null, identifier: "PAR-DENSE-ROOT",
      title: "Dense cyclic root", status: "blocked", executionRunId: null,
      assigneeAgentId: agentId, assigneeUserId: null,
    };
    const { preloadBlockerAttentionGraph } = await import("../services/issues.js");
    const densePreload = await preloadBlockerAttentionGraph(db, companyId, [denseRoot]);
    expect(densePreload).toEqual({ status: "capped" });
    const denseFallback = await countQueries(() =>
      svc.listBlockerAttentionBatch(companyId, [denseRoot], db, { preloaded, preloadedGraph: densePreload }),
    );
    expect(denseFallback.sqls.some((q) => q.toLowerCase().includes("with recursive"))).toBe(false);
    const denseCanonical = await svc.listBlockerAttentionBatch(companyId, [denseRoot], db, {
      preloaded,
      disableRecursiveFastPath: true,
    });
    expect(denseFallback.res.attention.get(denseRootId)).toEqual(denseCanonical.attention.get(denseRootId));
  });

  describe("blocked issues with no open blocker", () => {
    it("treats an agent-owned unblock path as covered and keeps dependants live", async () => {
      const { companyId, agentId } = await createCompany("PBU");
      const waitingId = await insertIssue({
        companyId,
        identifier: "PBU-1",
        title: "Waiting on an outside reply",
        status: "blocked",
        assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId }, action: "Resume when the outside reply arrives." },
        ownerNotified: true,
      });
      const dependantId = await insertIssue({ companyId, identifier: "PBU-2", title: "Dependant", status: "blocked" });
      await block({ companyId, blockerIssueId: waitingId, blockedIssueId: dependantId });

      const listed = await svc.list(companyId, { status: "blocked" });

      expect(listed.find((issue) => issue.id === waitingId)?.blockerAttention).toMatchObject({
        state: "covered",
        blockingTreeLive: true,
        terminalBlockerIssueId: null,
      });
      expect(listed.find((issue) => issue.id === dependantId)?.blockerAttention).toMatchObject({
        state: "covered",
        coveredBlockerCount: 1,
        blockingTreeLive: true,
      });
    });

    it("covers a blocked parent whose blocked child has an agent-owned unblock path", async () => {
      const { companyId, agentId } = await createCompany("PBN");
      const parentId = await insertIssue({ companyId, identifier: "PBN-1", title: "Parent", status: "blocked" });
      await insertIssue({
        companyId,
        identifier: "PBN-2",
        title: "Child waiting on its owner",
        status: "blocked",
        parentId,
        assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId }, action: "Resume after the rollout window." },
        ownerNotified: true,
      });

      const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

      expect(parent?.blockerAttention).toMatchObject({ state: "covered", blockingTreeLive: true });
    });

    it("still needs attention when the unblock owner cannot be invoked", async () => {
      const { companyId, pausedAgentId } = await createCompany("PBP");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBP-1",
        title: "Owner is paused",
        status: "blocked",
        assigneeAgentId: pausedAgentId,
        unblockDescriptor: { owner: { agentId: pausedAgentId }, action: "Resume when unpaused." },
        ownerNotified: true,
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({
        state: "needs_attention",
        reason: "attention_required",
        blockingTreeLive: false,
        terminalBlockerIssueId: issueId,
      });
    });

    it("still needs attention when its only pending wake targets a paused agent", async () => {
      const { companyId, pausedAgentId } = await createCompany("PBZ");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBZ-1",
        title: "Wake deferred while paused",
        status: "blocked",
        assigneeAgentId: pausedAgentId,
      });
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: pausedAgentId,
        source: "automation",
        reason: "issue_commented",
        status: "deferred_issue_execution",
        payload: { issueId },
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({
        state: "needs_attention",
        blockingTreeLive: false,
        terminalBlockerIssueId: issueId,
      });
    });

    it("covers a blocked issue whose pending wake targets an invokable agent", async () => {
      const { companyId, agentId } = await createCompany("PBY");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBY-1",
        title: "Wake queued for a live agent",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId,
        source: "automation",
        reason: "issue_commented",
        status: "queued",
        payload: { issueId },
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({ state: "covered", blockingTreeLive: true });
    });

    it("still needs attention with no owner, run, or waiting path", async () => {
      const { companyId, agentId } = await createCompany("PBD");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBD-1",
        title: "Dead blocked issue",
        status: "blocked",
        assigneeAgentId: agentId,
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({ state: "needs_attention", blockingTreeLive: false });
    });

    it("keeps surfacing an agent-owned unblock path whose owner was never woken", async () => {
      const { companyId, agentId } = await createCompany("PBW");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBW-1",
        title: "Descriptor added without delivery",
        status: "blocked",
        assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId }, action: "Resume when the outside reply arrives." },
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({ state: "needs_attention", blockingTreeLive: false });
    });

    it("keeps surfacing an agent-owned unblock path whose owner skips on-demand wakes", async () => {
      const { companyId, agentId } = await createCompany("PBD");
      await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, agentId));
      const issueId = await insertIssue({
        companyId,
        identifier: "PBD-1",
        title: "Unblock wake was skipped",
        status: "blocked",
        assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId }, action: "Resume when the outside reply arrives." },
        ownerNotified: true,
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({ state: "needs_attention", blockingTreeLive: false });
    });

    it("clears delivery evidence when the unblock owner changes while the issue stays blocked", async () => {
      const { companyId, agentId, pausedAgentId } = await createCompany("PBO");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBO-1",
        title: "Owner handed over",
        status: "blocked",
        assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId }, action: "Resume when the outside reply arrives." },
        ownerNotified: true,
      });

      await svc.update(issueId, { unblockDescriptor: { owner: { agentId }, action: "Resume after the new date." } });
      const sameOwner = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]);
      expect(sameOwner?.blockedOwnerNotifiedAt).not.toBeNull();

      await svc.update(issueId, { unblockDescriptor: { owner: { agentId: pausedAgentId }, action: "Resume after the new date." } });
      const newOwner = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]);
      expect(newOwner?.blockedOwnerNotifiedAt).toBeNull();
    });

    it("covers a dependant whose blocked blocker has a queued run that is not yet its execution run", async () => {
      const { companyId, agentId } = await createCompany("PBR");
      const blockerId = await insertIssue({
        companyId,
        identifier: "PBR-1",
        title: "Blocker woken after its child closed",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      const dependantId = await insertIssue({ companyId, identifier: "PBR-2", title: "Dependant", status: "blocked" });
      await block({ companyId, blockerIssueId: blockerId, blockedIssueId: dependantId });
      await activeRun({ companyId, agentId, issueId: blockerId, status: "queued", current: false });

      const dependant = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === dependantId);

      expect(dependant?.blockerAttention).toMatchObject({ state: "covered", blockingTreeLive: true });
    });

    it("treats a pending wake for the issue as covered after its last blocker closes", async () => {
      const { companyId, agentId } = await createCompany("PBK");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBK-1",
        title: "Parent with a pending wake",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId,
        source: "automation",
        status: "queued",
        payload: { issueId },
      });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({ state: "covered", blockingTreeLive: true });
    });

    it("treats a queued run for the issue as covered after its last blocker closes", async () => {
      const { companyId, agentId } = await createCompany("PBQ");
      const parentId = await insertIssue({
        companyId,
        identifier: "PBQ-1",
        title: "Parent woken by child completion",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      await insertIssue({ companyId, identifier: "PBQ-2", title: "Finished child", status: "done", parentId });
      // The wake run waits in the agent queue; it is not the issue's executionRunId yet.
      await activeRun({ companyId, agentId, issueId: parentId, status: "queued", current: false });

      const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

      expect(parent?.blockerAttention).toMatchObject({ state: "covered", blockingTreeLive: true });
    });

    it("does not count a dismissed pending request as a waiting path", async () => {
      const { companyId, agentId } = await createCompany("PBH");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBH-1",
        title: "Only a dismissed request remains",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      await pendingInteraction({ companyId, issueId, dismissedAt: new Date() });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({
        state: "needs_attention",
        blockingTreeLive: false,
        terminalBlockerIssueId: issueId,
      });
    });

    it("covers a blocked issue whose current pending request can wake its assignee", async () => {
      const { companyId, agentId } = await createCompany("PBC");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBC-1",
        title: "Waiting on a current request",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      await pendingInteraction({ companyId, issueId });

      const issue = (await svc.list(companyId, { status: "blocked" })).find((row) => row.id === issueId);

      expect(issue?.blockerAttention).toMatchObject({ state: "covered", blockingTreeLive: true });
    });

    it("applies the same active-request rule to preloaded interaction facts", async () => {
      const { companyId, agentId } = await createCompany("PBL");
      const issueId = await insertIssue({
        companyId,
        identifier: "PBL-1",
        title: "Preloaded request facts",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      const [root] = await svc.listBlockerAttentionRoots(companyId, { status: "blocked" });
      const preloadedWith = (active: boolean) => ({
        preloaded: {
          activeRuns: [],
          activeWakes: [],
          pendingOrRevisionApprovals: [],
          livenessEscalationIssues: [],
          activeRecoveryActions: [],
          pendingInteractions: [
            { companyId, issueId, status: "pending", continuationPolicy: "wake_assignee", active },
          ],
        },
      });

      const historical = await svc.listBlockerAttention(companyId, [root], db, preloadedWith(false));
      const current = await svc.listBlockerAttention(companyId, [root], db, preloadedWith(true));

      expect(historical.get(issueId)).toMatchObject({ state: "needs_attention", blockingTreeLive: false });
      expect(current.get(issueId)).toMatchObject({ state: "covered", blockingTreeLive: true });
    });
  });
});
