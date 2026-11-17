import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "./helpers/full-database-response-capture.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  assets,
  budgetIncidents,
  budgetPolicies,
  companies,
  companyMemberships,
  createDb,
  decisionQueueItems,
  decisionQueues,
  decisions,
  decisionTriage,
  documents,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issueApprovals,
  issueAttachments,
  issueDocuments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { attentionRoutes } from "../routes/attention.js";
import { attentionService } from "../services/attention.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { decisionHistoryService } from "../services/decision-history.js";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { agentService } from "../services/agents.js";
import { ROUTABLE_BLOCKED_ROLLOUT_AT } from "../services/routable-blocked.js";

import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

describeAttentionEmbeddedPostgres("attention service: blockers and feed", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { seedCompany, insertIssue, pendingUserExecutionState, pendingAgentExecutionState } = h;

  it("delivers a structured human unblock descriptor once per blocked transition", async () => {
    const { companyId } = await seedCompany("ATU");
    const transitionAt = new Date("2026-07-23T18:30:00.000Z");
    const issueId = await insertIssue({
      companyId,
      identifier: "ATU-1",
      title: "Needs board action",
      status: "blocked",
      unblockDescriptor: { owner: "board", action: "Approve the exception" },
      blockedTransitionAt: transitionAt,
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const items = feed.items.filter((item) => item.dedupKey === `blocked-owner:${issueId}:${transitionAt.toISOString()}`);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ sourceKind: "blocker_attention", whyNow: "Approve the exception" });
  });

  it("keeps legacy blocker attention visible for pre-rollout blocked issues", async () => {
    const { companyId } = await seedCompany("ATP");
    const issueId = await insertIssue({
      companyId,
      identifier: "ATP-1",
      title: "Blocked before rollout",
      status: "blocked",
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1),
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.items.some((item) => item.dedupKey === `blocker:${issueId}`)).toBe(true);
  });

  // Regression: both blocker_attention call sites fell back to the blocked
  // task's own identity when no `blocks` relation was loaded, so every such row
  // claimed the task was blocked by itself ("PAP-23 — Blocked by PAP-23").
  it("reports no blocking task rather than a self-reference when the blocker is unknown", async () => {
    const { companyId } = await seedCompany("ATV");
    const issueId = await insertIssue({
      companyId,
      identifier: "ATV-1",
      title: "Blocked with no relation",
      status: "blocked",
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1),
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const row = feed.items.find((item) => item.dedupKey === `blocker:${issueId}`);

    expect(row).toBeTruthy();
    expect(row?.detail).toMatchObject({ kind: "blocker", blockingIssue: null });
    expect(row?.dismissalKey).toBe(`attention:blocker:${issueId}`);
  });

  it("suppresses a blocked dependency row while its blocker is actively progressing", async () => {
    const { companyId } = await seedCompany("ATW");
    const blockedId = await insertIssue({
      companyId,
      identifier: "ATW-1",
      title: "Blocked parent",
      status: "blocked",
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1),
    });
    const blockerId = await insertIssue({
      companyId,
      identifier: "ATW-2",
      title: "The actual blocker",
      status: "in_progress",
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedId,
      type: "blocks",
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    expect(feed.items.some((item) => item.sourceKind === "blocker_attention")).toBe(false);
  });

  it("suppresses a mixed blocker tree when any blocker is live", async () => {
    const { companyId } = await seedCompany("ATL");
    const blockedId = await insertIssue({
      companyId,
      identifier: "ATL-1",
      title: "Blocked rollout",
      status: "blocked",
    });
    const blockerIds = await Promise.all([
      insertIssue({ companyId, identifier: "ATL-2", title: "Live phase one", status: "in_progress" }),
      insertIssue({ companyId, identifier: "ATL-3", title: "Live phase two", status: "in_progress" }),
      insertIssue({ companyId, identifier: "ATL-4", title: "Live phase three", status: "in_progress" }),
      insertIssue({ companyId, identifier: "ATL-5", title: "Stopped phase", status: "todo" }),
    ]);
    await db.insert(issueRelations).values(blockerIds.map((issueId) => ({
      companyId,
      issueId,
      relatedIssueId: blockedId,
      type: "blocks" as const,
    })));

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.items.filter((item) => item.sourceKind === "blocker_attention")).toEqual([]);
  });

  it("emits one terminal-blocker row with a cycle-safe transitive blocked-work count", async () => {
    const { companyId } = await seedCompany("ATC");
    const terminalId = await insertIssue({
      companyId,
      identifier: "ATC-1",
      title: "Choose migration owner",
      status: "todo",
    });
    const blockedId = await insertIssue({
      companyId,
      identifier: "ATC-2",
      title: "Blocked migration",
      status: "blocked",
    });
    await insertIssue({
      companyId,
      identifier: "ATC-3",
      title: "Open migration child",
      status: "todo",
      parentId: blockedId,
    });
    const transitiveId = await insertIssue({
      companyId,
      identifier: "ATC-4",
      title: "Transitively blocked follow-up",
      status: "todo",
    });
    await insertIssue({
      companyId,
      identifier: "ATC-5",
      title: "Closed child",
      status: "done",
      parentId: blockedId,
    });
    await db.insert(issueRelations).values([
      { companyId, issueId: terminalId, relatedIssueId: blockedId, type: "blocks" },
      { companyId, issueId: blockedId, relatedIssueId: transitiveId, type: "blocks" },
      // Corrupt legacy cycles must not inflate or hang the count.
      { companyId, issueId: transitiveId, relatedIssueId: blockedId, type: "blocks" },
    ]);

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const rows = feed.items.filter((item) => item.sourceKind === "blocker_attention");

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      subject: { id: terminalId, identifier: "ATC-1", title: "Choose migration owner" },
      relatedIssue: { id: blockedId },
      whyNow: "Has no assignee. Blocks 3 tasks.",
      detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 3 },
    });
    expect(rows[0]?.subject.id).not.toBe(blockedId);
  });

  it("orders terminal blockers by blocked-work weight descending", async () => {
    const { companyId } = await seedCompany("ATR");
    const heavyTerminalId = await insertIssue({
      companyId,
      identifier: "ATR-1",
      title: "Heavy blocker",
      status: "todo",
      updatedAt: new Date("2026-07-01T00:00:00.000Z"),
    });
    const lightTerminalId = await insertIssue({
      companyId,
      identifier: "ATR-2",
      title: "Light blocker",
      status: "todo",
      updatedAt: new Date("2026-07-03T00:00:00.000Z"),
    });
    const heavyBlockedId = await insertIssue({
      companyId,
      identifier: "ATR-3",
      title: "Heavy blocked root",
      status: "blocked",
    });
    const lightBlockedId = await insertIssue({
      companyId,
      identifier: "ATR-4",
      title: "Light blocked root",
      status: "blocked",
    });
    await insertIssue({ companyId, identifier: "ATR-5", title: "Heavy child one", status: "todo", parentId: heavyBlockedId });
    await insertIssue({ companyId, identifier: "ATR-6", title: "Heavy child two", status: "todo", parentId: heavyBlockedId });
    await db.insert(issueRelations).values([
      { companyId, issueId: heavyTerminalId, relatedIssueId: heavyBlockedId, type: "blocks" },
      { companyId, issueId: lightTerminalId, relatedIssueId: lightBlockedId, type: "blocks" },
    ]);

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const rows = feed.items.filter((item) => item.sourceKind === "blocker_attention");

    expect(rows.map((item) => item.subject.id)).toEqual([heavyTerminalId, lightTerminalId]);
    expect(rows.map((item) => item.detail?.kind === "blocker" ? item.detail.blockedTaskCount : null)).toEqual([3, 1]);
  });

  it("does not name the blocked task as its own blocker on a human-owned unblock row", async () => {
    const { companyId } = await seedCompany("ATX");
    const transitionAt = new Date("2026-07-23T18:30:00.000Z");
    const issueId = await insertIssue({
      companyId,
      identifier: "ATX-1",
      title: "Needs board action",
      status: "blocked",
      unblockDescriptor: { owner: "board", action: "Approve the exception" },
      blockedTransitionAt: transitionAt,
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const row = feed.items.find(
      (item) => item.dedupKey === `blocked-owner:${issueId}:${transitionAt.toISOString()}`,
    );

    expect(row?.detail).toMatchObject({ kind: "blocker", blockingIssue: null });
  });

  it("does not route pre-rollout human unblock descriptors", async () => {
    const { companyId } = await seedCompany("ATQ");
    const transitionAt = new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1);
    const issueId = await insertIssue({
      companyId,
      identifier: "ATQ-1",
      title: "Human-owned before rollout",
      status: "blocked",
      unblockDescriptor: { owner: "board", action: "Review the issue" },
      blockedTransitionAt: transitionAt,
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.items.some((item) => item.dedupKey === `blocked-owner:${issueId}:${transitionAt.toISOString()}`)).toBe(false);
  });

  it("returns one pending approval row when the approval is linked to multiple tasks", async () => {
    const { companyId } = await seedCompany("ATM");
    const approvalId = randomUUID();
    const firstIssueId = "00000000-0000-4000-8000-000000000001";
    const secondIssueId = "00000000-0000-4000-8000-000000000002";
    await insertIssue({ companyId, id: firstIssueId, identifier: "ATM-1", title: "First task", status: "in_progress" });
    await insertIssue({ companyId, id: secondIssueId, identifier: "ATM-2", title: "Second task", status: "in_progress" });
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Approve rollout" },
      requestedByUserId: "dotta-user",
    });
    await db.insert(issueApprovals).values([
      { companyId, issueId: secondIssueId, approvalId },
      { companyId, issueId: firstIssueId, approvalId },
    ]);

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const approvalItems = feed.items.filter((item) => item.dedupKey === `approval:${approvalId}`);

    expect(approvalItems).toHaveLength(1);
    expect(approvalItems[0]?.subject.metadata?.issueId).toBe(firstIssueId);
    // A person who asked is the requester; their name comes from the directory (PAP-775, UI2).
    expect(approvalItems[0]?.requester).toEqual({ kind: "user", id: "dotta-user", name: null });
    // A board approval is approved on the card like any other approval (PAP-775).
    expect(approvalItems[0]?.inlineResolvable).toBe(true);
  });

  it("hides snoozed attention rows until snoozedUntil passes, then returns them unconditionally", async () => {
    const { companyId } = await seedCompany("ATS");
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { title: "Hire Researcher" },
      createdAt: new Date("2026-07-09T12:00:00.000Z"),
      updatedAt: new Date("2026-07-09T12:00:00.000Z"),
    });
    await db.insert(inboxDismissals).values({
      companyId,
      userId: "board-user",
      itemKey: `attention:approval:${approvalId}`,
      kind: "snooze",
      dismissedAt: new Date("2099-01-01T00:00:00.000Z"),
      snoozedUntil: new Date("2099-01-02T00:00:00.000Z"),
    });

    await expect(attentionService(db).list(companyId, { userId: "board-user" }))
      .resolves.toMatchObject({ totalCount: 1 }); // agent_error_alert from seed
    await expect(attentionService(db).summary(companyId, { userId: "board-user" })).resolves.toMatchObject({ totalCount: 1 });
    const hiddenFeed = await attentionService(db).list(companyId, { userId: "board-user", includeDismissed: true });
    expect(hiddenFeed.items.find((item) => item.dedupKey === `approval:${approvalId}`)?.dismissal)
      .toMatchObject({ kind: "snooze", isActive: true, snoozedUntil: "2099-01-02T00:00:00.000Z" });

    await db
      .update(inboxDismissals)
      .set({ snoozedUntil: new Date("2020-01-01T00:00:00.000Z") })
      .where(eq(inboxDismissals.itemKey, `attention:approval:${approvalId}`));

    const visibleFeed = await attentionService(db).list(companyId, { userId: "board-user" });
    const visibleApproval = visibleFeed.items.find((item) => item.dedupKey === `approval:${approvalId}`);
    expect(visibleApproval?.dismissal).toMatchObject({ kind: "snooze", isActive: false });
    expect(visibleApproval).toBeTruthy();
    const summary = await attentionService(db).summary(companyId, { userId: "board-user" });
    expect(summary.totalCount).toBe(visibleFeed.totalCount);

  });

  it("enriches, filters, paginates, snoozes, and ranks the decide-now feed", async () => {
    const { companyId, workerId, errorAgentId } = await seedCompany("ATP");
    const now = Date.now();
    const originIssueId = await insertIssue({
      companyId,
      identifier: "ATP-1",
      title: "Decision origin",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: new Date(now - 10 * 60_000),
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: workerId,
      status: "succeeded",
      contextSnapshot: { issueId: originIssueId },
    });

    const expiringSoonId = randomUUID();
    const expiringLaterId = randomUUID();
    const wheneverId = randomUUID();
    const snoozedId = randomUUID();
    const decisionValues = [
      { id: expiringSoonId, ruleKey: "release.soon", title: "Expires sooner", updatedAt: new Date(now - 60_000), expiresAt: new Date(now + 60 * 60_000) },
      { id: expiringLaterId, ruleKey: "release.later", title: "Expires later", updatedAt: new Date(now - 2 * 60_000), expiresAt: new Date(now + 2 * 60 * 60_000) },
      { id: wheneverId, ruleKey: "release.whenever", title: "Can wait", updatedAt: new Date(now), expiresAt: new Date(now + 30 * 60_000) },
      { id: snoozedId, ruleKey: "release.snoozed", title: "Snoozed", updatedAt: new Date(now - 3 * 60_000), expiresAt: new Date(now + 15 * 60_000) },
    ];
    await db.insert(decisions).values(decisionValues.map((value) => ({
      ...value,
      companyId,
      originAgentId: workerId,
      originIssueId,
      originRunId: runId,
      body: value.title,
      options: [],
      status: "open",
      signedSpec: "test",
      targetSnapshots: {},
      createdAt: value.updatedAt,
    })));

    const queueId = randomUUID();
    await db.insert(decisionQueues).values({
      id: queueId,
      companyId,
      key: "urgent-releases",
      title: "Urgent releases",
      createdByType: "user",
      createdByUserId: "board-user",
    });
    await db.insert(decisionQueueItems).values([expiringSoonId, expiringLaterId].map((sourceId) => ({
      companyId,
      queueId,
      sourceKind: "decision",
      sourceId,
      addedByType: "user",
      addedByUserId: "board-user",
    })));
    await db.insert(decisionTriage).values([
      expiringSoonId,
      expiringLaterId,
      snoozedId,
    ].map((sourceId) => ({
      companyId,
      sourceKind: "decision",
      sourceId,
      decideBy: "today",
      setByType: "agent",
      setByAgentId: workerId,
      snoozedUntil: sourceId === snoozedId ? new Date(now + 60 * 60_000) : null,
    })));
    await db.insert(decisionTriage).values({
      companyId,
      sourceKind: "decision",
      sourceId: wheneverId,
      decideBy: "whenever",
      setByType: "agent",
      setByAgentId: workerId,
    });

    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { title: "Newer medium-severity approval" },
      createdAt: new Date(now + 5 * 60_000),
      updatedAt: new Date(now + 5 * 60_000),
    });
    await db.update(agents).set({ updatedAt: new Date(now - 5 * 60_000) }).where(eq(agents.id, errorAgentId));

    const feed = await attentionService(db).list(companyId, {
      userId: "board-user",
      sort: "decide",
      limit: 20,
    });
    // The badge is this person's "For you" count (PAP-749 Rule 5), with no day
    // boundary; the whole page fits under limit:20 so items == rankedItems.
    const expectedBadge = feed.items.filter(
      (item) => item.audience.kind === "user" && item.audience.userId === "board-user",
    ).length;
    expect(feed.deskBadgeCount).toBe(expectedBadge);
    expect(feed.viewCounts.mine).toBe(expectedBadge);
    expect(feed.items.some((item) => item.subject.id === snoozedId)).toBe(false);
    expect(feed.items.slice(0, 3).map((item) => item.subject.id)).toEqual([
      expiringSoonId,
      expiringLaterId,
      wheneverId,
    ]);
    const erroredAgentIndex = feed.items.findIndex((item) => item.subject.id === errorAgentId);
    const approvalIndex = feed.items.findIndex((item) => item.subject.id === approvalId);
    expect(erroredAgentIndex).toBeGreaterThan(-1);
    expect(erroredAgentIndex).toBeLessThan(approvalIndex);

    const enriched = feed.items.find((item) => item.subject.id === expiringSoonId);
    expect(enriched).toMatchObject({
      expiresAt: decisionValues[0]!.expiresAt.toISOString(),
      ruleKey: "release.soon",
      originAgentName: "Worker",
      // Who is asking (PAP-775, UI2).
      requester: { kind: "agent", id: workerId, name: "Worker" },
      queues: [{ key: "urgent-releases", title: "Urgent releases" }],
      decideBy: "today",
      decideByAttribution: {
        type: "agent",
        agentId: workerId,
        agentName: "Worker",
      },
      snoozedUntil: null,
    });

    const firstPage = await attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "urgent-releases",
      sort: "decide",
      limit: 1,
    });
    // A queue filter narrows the page, never the shared badge.
    expect(firstPage).toMatchObject({ totalCount: 2, deskBadgeCount: feed.deskBadgeCount, viewCounts: feed.viewCounts });
    expect(firstPage.items.map((item) => item.subject.id)).toEqual([expiringSoonId]);
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "urgent-releases",
      sort: "decide",
      limit: 1,
      cursor: firstPage.nextCursor!,
    });
    expect(secondPage.items.map((item) => item.subject.id)).toEqual([expiringLaterId]);
    expect(secondPage.nextCursor).toBeNull();

    const completeSnapshot = await attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "urgent-releases",
      sort: "decide",
      all: true,
    });
    expect(completeSnapshot.items.map((item) => item.subject.id)).toEqual([expiringSoonId, expiringLaterId]);
    expect(completeSnapshot.nextCursor).toBeNull();

    const dateFiltered = await attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "urgent-releases",
      activitySince: new Date(now - 90_000).toISOString(),
      activityUntil: new Date(now).toISOString(),
    });
    expect(dateFiltered.items.map((item) => item.subject.id)).toEqual([expiringSoonId]);

    const withSnoozed = await attentionService(db).list(companyId, {
      userId: "board-user",
      includeDismissed: true,
      limit: 20,
    });
    expect(withSnoozed.items.find((item) => item.subject.id === snoozedId)?.snoozedUntil)
      .toBe(new Date(now + 60 * 60_000).toISOString());
  });

  it("returns a complete queue snapshot beyond the normal page limit", async () => {
    const { companyId } = await seedCompany("ATS");
    const queueId = randomUUID();
    await db.insert(decisionQueues).values({
      id: queueId,
      companyId,
      key: "bulk-review",
      title: "Bulk review",
      createdByType: "user",
      createdByUserId: "board-user",
    });

    const approvalRows = Array.from({ length: 101 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { title: `Review ${index + 1}` },
      createdAt: new Date(Date.UTC(2026, 7, 2, 12, 0, index)),
      updatedAt: new Date(Date.UTC(2026, 7, 2, 12, 0, index)),
    }));
    await db.insert(approvals).values(approvalRows);
    await db.insert(decisionQueueItems).values(approvalRows.map((approval) => ({
      companyId,
      queueId,
      sourceKind: "approval",
      sourceId: approval.id,
      addedByType: "user",
      addedByUserId: "board-user",
    })));

    const firstPage = await attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "bulk-review",
    });
    expect(firstPage.items).toHaveLength(50);
    expect(firstPage.nextCursor).toBeTruthy();

    const completeSnapshot = await attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "bulk-review",
      all: true,
    });
    expect(completeSnapshot.items).toHaveLength(101);
    expect(new Set(completeSnapshot.items.map((item) => item.id)).size).toBe(101);
    expect(completeSnapshot.nextCursor).toBeNull();

    const internalSnapshot = await attentionService(db).list(companyId, {
      userId: "board-user",
      all: true,
      allowUnscopedAll: true,
    });
    const internalSnapshotIds = new Set(internalSnapshot.items.map((item) => item.subject.id));
    expect(approvalRows.every((approval) => internalSnapshotIds.has(approval.id))).toBe(true);
    expect(internalSnapshot.items.length).toBeGreaterThan(100);
    expect(internalSnapshot.nextCursor).toBeNull();
    const summary = await attentionService(db).summary(companyId, { userId: "board-user" });
    expect(summary).toEqual({
      companyId, generatedAt: expect.any(String), totalCount: internalSnapshot.totalCount,
      deskBadgeCount: internalSnapshot.deskBadgeCount, countsBySourceKind: internalSnapshot.countsBySourceKind,
      viewCounts: internalSnapshot.viewCounts,
    });
    expect(JSON.stringify(summary).length).toBeLessThan(JSON.stringify(internalSnapshot).length / 10);


    await expect(attentionService(db).list(companyId, { userId: "board-user", all: true }))
      .rejects.toThrow("all requires a queue filter");
    await expect(attentionService(db).list(companyId, {
      userId: "board-user",
      queue: "bulk-review",
      all: true,
      limit: 25,
    })).rejects.toThrow("all cannot be combined with cursor or limit");
  });

  it("does not apply the open-decision safety limit to complete snapshots", async () => {
    const { companyId, workerId } = await seedCompany("ATC");
    const originIssueId = await insertIssue({
      companyId,
      identifier: "ATC-1",
      title: "Decision origin",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: workerId,
      status: "succeeded",
      contextSnapshot: { issueId: originIssueId },
    });
    await db.insert(decisions).values(["First decision", "Second decision"].map((title) => ({
      id: randomUUID(),
      companyId,
      originAgentId: workerId,
      originIssueId,
      originRunId: runId,
      title,
      body: title,
      options: [],
      status: "open" as const,
      expiresAt: new Date("2026-08-10T00:00:00.000Z"),
      signedSpec: "test",
      targetSnapshots: {},
    })));

    const svc = attentionService(db, { openDecisionLimit: 1 });
    const limited = await svc.list(companyId, { userId: "board-user" });
    expect(limited.items.filter((item) => item.sourceKind === "decision")).toHaveLength(1);

    const complete = await svc.list(companyId, {
      userId: "board-user",
      all: true,
      allowUnscopedAll: true,
    });
    expect(complete.items.filter((item) => item.sourceKind === "decision")).toHaveLength(2);
    const summary = await svc.summary(companyId, { userId: "board-user" });
    expect(summary.totalCount).toBe(complete.totalCount);
    expect(summary.countsBySourceKind).toEqual(complete.countsBySourceKind);

    expect(complete.nextCursor).toBeNull();
  });

  it("keeps this-week deadlines in the current UTC week", async () => {
    const { companyId, workerId } = await seedCompany("ATW");
    const now = Date.parse("2026-08-02T12:00:00.000Z"); // Sunday in an ISO Monday-Sunday week.
    const originIssueId = await insertIssue({
      companyId,
      identifier: "ATW-1",
      title: "Decision origin",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: new Date(now),
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: workerId,
      status: "succeeded",
      contextSnapshot: { issueId: originIssueId },
    });

    const thisWeekId = randomUUID();
    const nextWeekId = randomUUID();
    await db.insert(decisions).values([
      { id: thisWeekId, title: "This week", expiresAt: new Date("2026-08-09T12:00:00.000Z") },
      { id: nextWeekId, title: "Next week", expiresAt: new Date("2026-08-03T12:00:00.000Z") },
    ].map((value) => ({
      ...value,
      companyId,
      originAgentId: workerId,
      originIssueId,
      originRunId: runId,
      body: value.title,
      options: [],
      status: "open" as const,
      signedSpec: "test",
      targetSnapshots: {},
      createdAt: new Date(now),
      updatedAt: new Date(now),
    })));
    await db.insert(decisionTriage).values([
      {
        companyId,
        sourceKind: "decision",
        sourceId: thisWeekId,
        decideBy: "this_week",
        setByType: "user",
        setByUserId: "board-user",
      },
      {
        companyId,
        sourceKind: "decision",
        sourceId: nextWeekId,
        decideBy: "date",
        decideByDate: "2026-08-03",
        setByType: "user",
        setByUserId: "board-user",
      },
    ]);

    const feed = await attentionService(db, { now: () => now }).list(companyId, {
      userId: "board-user",
      sort: "decide",
      limit: 20,
    });
    const decisionItems = feed.items.filter((item) => item.sourceKind === "decision");

    expect(decisionItems.map((item) => item.subject.id)).toEqual([thisWeekId, nextWeekId]);
    expect(decisionItems[0]).toMatchObject({
      decideBy: "this_week",
      expiresAt: "2026-08-09T12:00:00.000Z",
    });
    expect(decisionItems[1]).toMatchObject({
      decideBy: "2026-08-03",
      expiresAt: "2026-08-03T12:00:00.000Z",
    });
  });

  it("serves the route for board users and rejects agent callers", async () => {
    const { companyId } = await seedCompany("ATR");

    function app(actor: Record<string, unknown>) {
      const testApp = express();
      testApp.use(express.json());
      testApp.use((req, _res, next) => {
        (req as any).actor = actor;
        next();
      });
      testApp.use("/api", attentionRoutes(db));
      testApp.use(errorHandler);
      return testApp;
    }

    const board = {
      type: "board",
      source: "local_implicit",
      userId: "board-user",
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const agent = {
      type: "agent",
      source: "agent_key",
      companyId,
      agentId: randomUUID(),
      runId: null,
    };

    await request(app(board)).get(`/api/companies/${companyId}/attention`).expect(200);
    const completeFeed = await request(app(board))
      .get(`/api/companies/${companyId}/attention?includeDismissed=true&all=true`)
      .expect(200);
    expect(completeFeed.body.nextCursor).toBeNull();
    const summary = await request(app(board)).get(`/api/companies/${companyId}/attention/summary`).expect(200);
    expect(summary.body).not.toHaveProperty("items");
    expect(summary.body.totalCount).toBe(completeFeed.body.totalCount);
    const taskIndex = await request(app(board)).get(`/api/companies/${companyId}/attention/tasks`).expect(200);
    expect(taskIndex.body).not.toHaveProperty("items");
    expect(taskIndex.body.taskIds).toEqual([]);
    await request(app(agent)).get(`/api/companies/${companyId}/attention/tasks`).expect(403);
    await request(app({ ...board, source: "session", companyIds: [] })).get(`/api/companies/${companyId}/attention/tasks`).expect(403);

    await request(app(agent)).get(`/api/companies/${companyId}/attention/summary`).expect(403);
    await request(app({ ...board, source: "session", companyIds: [] })).get(`/api/companies/${companyId}/attention/summary`).expect(403);

    await request(app(board))
      .get(`/api/companies/${companyId}/attention?activitySince=yesterday`)
      .expect(400, { error: "activitySince must be an ISO timestamp" });
    await request(app(board))
      .get(`/api/companies/${companyId}/attention?sort=oldest`)
      .expect(400, { error: "sort must be 'activity', 'decide', or 'priority'" });
    await request(app(agent)).get(`/api/companies/${companyId}/attention`).expect(403);
  });

  it("omits private issue review items for a non-member board user", async () => {
    const { companyId } = await seedCompany("ATP");
    const privateIssueId = randomUUID();
    await insertIssue({
      id: privateIssueId,
      companyId,
      identifier: "ATP-1",
      title: "Confidential review",
      status: "in_review",
      assigneeUserId: "private-owner",
      executionState: pendingUserExecutionState("private-owner"),
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: "private-owner",
    });

    const actor = {
      type: "board" as const,
      source: "session" as const,
      userId: "non-member",
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const feed = await attentionService(db).list(companyId, { userId: actor.userId, actor });

    expect(feed.items.map((item) => item.subject.title)).not.toContain("Confidential review");
    expect(JSON.stringify(feed)).not.toContain(privateIssueId);
    const summary = await attentionService(db).summary(companyId, { userId: actor.userId, actor });
    expect(summary.totalCount).toBe(feed.totalCount);
    expect(summary.countsBySourceKind).toEqual(feed.countsBySourceKind);

  });

  it("computes the aging shelf uniformly across approval, interaction, and review sources", async () => {
    const { companyId, workerId } = await seedCompany("AGE");
    const now = Date.parse("2026-08-02T12:00:00.000Z");
    const idleAt = new Date("2026-06-30T12:00:00.000Z");
    const interactionIssueId = await insertIssue({
      companyId,
      identifier: "AGE-1",
      title: "Old questions",
      status: "in_progress",
      assigneeAgentId: workerId,
      createdAt: idleAt,
      updatedAt: idleAt,
    });
    const reviewIssueId = await insertIssue({
      companyId,
      identifier: "AGE-2",
      title: "Old review",
      status: "in_review",
      assigneeUserId: "board-user",
      createdAt: idleAt,
      updatedAt: idleAt,
    });
    const approvalId = randomUUID();
    const queueApprovalId = randomUUID();
    const interactionId = randomUUID();
    const queueIdleAt = new Date("2026-07-18T12:00:00.000Z");
    await db.insert(approvals).values([
      {
        id: approvalId,
        companyId,
        type: "request_board_approval",
        requestedByAgentId: workerId,
        status: "pending",
        payload: { title: "Old approval" },
        createdAt: idleAt,
        updatedAt: idleAt,
      },
      {
        id: queueApprovalId,
        companyId,
        type: "request_board_approval",
        requestedByAgentId: workerId,
        status: "pending",
        payload: { title: "Queue-retained approval" },
        createdAt: queueIdleAt,
        updatedAt: queueIdleAt,
      },
    ]);
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: interactionIssueId,
      kind: "ask_user_questions",
      status: "pending",
      createdByAgentId: workerId,
      payload: { version: 1, questions: [] },
      createdAt: idleAt,
      updatedAt: idleAt,
    });
    const [queue] = await db.insert(decisionQueues).values({
      companyId,
      key: "fast-aging",
      title: "Fast aging",
      retentionDays: 10,
      createdByType: "system",
    }).returning();
    await db.insert(decisionQueueItems).values({
      companyId,
      queueId: queue!.id,
      sourceKind: "approval",
      sourceId: queueApprovalId,
      addedByType: "system",
    });

    const feed = await attentionService(db, { now: () => now }).list(companyId, {
      userId: "board-user",
      limit: 100,
    });
    const byKey = new Map(feed.items.map((item) => [`${item.sourceKind}:${item.subject.id}`, item]));
    for (const key of [
      `approval:${approvalId}`,
      `issue_thread_interaction:${interactionId}`,
      `review:${reviewIssueId}`,
    ]) {
      expect(byKey.get(key)).toMatchObject({ shelf: true, retentionDays: 30, archivedAt: null });
    }
    expect(byKey.get(`approval:${queueApprovalId}`)).toMatchObject({ shelf: true, retentionDays: 10 });
  });

  it("coalesces concurrent summary reads, serves warm summary within 5s with strict actor isolation, and invalidates immediately on live events or mutations", async () => {
    const { publishLiveEvent } = await import("../services/live-events.js");
    const { companyId, workerId } = await seedCompany("ASC");
    const other = await seedCompany("ASO");
    const ownerUserId = `owner-${randomUUID()}`;
    const peerUserId = `peer-${randomUUID()}`;

    // Open interaction visible to both actors, plus a private review visible only to `ownerUserId`.
    const sharedIssueId = await insertIssue({
      companyId,
      identifier: "ASC-1",
      title: "Shared question task",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    const sharedInteractionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: sharedInteractionId,
      companyId,
      issueId: sharedIssueId,
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: workerId,
      payload: { version: 1, prompt: "Confirm shared rollout?" },
    });

    const privateIssueId = randomUUID();
    await insertIssue({
      id: privateIssueId,
      companyId,
      identifier: "ASC-2",
      title: "Owner private review",
      status: "in_review",
      assigneeUserId: ownerUserId,
      executionState: pendingUserExecutionState(ownerUserId),
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: ownerUserId,
    });

    const ownerActor = {
      type: "board" as const,
      source: "session" as const,
      userId: ownerUserId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const peerActor = {
      type: "board" as const,
      source: "session" as const,
      userId: peerUserId,
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const supportOwnerActor = {
      type: "board" as const,
      source: "cloud_tenant" as const,
      userId: ownerUserId,
      companyIds: [companyId],
      isInstanceAdmin: false,
      supportSession: true,
    };

    let currentNow = Date.parse("2026-09-01T12:00:00.000Z");
    const svc = attentionService(db, { now: () => currentNow });

    let sqlCount = 0;
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      sqlCount += 1;
      return Reflect.apply(origUnsafe, this, args);
    };

    try {
      // 1. Concurrent summary calls for the same actor coalesce onto 1 execution.
      sqlCount = 0;
      const concurrentResults = await Promise.all(
        Array.from({ length: 5 }, () => svc.summary(companyId, { userId: ownerUserId, actor: ownerActor })),
      );
      const coalescedStatementCount = sqlCount;
      expect(coalescedStatementCount).toBeGreaterThan(0);
      expect(coalescedStatementCount).toBeLessThanOrEqual(25);
      for (const res of concurrentResults) {
        expect(res.countsBySourceKind.review).toBe(1);
        expect(res.countsBySourceKind.issue_thread_interaction).toBe(1);
      }

      // Caller mutation of a returned summary must never corrupt sibling or cached state.
      concurrentResults[0]!.viewCounts.mine = 9999;
      expect(concurrentResults[1]!.viewCounts.mine).not.toBe(9999);

      // 2. Warm summary within 5s executes 0 SQL statements!
      currentNow += 2_000;
      sqlCount = 0;
      const warmOwner = await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBe(0);
      expect(warmOwner.countsBySourceKind.review).toBe(1);
      expect(warmOwner.viewCounts.mine).toBe(concurrentResults[1]!.viewCounts.mine);

      // 3. Different actor with distinct private-task visibility NEVER shares summary counts!
      sqlCount = 0;
      const peerSummary = await svc.summary(companyId, { userId: peerUserId, actor: peerActor });
      expect(sqlCount).toBeGreaterThan(0);
      expect(peerSummary.countsBySourceKind.review).toBe(0);
      expect(peerSummary.totalCount).toBe(warmOwner.totalCount - 1);

      // Support-session actor identity does not collide with ordinary session identity.
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: supportOwnerActor });
      expect(sqlCount).toBeGreaterThan(0);

      // Unusual/custom actor properties bypass warm TTL cache rather than risking cross-scope sharing.
      const customScopeActor = { ...ownerActor, customReadFence: "restricted" } as unknown as typeof ownerActor;
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: customScopeActor });
      expect(sqlCount).toBeGreaterThan(0);
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: customScopeActor });
      expect(sqlCount).toBeGreaterThan(0);

      // High-frequency run streaming telemetry events must NOT wipe the warm cache.
      publishLiveEvent({ companyId, type: "heartbeat.run.log", payload: { runId: "run-stream-1", chunk: "stdout" } });
      publishLiveEvent({ companyId, type: "heartbeat.run.event", payload: { runId: "run-stream-1", seq: 1 } });
      publishLiveEvent({ companyId, type: "heartbeat.run.progress", payload: { runId: "run-stream-1", phase: "running" } });
      publishLiveEvent({ companyId, type: "heartbeat.run.tool_progress", payload: { runId: "run-stream-1" } });
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBe(0);

      // Streaming telemetry arriving mid-flight must NOT discard the freshly computed warm cache entry.
      publishLiveEvent({ companyId, type: "activity.logged", payload: { entityType: "issue" } });
      let firedMidFlightStreamTelemetry = false;
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
        sqlCount += 1;
        if (!firedMidFlightStreamTelemetry) {
          firedMidFlightStreamTelemetry = true;
          publishLiveEvent({ companyId, type: "heartbeat.run.log", payload: { runId: "run-stream-1", chunk: "mid" } });
          publishLiveEvent({ companyId, type: "heartbeat.run.event", payload: { runId: "run-stream-1", seq: 2 } });
        }
        return Reflect.apply(origUnsafe, this, args);
      };
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(firedMidFlightStreamTelemetry).toBe(true);
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
        sqlCount += 1;
        return Reflect.apply(origUnsafe, this, args);
      };
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBe(0);

      // Pre-mutation in-flight read must NOT populate warm cache if a live event fires mid-read!
      publishLiveEvent({ companyId, type: "activity.logged", payload: { entityType: "issue" } });
      let firedMidFlightInvalidation = false;
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
        sqlCount += 1;
        if (!firedMidFlightInvalidation) {
          firedMidFlightInvalidation = true;
          publishLiveEvent({ companyId, type: "heartbeat.run.status", payload: {} });
        }
        return Reflect.apply(origUnsafe, this, args);
      };
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(firedMidFlightInvalidation).toBe(true);
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
        sqlCount += 1;
        return Reflect.apply(origUnsafe, this, args);
      };
      // Next call must miss because the mid-flight live event invalidated that generation!
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBeGreaterThan(0);

      // Other company does not collide or evict `companyId`.
      await svc.summary(other.companyId, {
        userId: ownerUserId,
        actor: { ...ownerActor, companyIds: [other.companyId] },
      });
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBe(0);

      // 4. Company live event invalidates `companyId` summary cache in 0ms (without evicting `other.companyId`)!
      publishLiveEvent({ companyId, type: "activity.logged", payload: { entityType: "issue" } });
      sqlCount = 0;
      await svc.summary(other.companyId, {
        userId: ownerUserId,
        actor: { ...ownerActor, companyIds: [other.companyId] },
      });
      expect(sqlCount).toBe(0);

      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBeGreaterThan(0);

      // 5. Attention mutation (`hideForUser` archive) invalidates immediately (`0ms` stale window)!
      await svc.hideForUser(companyId, {
        sourceKind: "issue_thread_interaction",
        sourceId: sharedInteractionId,
        userId: ownerUserId,
        actor: ownerActor,
        mode: "archive",
      });
      sqlCount = 0;
      const afterArchive = await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBeGreaterThan(0);
      expect(afterArchive.countsBySourceKind.issue_thread_interaction).toBe(0);
      expect(afterArchive.viewCounts.archived).toBe(warmOwner.viewCounts.archived + 1);

      // 6. Advancing past 5s TTL expires warm entry cleanly.
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBe(0);
      currentNow += 5_001;
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: ownerActor });
      expect(sqlCount).toBeGreaterThan(0);

      // 7. Real `actorMiddleware` session, local_trusted, cloud_tenant, and board_key actors
      // (carrying `userName`, `userEmail`, `canManageExperimentalSettings`, `keyCompanyId`, etc.)
      // hit the warm summary cache on `/attention/summary`, and company-scoped updates/transactions
      // in `companyId` never evict `other.companyId`!
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        status: "active",
        membershipRole: "owner",
      });
      const sessionApp = express();
      sessionApp.use(express.json());
      sessionApp.use(
        actorMiddleware(db, {
          deploymentMode: "authenticated",
          resolveSession: async () => ({
            user: { id: ownerUserId, name: "Owner User", email: "owner@example.com" },
            session: { id: "sess-1", userId: ownerUserId },
          }),
        }),
      );
      sessionApp.use("/api", attentionRoutes(db));
      sessionApp.use(errorHandler);

      await request(sessionApp).get(`/api/companies/${companyId}/attention/summary`).expect(200);
      // After initial auth membership cache warm-up, warm `/attention/summary` executes 0 attention SQL queries.
      sqlCount = 0;
      await request(sessionApp).get(`/api/companies/${companyId}/attention/summary`).expect(200);
      expect(sqlCount).toBe(0);

      const cloudTenantActor = {
        type: "board" as const,
        source: "cloud_tenant" as const,
        userId: ownerUserId,
        userName: "Cloud Owner",
        userEmail: "owner@example.com",
        companyIds: [other.companyId],
        memberships: [{ companyId: other.companyId, membershipRole: "owner", status: "active" }],
        isInstanceAdmin: false,
        canManageExperimentalSettings: true,
      };
      const boardKeyActor = {
        type: "board" as const,
        source: "board_key" as const,
        userId: ownerUserId,
        userName: "Board Key Owner",
        userEmail: "owner@example.com",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        isInstanceAdmin: false,
        ignoreInstanceAdmin: true,
        keyId: "key-1",
        keyCompanyId: companyId,
        keyLockedProfile: null,
        keyScopes: null,
      };
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });
      sqlCount = 0;
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });
      expect(sqlCount).toBe(0);

      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      expect(sqlCount).toBe(0);

      // Seed a run in `companyId`, re-warm both companies, then run company-scoped `.set().where()`,
      // `.returning()` by-id update, transaction update, and non-summary `activityLog` insert.
      const scopedRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: scopedRunId,
        companyId,
        agentId: workerId,
        invocationSource: "on_demand",
        status: "queued",
      });
      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });

      // Non-summary table write evicts neither company.
      await db.insert(activityLog).values({
        companyId,
        actorType: "user",
        actorId: ownerUserId,
        action: "issue.viewed",
        entityType: "issue",
        entityId: sharedIssueId,
      });
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });
      expect(sqlCount).toBe(0);

      // Ordinary `.set(...)` without `companyId` in payload, scoped in `.where(...)`, evicts ONLY `companyId`.
      await db
        .update(heartbeatRuns)
        .set({ status: "running", startedAt: new Date(currentNow) })
        .where(and(eq(heartbeatRuns.id, scopedRunId), eq(heartbeatRuns.companyId, companyId)));
      sqlCount = 0;
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });
      expect(sqlCount).toBe(0);
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      expect(sqlCount).toBeGreaterThan(0);

      // Transaction touching `companyId` evicts ONLY `companyId`, leaving `other.companyId` warm.
      await db.transaction(async (tx) => {
        await tx
          .update(heartbeatRuns)
          .set({ status: "succeeded", finishedAt: new Date(currentNow) })
          .where(and(eq(heartbeatRuns.id, scopedRunId), eq(heartbeatRuns.companyId, companyId)));
      });
      sqlCount = 0;
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });
      expect(sqlCount).toBe(0);
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      expect(sqlCount).toBeGreaterThan(0);

      // By-id `.update(...).where(eq(issues.id, ...)).returning()` extracts `companyId` from returned row.
      await db
        .update(issues)
        .set({ title: "Shared question updated" })
        .where(eq(issues.id, sharedIssueId))
        .returning();
      sqlCount = 0;
      await svc.summary(other.companyId, { userId: ownerUserId, actor: cloudTenantActor });
      expect(sqlCount).toBe(0);
      sqlCount = 0;
      await svc.summary(companyId, { userId: ownerUserId, actor: boardKeyActor });
      expect(sqlCount).toBeGreaterThan(0);
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }
  });

  it("preserves exact blocker weights, summary counts, queue filtering, and Server-Timing phases across overlapped post-source waves", async () => {
    const { companyId, workerId } = await seedCompany("POW");
    const ownerUserId = "owner-user-pow";
    const now = Date.parse("2026-07-24T12:00:00.000Z");

    const heavyBlockerId = await insertIssue({
      companyId,
      identifier: "POW-1",
      title: "Heavy terminal blocker",
      status: "blocked",
      assigneeUserId: ownerUserId,
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1),
    });
    const lightBlockerId = await insertIssue({
      companyId,
      identifier: "POW-2",
      title: "Light terminal blocker",
      status: "blocked",
      assigneeUserId: ownerUserId,
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1),
    });
    const depA = await insertIssue({ companyId, identifier: "POW-3", title: "Dep A", status: "blocked" });
    const depB = await insertIssue({ companyId, identifier: "POW-4", title: "Dep B", status: "blocked" });
    const depC = await insertIssue({ companyId, identifier: "POW-5", title: "Dep C", status: "blocked" });
    await db.insert(issueRelations).values([
      { companyId, issueId: heavyBlockerId, relatedIssueId: depA, type: "blocks" },
      { companyId, issueId: heavyBlockerId, relatedIssueId: depB, type: "blocks" },
      { companyId, issueId: lightBlockerId, relatedIssueId: depC, type: "blocks" },
    ]);

    const snoozedBlockerId = await insertIssue({
      companyId,
      identifier: "POW-6",
      title: "Snoozed blocker",
      status: "blocked",
      assigneeUserId: ownerUserId,
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() - 1),
    });
    await db.insert(decisionTriage).values({
      companyId,
      sourceKind: "blocker_attention",
      sourceId: snoozedBlockerId,
      snoozedUntil: new Date(now + 60 * 60 * 1000),
      setByType: "user",
      setByUserId: ownerUserId,
    });

    const [queue] = await db
      .insert(decisionQueues)
      .values({
        companyId,
        key: "pow-queue",
        title: "POW Queue",
        seedRulesEnabled: false,
        createdByType: "user",
        createdByUserId: ownerUserId,
      })
      .returning({ id: decisionQueues.id });
    await db.insert(decisionQueueItems).values({
      companyId,
      queueId: queue!.id,
      sourceKind: "blocker_attention",
      sourceId: lightBlockerId,
      addedByType: "user",
      addedByUserId: ownerUserId,
    });

    const questionIssueId = await insertIssue({
      companyId,
      identifier: "POW-7",
      title: "Needs confirmation",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: questionIssueId,
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: workerId,
      addresseeUserId: ownerUserId,
      payload: { version: 1, prompt: "Ship it?" },
    });

    const svc = attentionService(db, { now: () => now });
    const { createAttentionReadTiming } = await import("../services/attention-read-timing.js");

    const summaryTiming = createAttentionReadTiming();
    const summary = await svc.summary(companyId, { userId: ownerUserId, timing: summaryTiming });
    const summaryHeader = summaryTiming.header();
    expect(summaryHeader).toContain("attention_audience;");
    expect(summaryHeader).toContain("attention_enrichment;");
    expect(summary.viewCounts.mine).toBe(3);

    const allTiming = createAttentionReadTiming();
    const allFeed = await svc.list(companyId, {
      userId: ownerUserId,
      view: "mine",
      all: true,
      allowUnscopedAll: true,
      timing: allTiming,
    });
    const allHeader = allTiming.header();
    expect(allHeader).toContain("attention_audience;");
    expect(allHeader).toContain("attention_enrichment;");
    expect(allHeader).toContain("attention_blocked_work_counts;");
    expect(allHeader).toContain("attention_presentation;");

    expect(allFeed.viewCounts).toEqual(summary.viewCounts);
    expect(allFeed.items.some((item) => item.subject.id === snoozedBlockerId)).toBe(false);
    const heavyItem = allFeed.items.find((item) => item.subject.id === heavyBlockerId);
    const lightItem = allFeed.items.find((item) => item.subject.id === lightBlockerId);
    expect(heavyItem?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 2 });
    expect(lightItem?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 1 });
    expect(heavyItem!.rank).toBeLessThan(lightItem!.rank);
    const interactionItem = allFeed.items.find((item) => item.subject.id === interactionId);
    expect(interactionItem?.originAgentName).toBeTruthy();
    expect(interactionItem?.interaction?.id).toBe(interactionId);

    const queueTiming = createAttentionReadTiming();
    const queueFeed = await svc.list(companyId, {
      userId: ownerUserId,
      view: "mine",
      all: true,
      queue: "pow-queue",
      timing: queueTiming,
    });
    const queueHeader = queueTiming.header();
    expect(queueHeader).toContain("attention_blocked_work_counts;");
    expect(queueHeader).toContain("attention_presentation;");
    expect(queueFeed.items.map((item) => item.subject.id)).toEqual([lightBlockerId]);
    expect(queueFeed.items[0]?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 1 });
  });

  describe("terminal blocker cards", () => {
    async function insertPausedAgent(companyId: string) {
      const id = randomUUID();
      await db.insert(agents).values({
        id,
        companyId,
        name: "Paused Owner",
        role: "engineer",
        status: "paused",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      return id;
    }

    it("does not raise a board card for work routed to an invokable agent unblock owner", async () => {
      const { companyId, workerId } = await seedCompany("ATG");
      const waitingId = await insertIssue({
        companyId,
        identifier: "ATG-1",
        title: "Waiting on an outside reply",
        status: "blocked",
        assigneeAgentId: workerId,
        unblockDescriptor: { owner: { agentId: workerId }, action: "Resume when the outside reply arrives." },
        blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1),
        blockedOwnerNotifiedAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 2),
      });
      const dependantId = await insertIssue({ companyId, identifier: "ATG-2", title: "Dependant", status: "blocked" });
      await db.insert(issueRelations).values({ companyId, issueId: waitingId, relatedIssueId: dependantId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });

      expect(feed.items.filter((item) => item.sourceKind === "blocker_attention")).toEqual([]);
    });

    it("explains a dead unblock path with its cause, owner and unblock step", async () => {
      const { companyId } = await seedCompany("ATK");
      const pausedId = await insertPausedAgent(companyId);
      const waitingId = await insertIssue({
        companyId,
        identifier: "ATK-1",
        title: "Owner went away",
        status: "blocked",
        assigneeAgentId: pausedId,
        unblockDescriptor: { owner: { agentId: pausedId }, action: "Resume when the outside reply arrives" },
        blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1),
        blockedOwnerNotifiedAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 2),
      });
      const dependantId = await insertIssue({ companyId, identifier: "ATK-2", title: "Dependant", status: "blocked" });
      await db.insert(issueRelations).values({ companyId, issueId: waitingId, relatedIssueId: dependantId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const rows = feed.items.filter((item) => item.sourceKind === "blocker_attention");

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        subject: { id: waitingId },
        whyNow: "Blocked with no open blocker, pending request, or invokable unblock owner. "
          + "Unblock step (Paused Owner (paused)): Resume when the outside reply arrives. Blocks 1 task.",
      });
      expect(rows[0]?.decisionVerbs.find((verb) => verb.id === "unblock")?.description)
        .toBe("Resume when the outside reply arrives");
    });

    it("names an invokable unblock owner that was never sent the request", async () => {
      const { companyId, workerId } = await seedCompany("ATU");
      const waitingId = await insertIssue({
        companyId,
        identifier: "ATU-1",
        title: "Owner not yet told",
        status: "blocked",
        assigneeAgentId: workerId,
        unblockDescriptor: { owner: { agentId: workerId }, action: "Resume when the outside reply arrives" },
      });
      const dependantId = await insertIssue({ companyId, identifier: "ATU-2", title: "Dependant", status: "blocked" });
      await db.insert(issueRelations).values({ companyId, issueId: waitingId, relatedIssueId: dependantId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const row = feed.items.find((item) => item.dedupKey === `blocker:${waitingId}`);

      expect(row?.whyNow).toBe(
        "Blocked; its unblock owner Worker has not been sent the request. "
          + "Unblock step (Worker): Resume when the outside reply arrives. Blocks 1 task.",
      );
    });

    it("counts the union of blocked parents and explicitly blocked work", async () => {
      const { companyId, workerId } = await seedCompany("ATM");
      const parentId = await insertIssue({ companyId, identifier: "ATM-1", title: "Blocked parent", status: "blocked" });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATM-2",
        title: "Stalled review leaf",
        status: "in_review",
        parentId,
        assigneeAgentId: workerId,
      });
      const todoId = await insertIssue({ companyId, identifier: "ATM-3", title: "Explicitly blocked follow-up", status: "todo" });
      await db.insert(issueRelations).values({ companyId, issueId: leafId, relatedIssueId: todoId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const row = feed.items.find((item) => item.dedupKey === `blocker:${leafId}`);

      expect(row?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 2 });
      expect(row?.whyNow).toContain("Blocks 2 tasks.");
    });

    it("names a saved future monitor instead of denying it", async () => {
      const { companyId, workerId } = await seedCompany("ATO");
      const parentId = await insertIssue({ companyId, identifier: "ATO-1", title: "Blocked parent", status: "blocked" });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATO-2",
        title: "Monitored review leaf",
        status: "in_review",
        parentId,
        assigneeAgentId: workerId,
      });
      const dueAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await db.update(issues).set({ monitorNextCheckAt: dueAt }).where(eq(issues.id, leafId));

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const row = feed.items.find((item) => item.dedupKey === `blocker:${leafId}`);

      // Blocker attention still surfaces this leaf here (monitor liveness is
      // upstream #10398). The card must not claim the monitor is absent.
      expect(row?.whyNow).not.toContain("scheduled monitor");
      expect(row?.whyNow).toContain(`its monitor is next due ${dueAt.toISOString()}`);
    });

    it("does not deny a saved agent review participant on a stalled review", async () => {
      const { companyId, workerId, reviewerId } = await seedCompany("ATP");
      const parentId = await insertIssue({ companyId, identifier: "ATP-1", title: "Blocked parent", status: "blocked" });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATP-2",
        title: "Review with a saved agent participant",
        status: "in_review",
        parentId,
        assigneeAgentId: workerId,
        executionState: pendingAgentExecutionState(reviewerId),
      });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const row = feed.items.find((item) => item.dedupKey === `blocker:${leafId}`);

      expect(row?.whyNow).toContain("In review with no active run or scheduled monitor.");
      expect(row?.whyNow).not.toContain("no reviewer");
    });

    it("shows no card, title or unblock step to a viewer who cannot read the terminal blocker", async () => {
      const { companyId } = await seedCompany("ATH");
      const pausedId = await insertPausedAgent(companyId);
      const privateId = randomUUID();
      await insertIssue({
        id: privateId,
        companyId,
        identifier: "ATH-1",
        title: "Confidential blocker",
        status: "blocked",
        assigneeAgentId: pausedId,
        unblockDescriptor: { owner: { agentId: pausedId }, action: "Confidential unblock step" },
        blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1),
        blockedOwnerNotifiedAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 2),
        visibility: "private",
        privacyRootIssueId: privateId,
        responsibleUserId: "private-owner",
      });
      const visibleId = await insertIssue({ companyId, identifier: "ATH-2", title: "Visible dependant", status: "blocked" });
      await db.insert(issueRelations).values({ companyId, issueId: privateId, relatedIssueId: visibleId, type: "blocks" });

      const boardFeed = await attentionService(db).list(companyId, { userId: "board-user" });
      expect(boardFeed.items.find((item) => item.dedupKey === `blocker:${privateId}`)?.whyNow)
        .toContain("Confidential unblock step");

      const actor = {
        type: "board" as const,
        source: "session" as const,
        userId: "non-member",
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      const feed = await attentionService(db).list(companyId, { userId: actor.userId, actor });
      const serialized = JSON.stringify(feed);
      expect(feed.items.some((item) => item.dedupKey === `blocker:${privateId}`)).toBe(false);
      expect(serialized).not.toContain("Confidential blocker");
      expect(serialized).not.toContain("Confidential unblock step");
      expect(serialized).not.toContain(privateId);
    });

    it("counts the blocked parents of a stalled review child and names its owner", async () => {
      const { companyId, workerId } = await seedCompany("ATS");
      const rootId = await insertIssue({ companyId, identifier: "ATS-1", title: "Root", status: "blocked" });
      const middleId = await insertIssue({
        companyId,
        identifier: "ATS-2",
        title: "Middle",
        status: "blocked",
        parentId: rootId,
      });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATS-3",
        title: "Stalled review leaf",
        status: "in_review",
        parentId: middleId,
        assigneeAgentId: workerId,
      });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const rows = feed.items.filter((item) => item.sourceKind === "blocker_attention");

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        subject: { id: leafId },
        whyNow: "In review with no active run or scheduled monitor. Owner: Worker. Blocks 2 tasks.",
        detail: { kind: "blocker", blockedTaskCount: 2 },
      });
    });
  });
});
