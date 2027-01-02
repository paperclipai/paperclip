import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  activityLog, agents, chatConversations, chatEndpoints, companies, createDb, documents, heartbeatRuns, issueComments, issueDocuments, issueInboxArchives, issueReadStates, issues, issueThreadInteractions, projectAccessMembers, projects, toolApplications, toolConnections,
} from "@paperclipai/db";
import { INBOX_MINE_ISSUE_STATUS_FILTER } from "@paperclipai/shared";
import { expect, it } from "vitest";
import { issueReadSqlCondition } from "../services/authorization.js";
import {
  ISSUE_NON_PARTICIPATION_ACTIVITY_ACTIONS,
  ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS,
} from "../services/issue-participation.js";
import { selectParticipationCandidates } from "../services/issue-participation-candidates.js";
import { selectSearchCandidatePage } from "../services/issue-search-candidates.js";
import { selectPriorityCandidatePage } from "../services/issue-updated-candidates.js";
import { issueService, unreadForUserCondition, type IssueFilters } from "../services/issues.js";
import { projectService } from "../services/projects.js";
import { parseTaskSearch } from "../services/task-search.js";
import { captureClientQueries, captureTransactionQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

// The Mine list ranks candidates from the participation UNION
// (`touchedCandidates: "participation"`). These tests run the original
// `touchedByUserCondition` scan beside it and require identical ordered rows.
describeEmbeddedPostgres("Mine inbox participation candidates", () => {
  const ctx = useEmbeddedPostgres("inbox-mine-candidates-");
  const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 0, minute));

  async function mineFilters(userId: string, overrides: Partial<IssueFilters> = {}): Promise<IssueFilters> {
    return {
      readCondition: await issueReadSqlCondition(ctx.db, { type: "board", source: "session", userId, authorizingUserId: userId } as never),
      touchedByUserId: userId, inboxArchivedByUserId: userId,
      status: INBOX_MINE_ISSUE_STATUS_FILTER, listProjection: "index",
      sortField: "updated", sortDir: "desc", limit: 100,
      includeRoutineExecutions: true, includeLiveDescendantSummary: true,
      ...overrides,
    };
  }

  async function compare(companyId: string, filters: IssueFilters) {
    const svc = issueService(ctx.db);
    const scan = await svc.list(companyId, { ...filters, touchedCandidates: "scan" });
    const ranked = await svc.list(companyId, { ...filters, touchedCandidates: "participation" });
    expect(ranked.map((row) => row.id)).toEqual(scan.map((row) => row.id));
    expect(JSON.parse(JSON.stringify(ranked))).toEqual(JSON.parse(JSON.stringify(scan)));
    return scan.map((row) => row.id);
  }

  it("selects the same ordered rows and payloads as the touched scan across participation edge cases", async () => {
    const companyId = randomUUID(), foreignCompanyId = randomUUID();
    const userId = `mine-${randomUUID()}`, otherUserId = `other-${randomUUID()}`;
    await ctx.db.insert(companies).values([
      { id: companyId, name: "Mine candidates", issuePrefix: `M${companyId.slice(0, 6).toUpperCase()}` },
      { id: foreignCompanyId, name: "Foreign", issuePrefix: `F${foreignCompanyId.slice(0, 6).toUpperCase()}` },
    ]);
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Worker", adapterType: "process", status: "active" }).returning();
    const named = new Map<string, string>();
    const add = async (name: string, values: Partial<typeof issues.$inferInsert> = {}, minute = named.size) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId, title: name, status: "todo", createdByUserId: otherUserId,
        createdAt: at(0), updatedAt: at(minute), ...values,
      }).returning();
      named.set(name, row!.id);
      return row!.id;
    };
    const activity = (issueId: string, values: Partial<typeof activityLog.$inferInsert>) => ctx.db.insert(activityLog).values({
      companyId, entityType: "issue", entityId: issueId, actorType: "user", actorId: userId, action: "issue.updated", createdAt: at(500), ...values,
    });
    const comment = (issueId: string, values: Partial<typeof issueComments.$inferInsert>) => ctx.db.insert(issueComments).values({
      companyId, issueId, body: "note", authorUserId: userId, createdAt: at(400), ...values,
    });

    // Included: every participation source, done work, and re-activated archives.
    await add("created by me", { createdByUserId: userId });
    await add("assigned to me", { assigneeUserId: userId, createdByUserId: null, createdByAgentId: agent!.id });
    await activity(await add("updated by me"), {});
    await comment(await add("commented by me"), {});
    await add("done by me", { createdByUserId: userId, status: "done", completedAt: at(30) });
    const pending = await add("pending request", { createdByUserId: null, createdByAgentId: agent!.id });
    await ctx.db.insert(issueThreadInteractions).values({
      companyId, issueId: pending, kind: "request_confirmation", status: "pending", addresseeUserId: userId,
      payload: { version: 1, prompt: "Confirm?" } as never, createdAt: at(600),
    });
    const reactivated = await add("archived then re-activated", { createdByUserId: userId });
    await ctx.db.insert(issueInboxArchives).values({ companyId, issueId: reactivated, userId, archivedAt: at(700) });
    await comment(reactivated, { authorUserId: otherUserId, createdAt: at(800) });
    const readIssue = await add("read with later agent comment", { createdByUserId: userId });
    await ctx.db.insert(issueReadStates).values({ companyId, issueId: readIssue, userId, lastReadAt: at(900) });
    await comment(readIssue, { authorUserId: null, authorAgentId: agent!.id, createdAt: at(950) });
    const liveChild = await add("live child of mine", { createdByUserId: userId, parentId: named.get("created by me")! });
    const [run] = await ctx.db.insert(heartbeatRuns).values({ companyId, agentId: agent!.id, status: "running", contextSnapshot: { issueId: liveChild } }).returning();
    await ctx.db.update(issues).set({ executionRunId: run!.id }).where(sql`${issues.id} = ${liveChild}`);

    // Excluded by both selections.
    const archived = await add("archived without new activity", { createdByUserId: userId });
    await ctx.db.insert(issueInboxArchives).values({ companyId, issueId: archived, userId, archivedAt: at(990) });
    await comment(await add("mention only"), { authorUserId: otherUserId, body: `@${userId} please look` });
    await activity(await add("read audit only"), { action: "issue.read_marked" });
    const upper = await add("uppercase entity id");
    await activity(upper, { entityId: upper.toUpperCase() });
    await comment(await add("channel comment"), { metadata: { sourceChannel: "slack" } as never });
    await add("agent created with my user id", { createdByUserId: userId, createdByAgentId: agent!.id });
    await add("cancelled by me", { createdByUserId: userId, status: "cancelled" });
    await add("hidden by me", { createdByUserId: userId, hiddenAt: at(1) });
    await add("harness by me", { createdByUserId: userId, harnessKind: "synthetic" });
    await add("plugin operation by me", { createdByUserId: userId, originKind: "plugin:demo:operation" });
    const privateId = randomUUID();
    await add("private to someone else", {
      id: privateId, visibility: "private", privacyRootIssueId: privateId, responsibleUserId: otherUserId,
    });
    await activity(privateId, {});
    const answered = await add("answered request", { createdByUserId: null, createdByAgentId: agent!.id });
    await ctx.db.insert(issueThreadInteractions).values({
      companyId, issueId: answered, kind: "request_confirmation", status: "answered", addresseeUserId: userId,
      payload: { version: 1, prompt: "Confirm?" } as never,
    });
    await ctx.db.insert(issues).values({ companyId: foreignCompanyId, title: "foreign", createdByUserId: userId });

    // Page pressure: more than 100 touched issues, many with tied activity times.
    for (let index = 0; index < 130; index++) {
      await add(`bulk ${index}`, { createdByUserId: userId, status: index % 3 === 0 ? "done" : "in_progress" }, index % 4);
    }
    for (let index = 0; index < 40; index++) await add(`untouched ${index}`, {}, 1000 + index);

    const ids = await compare(companyId, await mineFilters(userId));
    expect(ids).toHaveLength(100);
    const all = await compare(companyId, await mineFilters(userId, { limit: 1000 }));
    for (const name of [
      "created by me", "assigned to me", "updated by me", "commented by me", "done by me", "pending request",
      "archived then re-activated", "read with later agent comment", "live child of mine",
    ]) expect(all, name).toContain(named.get(name));
    for (const name of [
      "archived without new activity", "mention only", "read audit only", "uppercase entity id", "channel comment",
      "agent created with my user id", "cancelled by me", "hidden by me", "harness by me", "plugin operation by me",
      "private to someone else", "answered request", "untouched 0",
    ]) expect(all, name).not.toContain(named.get(name));
    expect(all.indexOf(named.get("archived then re-activated")!)).toBeLessThan(all.indexOf(named.get("created by me")!));

    // Other selection shapes stay equivalent: no archive filter, other statuses,
    // offsets, ascending order, unrestricted read access, and another user.
    await compare(companyId, await mineFilters(userId, { inboxArchivedByUserId: undefined }));
    await compare(companyId, await mineFilters(userId, { status: "done", listProjection: undefined, includeLiveDescendantSummary: false }));
    await compare(companyId, await mineFilters(userId, { offset: 50, limit: 30 }));
    await compare(companyId, await mineFilters(userId, { sortDir: "asc" }));
    await compare(companyId, { ...await mineFilters(userId), readCondition: sql<boolean>`true` });
    expect(await compare(companyId, await mineFilters(otherUserId, { limit: 1000 }))).toContain(named.get("archived then re-activated"));
    expect(await compare(companyId, await mineFilters(`nobody-${randomUUID()}`))).toEqual([]);
  });

  it("matches the touched scan for open/private projects, metadata sections, pre-1970 timestamps, all-archived pages, and all sort orders", async () => {
    const companyId = randomUUID();
    const userId = `mine-edge-${randomUUID()}`, otherUserId = `other-edge-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Mine edges", issuePrefix: `E${companyId.slice(0, 6).toUpperCase()}` });
    const [openProject, memberPrivateProject, hiddenPrivateProject] = await ctx.db.insert(projects).values([
      { companyId, name: "Open project", status: "in_progress", visibility: "open" },
      { companyId, name: "Member private project", status: "in_progress", visibility: "private" },
      { companyId, name: "Hidden private project", status: "in_progress", visibility: "private" },
    ]).returning();
    await ctx.db.insert(projectAccessMembers).values({
      companyId, projectId: memberPrivateProject!.id, subjectType: "user", subjectId: userId,
    });
    const add = async (title: string, values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId, title, status: "todo", createdByUserId: otherUserId,
        createdAt: at(0), updatedAt: at(10), ...values,
      }).returning();
      return row!.id;
    };
    const openProjTask = await add("open project task", { projectId: openProject!.id, createdByUserId: userId, priority: "high", updatedAt: at(20) });
    const memberPrivateTask = await add("member private task", { projectId: memberPrivateProject!.id, priority: "critical", updatedAt: at(15) });
    const hiddenPrivateTask = await add("hidden private task", { projectId: hiddenPrivateProject!.id, priority: "critical", updatedAt: at(25) });
    const benignSectionsTask = await add("benign sections comment", { priority: "low", updatedAt: at(5) });
    const senderSectionsTask = await add("sender provider sections comment", { priority: "high", updatedAt: at(30) });
    const preEpochTask = await add("pre-1970 timestamp", { createdByUserId: userId, updatedAt: new Date("1969-12-31T23:59:00Z") });
    const archivedReactivated = await add("all-archived reactivated", { createdByUserId: userId, updatedAt: at(40) });
    await ctx.db.insert(activityLog).values([
      { companyId, entityType: "issue", entityId: memberPrivateTask, actorType: "user", actorId: userId, action: "issue.updated", createdAt: at(16) },
      { companyId, entityType: "issue", entityId: hiddenPrivateTask, actorType: "user", actorId: userId, action: "issue.updated", createdAt: at(26) },
    ]);
    await ctx.db.insert(issueComments).values([
      {
        companyId, issueId: benignSectionsTask, authorUserId: userId, body: "structured note", createdAt: at(18),
        metadata: { sections: [{ title: "Summary", rows: [{ type: "key_value", label: "Owner", value: "me" }] }] } as never,
      },
      {
        companyId, issueId: senderSectionsTask, authorUserId: userId, body: "mirrored channel message", createdAt: at(31),
        metadata: { sections: [{ title: "Slack sender", rows: [{ type: "key_value", label: "Provider ID", value: "U123" }] }] } as never,
      },
      { companyId, issueId: archivedReactivated, authorUserId: otherUserId, body: "new reply", createdAt: at(60) },
    ]);
    // Archive all participated tasks so unarchived seed count < limit (cutoff falls back to NULL).
    for (const issueId of [openProjTask, memberPrivateTask, benignSectionsTask, preEpochTask]) {
      await ctx.db.insert(issueInboxArchives).values({ companyId, issueId, userId, archivedAt: at(90) });
    }
    await ctx.db.insert(issueInboxArchives).values({ companyId, issueId: archivedReactivated, userId, archivedAt: at(50) });

    const cloudReadCondition = await issueReadSqlCondition(ctx.db, {
      type: "board", source: "cloud_tenant", userId, authorizingUserId: userId, isInstanceAdmin: false,
    } as never);
    const base = await mineFilters(userId, { readCondition: cloudReadCondition, limit: 10 });
    expect(await compare(companyId, base)).toEqual([archivedReactivated]);

    // Unarchive to exercise open/private project filtering, sections filtering, pre-1970 cutoff guard, and all sort fields.
    await ctx.db.delete(issueInboxArchives).where(sql`${issueInboxArchives.companyId} = ${companyId}`);
    const ids = await compare(companyId, { ...base, limit: 2 });
    expect(ids).toHaveLength(2);
    const allIds = await compare(companyId, { ...base, limit: 100 });
    expect(allIds).toContain(openProjTask);
    expect(allIds).toContain(memberPrivateTask);
    expect(allIds).toContain(benignSectionsTask);
    expect(allIds).toContain(preEpochTask);
    expect(allIds).not.toContain(hiddenPrivateTask);
    expect(allIds).not.toContain(senderSectionsTask);

    await compare(companyId, { ...base, sortField: "id", sortDir: "asc", limit: 100 });
    await compare(companyId, { ...base, sortField: "id", sortDir: "desc", limit: 3, offset: 1 });
    await compare(companyId, { ...base, sortField: "created", sortDir: "asc", limit: 100 });
    await compare(companyId, { ...base, sortField: "created", sortDir: "desc", limit: 3, offset: 1 });
    await compare(companyId, { ...base, sortField: undefined, sortDir: undefined, limit: 100 });
  });

  it("matches the touched scan for tidy-inbox early archive reactivation across status, done/completedAt, comments, mentions, and chat noise", async () => {
    const companyId = randomUUID();
    const userId = `tidy-${randomUUID()}`, otherUserId = `tidy-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Tidy Mine", issuePrefix: `T${companyId.slice(0, 6).toUpperCase()}` });
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Worker", adapterType: "process", status: "active" }).returning();
    const add = async (title: string, values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId, title, status: "todo", createdByUserId: userId,
        createdAt: at(0), updatedAt: at(10), ...values,
      }).returning();
      return row!.id;
    };

    const activeUnarchived = await add("active unarchived", { updatedAt: at(20) });
    const chatOriginNoise = await add("chat origin only", { originKind: "chat_channel", updatedAt: at(25) });
    const autoCleanupNoise = await add("auto cleanup only", { createdByUserId: otherUserId, updatedAt: at(26) });
    const archivedQuiet = await add("archived quiet", { updatedAt: at(30) });
    const archivedStatusReview = await add("archived status in_review", { status: "in_review", updatedAt: at(31) });
    const archivedDoneAfterCompleted = await add("archived done after completedAt", {
      status: "done", completedAt: at(50), updatedAt: at(32),
    });
    const archivedDoneBeforeCompleted = await add("archived done before completedAt", {
      status: "done", completedAt: at(90), updatedAt: at(33),
    });
    const archivedMentioned = await add("archived mentioned by agent", { updatedAt: at(34) });
    const archivedOtherHumanComment = await add("archived other human comment", { updatedAt: at(35) });
    const archivedOwnCommentOnly = await add("archived own comment only", { updatedAt: at(36) });

    await ctx.db.insert(issueInboxArchives).values([
      { companyId, issueId: archivedQuiet, userId, archivedAt: at(60) },
      { companyId, issueId: archivedStatusReview, userId, archivedAt: at(60) },
      { companyId, issueId: archivedDoneAfterCompleted, userId, archivedAt: at(60) },
      { companyId, issueId: archivedDoneBeforeCompleted, userId, archivedAt: at(60) },
      { companyId, issueId: archivedMentioned, userId, archivedAt: at(60) },
      { companyId, issueId: archivedOtherHumanComment, userId, archivedAt: at(60) },
      { companyId, issueId: archivedOwnCommentOnly, userId, archivedAt: at(60) },
    ]);
    await ctx.db.insert(activityLog).values([
      {
        companyId, entityType: "issue", entityId: autoCleanupNoise, actorType: "user", actorId: userId,
        action: "issue.recovery_action_resolved",
        details: { source: "source_revalidation", trigger: "read_projection" },
        createdAt: at(70),
      },
      {
        companyId, entityType: "issue", entityId: archivedStatusReview, actorType: "agent", actorId: agent!.id,
        action: "issue.updated", details: { status: "in_review", _previous: { status: "in_progress" } },
        createdAt: at(71),
      },
      {
        companyId, entityType: "issue", entityId: archivedDoneAfterCompleted, actorType: "agent", actorId: agent!.id,
        action: "issue.updated", details: { status: "done", _previous: { status: "in_review" } },
        createdAt: at(72),
      },
      {
        companyId, entityType: "issue", entityId: archivedDoneBeforeCompleted, actorType: "agent", actorId: agent!.id,
        action: "issue.updated", details: { status: "done", _previous: { status: "in_review" } },
        createdAt: at(73),
      },
    ]);
    await ctx.db.insert(issueComments).values([
      {
        companyId, issueId: archivedMentioned, authorAgentId: agent!.id, authorType: "agent",
        body: `Ready for [review](user://${userId})`, createdAt: at(74),
      },
      {
        companyId, issueId: archivedOtherHumanComment, authorUserId: otherUserId, authorType: "user",
        body: "Quick follow-up", createdAt: at(75),
      },
      {
        companyId, issueId: archivedOwnCommentOnly, authorUserId: userId, authorType: "user",
        body: "Self note after archive", createdAt: at(76),
      },
    ]);

    const ids = await compare(companyId, await mineFilters(userId, { limit: 100 }));
    expect(ids).toContain(activeUnarchived);
    expect(ids).toContain(archivedStatusReview);
    expect(ids).toContain(archivedDoneBeforeCompleted);
    expect(ids).toContain(archivedMentioned);
    expect(ids).toContain(archivedOtherHumanComment);
    expect(ids).not.toContain(chatOriginNoise);
    expect(ids).not.toContain(autoCleanupNoise);
    expect(ids).not.toContain(archivedQuiet);
    expect(ids).not.toContain(archivedDoneAfterCompleted);
    expect(ids).not.toContain(archivedOwnCommentOnly);
  });

  it("orders general updated-desc index pages identically to the full scan across comments, logs, ties, offsets, pre-1970 timestamps, waiting Slack threads, and private issues", async () => {
    const companyId = randomUUID();
    const userId = `upd-${randomUUID()}`;
    const otherUserId = `upd-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Updated candidates", issuePrefix: `U${companyId.slice(0, 6).toUpperCase()}` });
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Worker", adapterType: "process", status: "active" }).returning();
    const [appRow] = await ctx.db.insert(toolApplications).values({ companyId, name: "Slack", type: "chat" }).returning();
    const connId = randomUUID();
    await ctx.db.insert(toolConnections).values({ id: connId, companyId, applicationId: appRow!.id, uid: connId, name: "Slack", transport: "chat_sdk", connectionPurpose: "channel" });
    const endpointId = randomUUID();
    await ctx.db.insert(chatEndpoints).values({ id: endpointId, companyId, connectionId: connId, provider: "slack", publicId: endpointId, assignedAgentId: agent!.id, status: "active" });

    const add = async (title: string, values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId, title, status: "todo", createdByUserId: userId,
        createdAt: at(0), updatedAt: at(10), ...values,
      }).returning();
      return row!.id;
    };

    const boostedByComment = await add("boosted by comment", { updatedAt: at(5) });
    const boostedByLog = await add("boosted by canonical log", { updatedAt: at(6) });
    const notBoostedByReadAudit = await add("local read audit only", { updatedAt: at(7) });
    const tiedA = await add("tied A", { updatedAt: at(120) });
    const tiedB = await add("tied B", { updatedAt: at(120) });
    const tiedC = await add("tied C", { updatedAt: at(120) });
    const preEpoch = await add("pre-1970", { updatedAt: new Date("1969-12-31T23:59:00Z") });
    const waitingSlackIdle = await add("waiting slack idle", { status: "in_review", assigneeAgentId: agent!.id, updatedAt: at(500) });
    const waitingSlackPendingExec = await add("waiting slack pending exec", {
      status: "in_review", assigneeAgentId: agent!.id, updatedAt: at(490),
      executionState: { status: "pending" } as never,
    });
    const privateOtherId = randomUUID();
    await add("private to other", {
      id: privateOtherId, visibility: "private", privacyRootIssueId: privateOtherId,
      createdByUserId: otherUserId, responsibleUserId: otherUserId, updatedAt: at(600),
    });
    for (let i = 0; i < 12; i++) {
      await add(`bulk-${i}`, { updatedAt: at(20 + i * 5) });
    }

    await ctx.db.insert(chatConversations).values([
      { companyId, endpointId, issueId: waitingSlackIdle, externalConversationId: "C1", externalThreadId: "t-idle", externalLabel: "#idle", state: "waiting" },
      { companyId, endpointId, issueId: waitingSlackPendingExec, externalConversationId: "C1", externalThreadId: "t-exec", externalLabel: "#exec", state: "waiting" },
    ]);
    await ctx.db.insert(issueComments).values({
      companyId, issueId: boostedByComment, authorUserId: userId, body: "fresh reply", createdAt: at(550),
    });
    await ctx.db.insert(activityLog).values([
      { companyId, entityType: "issue", entityId: boostedByLog, actorType: "user", actorId: userId, action: "issue.updated", createdAt: at(540) },
      { companyId, entityType: "issue", entityId: notBoostedByReadAudit, actorType: "user", actorId: userId, action: "issue.read_marked", createdAt: at(590) },
      { companyId, entityType: "issue", entityId: "not-a-uuid", actorType: "user", actorId: userId, action: "issue.updated", createdAt: at(595) },
      { companyId, entityType: "issue", entityId: "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz", actorType: "user", actorId: userId, action: "issue.updated", createdAt: at(596) },
    ]);

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board", source: "cloud_tenant", userId, authorizingUserId: userId, isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);
    const baseFilters: IssueFilters = {
      readCondition, listProjection: "index", sortField: "updated", sortDir: "desc", includeRoutineExecutions: true,
    };

    // Full-scan oracle (limit: undefined bypasses selectUpdatedCandidatePage).
    const fullScan = await svc.list(companyId, baseFilters);
    const fullIds = fullScan.map((row) => row.id);
    expect(fullIds[0]).toBe(boostedByComment);
    expect(fullIds[1]).toBe(boostedByLog);
    expect(fullIds).toContain(waitingSlackPendingExec);
    expect(fullIds).toContain(preEpoch);
    expect(fullIds).not.toContain(waitingSlackIdle);
    expect(fullIds).not.toContain(privateOtherId);
    expect(fullIds.indexOf(notBoostedByReadAudit)).toBeGreaterThan(fullIds.indexOf(tiedA));

    // Top-K cutoff path with page pressure, ties across boundary, and non-zero offset.
    for (const [offset, limit] of [[0, 5], [2, 6], [0, 30]] as const) {
      const paged = await svc.list(companyId, { ...baseFilters, offset, limit });
      const expected = fullScan.slice(offset, offset + limit);
      expect(paged.map((row) => row.id), `offset=${offset} limit=${limit}`).toEqual(expected.map((row) => row.id));
      expect(JSON.parse(JSON.stringify(paged))).toEqual(JSON.parse(JSON.stringify(expected)));
    }
    expect([tiedA, tiedB, tiedC].every((id) => fullIds.includes(id))).toBe(true);

    // updatedSince filters on issues.updated_at >= since, while still ranking matched rows by lastActivityAt.
    const freshWithComment = await add("fresh updatedAt boosted by comment", { updatedAt: at(485) });
    await ctx.db.insert(issueComments).values({
      companyId, issueId: freshWithComment, authorUserId: userId, body: "newer reply", createdAt: at(580),
    });
    const since = at(480).toISOString();
    const fullSince = await svc.list(companyId, { ...baseFilters, updatedSince: since });
    const pagedSince = await svc.list(companyId, { ...baseFilters, updatedSince: since, limit: 20 });
    expect(pagedSince.map((row) => row.id)).toEqual(fullSince.map((row) => row.id));
    expect(JSON.parse(JSON.stringify(pagedSince))).toEqual(JSON.parse(JSON.stringify(fullSince)));
    expect(pagedSince.map((row) => row.id)).toEqual([freshWithComment, waitingSlackPendingExec]);
  });

  it("orders priority-sorted pages and narrow project-filtered updated-desc pages identically to the unbounded scan", async () => {
    const companyId = randomUUID();
    const userId = `prio-${randomUUID()}`;
    const otherUserId = `prio-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Priority candidates", issuePrefix: `P${companyId.slice(0, 6).toUpperCase()}` });
    const [projectA, projectB] = await ctx.db.insert(projects).values([
      { companyId, name: "Project A", status: "in_progress", visibility: "open" },
      { companyId, name: "Project B", status: "in_progress", visibility: "open" },
    ]).returning();

    const add = async (title: string, values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId, title, status: "todo", priority: "medium", projectId: projectA!.id,
        createdByUserId: userId, createdAt: at(0), updatedAt: at(10), ...values,
      }).returning();
      return row!.id;
    };

    const critOldBoosted = await add("critical old boosted", { priority: "critical", updatedAt: at(1) });
    const critFresh = await add("critical fresh", { priority: "critical", updatedAt: at(50) });
    const highBoostedByLog = await add("high old boosted by log", { priority: "high", updatedAt: at(2) });
    const highTied1 = await add("high tied 1", { priority: "high", updatedAt: at(40) });
    const highTied2 = await add("high tied 2", { priority: "high", updatedAt: at(40) });
    const medOldBoosted = await add("medium old boosted", { priority: "medium", updatedAt: at(3), projectId: projectB!.id });
    const medPreEpoch = await add("medium pre-1970", { priority: "medium", updatedAt: new Date("1969-12-31T23:59:00Z") });
    const lowFresh = await add("low fresh", { priority: "low", updatedAt: at(90) });
    const privateOtherId = randomUUID();
    await add("private critical", {
      id: privateOtherId, priority: "critical", visibility: "private", privacyRootIssueId: privateOtherId,
      createdByUserId: otherUserId, responsibleUserId: otherUserId, updatedAt: at(99),
    });
    for (let i = 0; i < 10; i++) {
      await add(`med-bulk-${i}`, { priority: "medium", updatedAt: at(10 + i * 2), projectId: i % 2 === 0 ? projectA!.id : projectB!.id });
    }
    await ctx.db.insert(issueComments).values([
      { companyId, issueId: critOldBoosted, authorUserId: userId, body: "urgent reply", createdAt: at(120) },
      { companyId, issueId: medOldBoosted, authorUserId: userId, body: "project B bump", createdAt: at(130) },
    ]);
    await ctx.db.insert(activityLog).values({
      companyId, entityType: "issue", entityId: highBoostedByLog, actorType: "user", actorId: userId,
      action: "issue.updated", createdAt: at(110),
    });

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board", source: "cloud_tenant", userId, authorizingUserId: userId, isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);

    // Default priority sort (`sortField: undefined`): compare paged two-phase path against unbounded oracle.
    const prioBase: IssueFilters = { readCondition, listProjection: "index", includeRoutineExecutions: true };
    const fullPrio = await svc.list(companyId, prioBase);
    expect(fullPrio.map((row) => row.id).slice(0, 3)).toEqual([critOldBoosted, critFresh, highBoostedByLog]);
    expect(fullPrio.map((row) => row.id)).not.toContain(privateOtherId);
    expect(fullPrio.map((row) => row.id)).toContain(medPreEpoch);
    expect(fullPrio.map((row) => row.id).at(-1)).toBe(lowFresh);
    expect([highTied1, highTied2].every((id) => fullPrio.some((row) => row.id === id))).toBe(true);

    for (const [offset, limit] of [[0, 2], [0, 5], [1, 4], [3, 8], [0, 50]] as const) {
      const paged = await svc.list(companyId, { ...prioBase, offset, limit });
      const expected = fullPrio.slice(offset, offset + limit);
      expect(paged.map((row) => row.id), `priority offset=${offset} limit=${limit}`).toEqual(expected.map((row) => row.id));
      expect(JSON.parse(JSON.stringify(paged))).toEqual(JSON.parse(JSON.stringify(expected)));
    }

    // Narrow project-filtered `updated desc` (exercises narrow inline probe path).
    const projBase: IssueFilters = {
      readCondition, projectId: projectB!.id, listProjection: "index", sortField: "updated", sortDir: "desc",
    };
    const fullProj = await svc.list(companyId, projBase);
    expect(fullProj[0]!.id).toBe(medOldBoosted);
    for (const [offset, limit] of [[0, 2], [1, 3], [0, 20]] as const) {
      const paged = await svc.list(companyId, { ...projBase, offset, limit });
      const expected = fullProj.slice(offset, offset + limit);
      expect(paged.map((row) => row.id), `project offset=${offset} limit=${limit}`).toEqual(expected.map((row) => row.id));
      expect(JSON.parse(JSON.stringify(paged))).toEqual(JSON.parse(JSON.stringify(expected)));
    }

    // Concurrent priority downgrade between buckets must neither duplicate IDs nor shorten the page.
    let downgraded = false;
    let bucketExecCalls = 0;
    const downgradingDb = new Proxy(ctx.db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async (...args: Parameters<typeof target.execute>) => {
            const res = await target.execute(...args);
            const rows = Array.isArray(res) ? res : Array.from(res as Iterable<unknown>);
            if (rows.some((row) => (row as { id?: string } | null)?.id === critFresh)) {
              bucketExecCalls += 1;
            }
            // After the critical bucket's atomic query finishes, move `critFresh` into `high`.
            if (!downgraded && bucketExecCalls === 1) {
              downgraded = true;
              await target.update(issues).set({ priority: "high" }).where(eq(issues.id, critFresh));
            }
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const concurrentPage = await selectPriorityCandidatePage(downgradingDb, {
      companyId,
      baseConditions: [eq(issues.companyId, companyId), readCondition],
      limit: 4,
      offset: 0,
    });
    expect(downgraded).toBe(true);
    expect(concurrentPage).toHaveLength(4);
    expect(new Set(concurrentPage.map((row) => row.id)).size).toBe(4);
    expect(concurrentPage.map((row) => row.id)).toContain(critFresh);
  });

  it("matches unbounded search results across title, description, comment/document, large tie-group cutoff, fuzzy fallback, and privacy boundaries", async () => {
    const companyId = randomUUID();
    const userId = `srch-${randomUUID()}`;
    const otherUserId = `srch-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Search candidates", issuePrefix: "SRCH" });

    const rowsToInsert: Array<typeof issues.$inferInsert> = [];
    const routineIds: string[] = [];
    // >200 identical-title done issues to exercise Tier 1 large boundary tie-group Top-K `t_cutoff`.
    for (let i = 0; i < 215; i++) {
      const id = randomUUID();
      routineIds.push(id);
      rowsToInsert.push({
        id,
        companyId,
        identifier: `SRCH-${i + 1}`,
        title: "Hourly Sentry triage and repair",
        status: "done",
        priority: "medium",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(10 + i),
      });
    }
    const descMatchId = randomUUID();
    const commentOnlyId = randomUUID();
    const docOnlyId = randomUUID();
    const fuzzyTargetId = randomUUID();
    const privateMatchId = randomUUID();
    rowsToInsert.push(
      {
        id: descMatchId,
        companyId,
        identifier: "SRCH-901",
        title: "Follow-up sentry checklist",
        description: "Covers hourly triage and repair verification steps",
        status: "todo",
        priority: "high",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(300),
      },
      {
        id: commentOnlyId,
        companyId,
        identifier: "SRCH-902",
        title: "Unrelated ops task",
        description: "Nothing special here",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(310),
      },
      {
        id: docOnlyId,
        companyId,
        identifier: "SRCH-903",
        title: "Runbook maintenance",
        description: "Quarterly check",
        status: "todo",
        priority: "high",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(305),
      },
      {
        id: fuzzyTargetId,
        companyId,
        identifier: "SRCH-904",
        title: "Quantumflux telemetry bridge",
        status: "in_progress",
        priority: "high",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(320),
      },
      {
        id: privateMatchId,
        companyId,
        identifier: "SRCH-905",
        title: "Hourly Sentry triage and repair",
        status: "done",
        priority: "critical",
        visibility: "private",
        privacyRootIssueId: privateMatchId,
        createdByUserId: otherUserId,
        responsibleUserId: otherUserId,
        createdAt: at(0),
        updatedAt: at(999),
      },
    );
    await ctx.db.insert(issues).values(rowsToInsert);

    // Boost an older routine execution in `boundaryRest` past all newer ones via a fresh comment.
    const boostedOldRoutineId = routineIds[0]!;
    const logBoostedOldRoutineId = routineIds[1]!;
    await ctx.db.insert(issueComments).values([
      { companyId, issueId: boostedOldRoutineId, authorUserId: userId, body: "late repair verification", createdAt: at(950) },
      { companyId, issueId: commentOnlyId, authorUserId: userId, body: "contains zebraflux and repair token", createdAt: at(350) },
    ]);
    await ctx.db.insert(activityLog).values({
      companyId, entityType: "issue", entityId: logBoostedOldRoutineId, actorType: "user", actorId: userId,
      action: "issue.updated", createdAt: at(940),
    });
    const [doc] = await ctx.db.insert(documents).values({
      companyId, title: "Incident guide", latestBody: "zebraflux repair escalation procedure", format: "markdown",
    }).returning();
    await ctx.db.insert(issueDocuments).values({ companyId, issueId: docOnlyId, documentId: doc!.id, key: "plan" });

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board", source: "cloud_tenant", userId, authorizingUserId: userId, isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);

    const assertSearchParity = async (label: string, filters: IssueFilters, limit: number, offset = 0) => {
      const unbounded = await svc.list(companyId, { ...filters, limit: undefined, offset: undefined });
      const bounded = await svc.list(companyId, { ...filters, limit, offset });
      const expected = unbounded.slice(offset, offset + limit);
      expect(bounded.map((row) => row.id), label).toEqual(expected.map((row) => row.id));
      expect(JSON.parse(JSON.stringify(bounded)), label).toEqual(JSON.parse(JSON.stringify(expected)));
      expect(bounded.map((row) => row.id), `${label} privacy`).not.toContain(privateMatchId);
      return bounded;
    };

    // Tier 1 large boundary tie-group (`> 200` done rows) with comment & log boosts.
    const topDone = await assertSearchParity(
      "tier1-large-tie-group",
      { readCondition, q: "Hourly Sentry triage and repair", status: "done", listProjection: "index" },
      3,
    );
    expect(topDone.map((row) => row.id).slice(0, 2)).toEqual([boostedOldRoutineId, logBoostedOldRoutineId]);

    // Tier 1 + Tier 2 mix with `status=todo` (description match).
    const tier2 = await assertSearchParity(
      "tier2-description",
      { readCondition, q: "Hourly Sentry triage and repair", status: "todo", listProjection: "index" },
      5,
    );
    expect(tier2.map((row) => row.id)).toEqual([descMatchId]);

    // Tier 3 rare-token comment + document match (`probeRareTokenCandidateSuperset`).
    const tier3Rare = await assertSearchParity(
      "tier3-rare-token-comment-doc",
      { readCondition, q: "zebraflux repair", listProjection: "index" },
      10,
    );
    expect(tier3Rare.map((row) => row.id)).toEqual([docOnlyId, commentOnlyId]);

    // Tier 3 fuzzy fallback when literal matches are empty.
    const fuzzy = await assertSearchParity(
      "tier3-fuzzy-fallback",
      { readCondition, q: "Quantumflx telemetry", listProjection: "index" },
      10,
    );
    expect(fuzzy.map((row) => row.id)).toEqual([fuzzyTargetId]);

    // Identifier exact/prefix + sortField=updated (desc & asc) + empty quoted query.
    await assertSearchParity("ident-prefix", { readCondition, q: "SRCH-90", listProjection: "index" }, 5);
    await assertSearchParity("updated-desc-offset", { readCondition, q: "Hourly Sentry triage and repair", sortField: "updated", sortDir: "desc" }, 5, 2);
    await assertSearchParity("updated-asc", { readCondition, q: "Hourly Sentry triage and repair", sortField: "updated", sortDir: "asc" }, 5);
    const emptyQuoted = await assertSearchParity("empty-quoted", { readCondition, q: '""', listProjection: "index" }, 10);
    expect(emptyQuoted).toEqual([]);
  });

  it("orders search results by created and id identically to single-phase across cutoff pruning, microsecond ties, comments, documents, fuzzy fallback, and offsets", async () => {
    const companyId = randomUUID();
    const userId = `srch-ord-${randomUUID()}`;
    const otherUserId = `srch-ord-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Search order candidates", issuePrefix: "CRTD" });

    const makeRow = (
      identifier: string,
      title: string,
      minute: number,
      extra: Partial<typeof issues.$inferInsert> = {},
    ): typeof issues.$inferInsert => ({
      id: randomUUID(), companyId, identifier, title, status: "done", priority: "medium",
      createdByUserId: userId, createdAt: at(minute), updatedAt: at(minute), ...extra,
    });
    const tieCreatedA = randomUUID(), tieCreatedB = randomUUID();
    const newerCommentOnlyId = randomUUID(), newerSplitMatchId = randomUUID(), newerDescOnlyId = randomUUID();
    const zebraCommentId = randomUUID(), zebraDocId = randomUUID();
    const shortApiMatchId = randomUUID(), shortApiFalsePositiveId = randomUUID();
    const fuzzyTargetId = randomUUID(), literalBlocksFuzzyId = randomUUID();
    const privateMatchId = randomUUID(), deletedCommentIssueId = randomUUID();

    await ctx.db.insert(issues).values([
      ...Array.from({ length: 24 }, (_, i) =>
        makeRow(`CRTD-${i + 1}`, "Hourly Sentry triage and repair", 10 + i, { priority: i % 2 === 0 ? "high" : "medium" }),
      ),
      makeRow("CRTD-801", "Hourly Sentry triage and repair", 50, { id: tieCreatedA, priority: "low" }),
      makeRow("CRTD-802", "Hourly Sentry triage and repair", 50, { id: tieCreatedB, priority: "critical" }),
      makeRow("CRTD-803", "Post-rollout follow-up", 80, { id: newerDescOnlyId, priority: "low", description: "Covers hourly sentry triage and repair checks" }),
      makeRow("CRTD-804", "Hourly ops review", 90, { id: newerSplitMatchId, description: "Sentry alert digest attached" }),
      makeRow("CRTD-805", "Unrelated fresh task", 100, { id: newerCommentOnlyId, priority: "low", description: "Standard handoff" }),
      makeRow("CRTD-806", "Fresh task with deleted comment", 110, { id: deletedCommentIssueId, priority: "high" }),
      makeRow("CRTD-901", "Ops audit", 40, { id: zebraCommentId, status: "todo" }),
      makeRow("CRTD-902", "Quarterly runbook", 45, { id: zebraDocId, status: "todo", priority: "high" }),
      makeRow("CRTD-903", "API gateway retry policy", 60, { id: shortApiMatchId, status: "todo" }),
      makeRow("CRTD-904", "Capistrano deploy script", 65, { id: shortApiFalsePositiveId, status: "todo" }),
      makeRow("CRTD-905", "Quantumflux telemetry bridge", 70, { id: fuzzyTargetId, status: "in_progress", priority: "high" }),
      makeRow("CRTD-906", "Nebulawave router", 72, { id: literalBlocksFuzzyId, status: "in_progress" }),
      makeRow("CRTD-907", "Hourly Sentry triage and repair", 120, {
        id: privateMatchId, priority: "critical", visibility: "private", privacyRootIssueId: privateMatchId,
        createdByUserId: otherUserId, responsibleUserId: otherUserId,
      }),
    ]);

    // Two issues within the same millisecond differing only by microseconds:
    // the comment match sits 800us newer than the title match to guard against JS Date truncation.
    const microOlderTitleId = randomUUID(), microNewerCommentId = randomUUID();
    await ctx.db.$client`
      INSERT INTO issues (id, company_id, identifier, title, status, priority, created_by_user_id, created_at, updated_at)
      VALUES
        (${microOlderTitleId}::uuid, ${companyId}::uuid, 'CRTD-807', 'Hourly Sentry triage and repair', 'done', 'medium', ${userId}, '2026-10-01 01:15:00.123100+00'::timestamptz, '2026-10-01 01:15:00.123100+00'::timestamptz),
        (${microNewerCommentId}::uuid, ${companyId}::uuid, 'CRTD-808', 'Microsecond comment candidate', 'done', 'medium', ${userId}, '2026-10-01 01:15:00.123900+00'::timestamptz, '2026-10-01 01:15:00.123900+00'::timestamptz)
    `;

    await ctx.db.insert(issueComments).values([
      { companyId, issueId: newerCommentOnlyId, authorUserId: userId, body: "Hourly Sentry triage and repair completed prefixonly", createdAt: at(101) },
      { companyId, issueId: newerSplitMatchId, authorUserId: userId, body: "Finished triage and repair steps prefixonly", createdAt: at(91) },
      { companyId, issueId: newerDescOnlyId, authorUserId: userId, body: "Follow-up note prefixonly", createdAt: at(81) },
      { companyId, issueId: microNewerCommentId, authorUserId: userId, body: "Hourly Sentry triage and repair microsecond check", createdAt: at(76) },
      { companyId, issueId: deletedCommentIssueId, authorUserId: userId, body: "Hourly Sentry triage and repair deleted", deletedAt: at(111), createdAt: at(110) },
      { companyId, issueId: zebraCommentId, authorUserId: userId, body: "Investigated zebraflux and applied repair", createdAt: at(41) },
      { companyId, issueId: literalBlocksFuzzyId, authorUserId: userId, body: "nebulawave telemetry exact match", createdAt: at(73) },
    ]);
    const [doc] = await ctx.db.insert(documents).values({
      companyId, title: "Zebraflux guide", latestBody: "Repair escalation for zebraflux", format: "markdown",
    }).returning();
    await ctx.db.insert(issueDocuments).values({ companyId, issueId: zebraDocId, documentId: doc!.id, key: "plan" });

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board", source: "cloud_tenant", userId, authorizingUserId: userId, isInstanceAdmin: false,
    } as never);
    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const assertParity = async (label: string, filters: IssueFilters, limit: number, offset = 0) => {
        const unbounded = await svc.list(companyId, { ...filters, limit: undefined, offset: undefined });
        const bounded = await svc.list(companyId, { ...filters, limit, offset });
        const expected = unbounded.slice(offset, offset + limit);
        expect(bounded.map((row) => row.id), label).toEqual(expected.map((row) => row.id));
        expect(JSON.parse(JSON.stringify(bounded)), label).toEqual(JSON.parse(JSON.stringify(expected)));
        expect(bounded.map((row) => row.id), `${label} privacy`).not.toContain(privateMatchId);
        expect(bounded.map((row) => row.id), `${label} deleted-comment`).not.toContain(deletedCommentIssueId);
        return bounded;
      };

      // Bounded created-desc shape: newer comment/split/desc/microsecond matches must outrank older title matches.
      const baseHourly: IssueFilters = { readCondition, q: "Hourly Sentry triage and repair", status: "done", listProjection: "index" };
      const top2 = await assertParity("created-desc-limit2", { ...baseHourly, sortField: "created", sortDir: "desc" }, 2);
      expect(top2.map((row) => row.id)).toEqual([newerCommentOnlyId, newerSplitMatchId]);
      const pageWithMicro = await assertParity("created-desc-microsecond-and-offset", { ...baseHourly, sortField: "created", sortDir: "desc" }, 5, 2);
      expect(pageWithMicro.map((row) => row.id).slice(0, 3)).toEqual([newerDescOnlyId, microNewerCommentId, microOlderTitleId]);

      // Default `sortDir` semantics (`created` -> DESC, `id` -> ASC) and both explicit directions + offsets + `afterId`.
      await assertParity("created-default-desc", { ...baseHourly, sortField: "created" }, 8, 1);
      await assertParity("created-asc", { ...baseHourly, sortField: "created", sortDir: "asc" }, 8, 2);
      await assertParity("id-default-asc", { ...baseHourly, sortField: "id" }, 8, 2);
      await assertParity("id-desc", { ...baseHourly, sortField: "id", sortDir: "desc" }, 8, 2);
      const idPage1 = await assertParity("id-asc-cursor-p1", { ...baseHourly, sortField: "id", sortDir: "asc" }, 4);
      await assertParity("id-asc-cursor-p2", { ...baseHourly, sortField: "id", sortDir: "asc", afterId: idPage1.at(-1)!.id }, 4);

      // Single common term, short word-boundary term, rare comment+doc, identifier, fuzzy fallback, and offset past literal match.
      await assertParity("single-common-created-desc", { readCondition, q: "repair", sortField: "created", sortDir: "desc", listProjection: "index" }, 10, 2);
      await assertParity("single-common-id-desc", { readCondition, q: "repair", sortField: "id", sortDir: "desc", listProjection: "index" }, 10, 2);
      const apiRows = await assertParity("short-word-boundary-created", { readCondition, q: "api", sortField: "created", sortDir: "desc", listProjection: "index" }, 5);
      expect(apiRows.map((row) => row.id)).toEqual([shortApiMatchId]);
      expect(apiRows.map((row) => row.id)).not.toContain(shortApiFalsePositiveId);
      const rareRows = await assertParity("rare-comment-doc-created", { readCondition, q: "zebraflux repair", sortField: "created", sortDir: "desc", listProjection: "index" }, 5);
      expect(rareRows.map((row) => row.id)).toEqual([zebraDocId, zebraCommentId]);
      await assertParity("ident-prefix-created", { readCondition, q: "CRTD-90", sortField: "created", sortDir: "desc", listProjection: "index" }, 5);
      await assertParity("ident-compact-id", { readCondition, q: "crtd901", sortField: "id", sortDir: "asc", listProjection: "index" }, 5);
      const fuzzyRows = await assertParity("fuzzy-created-desc", { readCondition, q: "Quantumflx telemetry", sortField: "created", sortDir: "desc", listProjection: "index" }, 5);
      expect(fuzzyRows.map((row) => row.id)).toEqual([fuzzyTargetId]);
      expect(await assertParity("offset-past-literal-no-fuzzy", { readCondition, q: "nebulawave telemetry", sortField: "created", sortDir: "desc", listProjection: "index" }, 5, 1)).toEqual([]);
      expect(await assertParity("empty-quoted-created", { readCondition, q: '""', sortField: "created", sortDir: "desc", listProjection: "index" }, 5)).toEqual([]);

      const capturePlanQueries = async <T>(fn: (execDb: ReturnType<typeof createDb>) => Promise<T>) => {
        const cap = await captureClientQueries(planDb, () =>
          captureTransactionQueries(planDb, (txDb) => fn(txDb)),
        );
        return { result: cap.result.result, queries: [...cap.queries, ...cap.result.queries] };
      };

      // Prove two-phase `selectSearchOrderCandidatePage` runs (no single-phase `task_search.score` fallback, no Phase-1 `LATERAL` probes).
      const captured = await capturePlanQueries((execDb) =>
        issueService(execDb).list(companyId, { ...baseHourly, sortField: "created", sortDir: "desc", limit: 2 }),
      );
      expect(captured.result.map((row) => row.id)).toEqual([newerCommentOnlyId, newerSplitMatchId]);
      const phase1Query = captured.queries.find((q) => q.query.includes("remaining_probe AS MATERIALIZED"));
      expect(phase1Query).toBeDefined();
      expect(captured.queries.some((q) => q.query.includes("task_search.score"))).toBe(false);
      expect(phase1Query!.query.includes("LEFT JOIN LATERAL")).toBe(false);

      // Lowered-cap parity tests covering `resolveWithinCutoff` overflow and Stage 3b (`prefix_ids`) hit, fall-through, and exhaustion.
      const doneConditions = [eq(issues.companyId, companyId), eq(issues.status, "done"), readCondition];
      const prioritySql = sql`0`;
      const overflowOracle = await svc.list(companyId, { ...baseHourly, sortField: "created", sortDir: "desc" });
      const overflowRun = await capturePlanQueries((execDb) =>
        selectSearchCandidatePage(execDb, {
          companyId, taskSearch: parseTaskSearch("Hourly Sentry triage and repair"), baseConditions: doneConditions, priorityOrder: prioritySql,
          sortField: "created", sortDir: "desc", limit: 4, offset: 1, caps: { cutoffRemainingCap: 1, rareTokenProbeCap: 1 },
        }),
      );
      expect(overflowRun.result.ids).toEqual(overflowOracle.slice(1, 5).map((row) => row.id));
      expect(overflowRun.queries.some((q) => q.query.includes("remaining_probe AS MATERIALIZED"))).toBe(true);
      expect(overflowRun.queries.some((q) => q.query.includes("literal_candidates AS MATERIALIZED"))).toBe(true);

      const prefixDescOracle = await svc.list(companyId, { readCondition, q: "prefixonly", status: "done", sortField: "created", sortDir: "desc", listProjection: "index" });
      const prefixHit = await capturePlanQueries((execDb) =>
        selectSearchCandidatePage(execDb, {
          companyId, taskSearch: parseTaskSearch("prefixonly"), baseConditions: doneConditions, priorityOrder: prioritySql,
          sortField: "created", sortDir: "desc", limit: 2, offset: 1, caps: { rareTokenProbeCap: 1, prefixBatchMax: 20, prefixBatchMin: 6 },
        }),
      );
      expect(prefixHit.result.ids).toEqual(prefixDescOracle.slice(1, 3).map((row) => row.id));
      expect(prefixHit.queries.some((q) => q.query.includes("prefix_ids AS MATERIALIZED"))).toBe(true);
      expect(prefixHit.queries.some((q) => q.query.includes("literal_candidates AS MATERIALIZED"))).toBe(false);

      const prefixAscOracle = await svc.list(companyId, { readCondition, q: "prefixonly", status: "done", sortField: "created", sortDir: "asc", listProjection: "index" });
      const prefixFallthrough = await capturePlanQueries((execDb) =>
        selectSearchCandidatePage(execDb, {
          companyId, taskSearch: parseTaskSearch("prefixonly"), baseConditions: doneConditions, priorityOrder: prioritySql,
          sortField: "created", sortDir: "asc", limit: 2, offset: 0, caps: { rareTokenProbeCap: 1, prefixBatchMax: 20, prefixBatchMin: 4 },
        }),
      );
      expect(prefixFallthrough.result.ids).toEqual(prefixAscOracle.slice(0, 2).map((row) => row.id));
      expect(prefixFallthrough.queries.some((q) => q.query.includes("prefix_ids AS MATERIALIZED"))).toBe(true);
      expect(prefixFallthrough.queries.some((q) => q.query.includes("literal_candidates AS MATERIALIZED"))).toBe(true);

      const prefixExhausted = await capturePlanQueries((execDb) =>
        selectSearchCandidatePage(execDb, {
          companyId, taskSearch: parseTaskSearch("prefixonly"), baseConditions: [eq(issues.companyId, companyId), eq(issues.status, "in_progress"), readCondition], priorityOrder: prioritySql,
          sortField: "created", sortDir: "desc", limit: 2, offset: 0, caps: { rareTokenProbeCap: 1, prefixBatchMax: 20, prefixBatchMin: 6 },
        }),
      );
      expect(prefixExhausted.result.ids).toEqual([]);
      expect(prefixExhausted.queries.some((q) => q.query.includes("prefix_ids AS MATERIALIZED"))).toBe(true);
      expect(prefixExhausted.queries.some((q) => q.query.includes("literal_candidates AS MATERIALIZED"))).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("installs all seven concurrent indexes and chooses the inbox, activity, and project task-count partial indexes under generic prepared plans", async () => {
    const expectedIndexes = [
      "activity_log_company_issue_created_idx",
      "activity_log_company_issue_handoff_idx",
      "activity_log_company_user_participation_idx",
      "heartbeat_runs_company_live_ctx_issue_idx",
      "heartbeat_runs_company_native_issue_created_idx",
      "issues_company_human_creator_idx",
      "issues_company_project_non_conv_idx",
    ];
    const indexRows = await ctx.db.$client<{ name: string; indisvalid: boolean; indisready: boolean }[]>`
      SELECT c.relname AS name, i.indisvalid, i.indisready
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY(${expectedIndexes}::text[])
      ORDER BY c.relname
    `;
    expect(indexRows).toEqual(expectedIndexes.map((name) => ({ name, indisvalid: true, indisready: true })));

    const companyId = randomUUID();
    const userId = `plan-user-${randomUUID()}`;
    const baseMs = Date.UTC(2026, 9, 1, 12, 0, 0);
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Generic plan indexes",
      issuePrefix: `G${companyId.slice(0, 6).toUpperCase()}`,
    });
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId, name: "Plan worker", adapterType: "process", status: "active" })
      .returning();
    const seededProjects = await ctx.db
      .insert(projects)
      .values([
        { companyId, name: "Plan project A", status: "in_progress", visibility: "open" },
        { companyId, name: "Plan project B", status: "in_progress", visibility: "open" },
        { companyId, name: "Plan project C", status: "in_progress", visibility: "open" },
      ])
      .returning();
    const [projectA, projectB, projectC] = seededProjects;

    // Seed realistic table skew so generic prepared plans prefer the partial indexes:
    // - Most issues are agent-created with project_id IS NULL.
    // - A small subset are human-created across many distinct user IDs (high NDV for generic estimates).
    // - A small subset belong to projects (non-conversation) alongside active conversation rows.
    await ctx.db.$client`
      INSERT INTO issues (company_id, title, status, priority, created_by_agent_id, project_id, created_at, updated_at)
      SELECT
        ${companyId},
        'Agent bulk ' || g,
        'in_progress',
        'medium',
        ${agent!.id},
        NULL,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval)
      FROM generate_series(1, 1800) g
    `;
    await ctx.db.$client`
      INSERT INTO issues (company_id, title, status, priority, created_by_agent_id, project_id, created_at, updated_at)
      SELECT
        ${companyId},
        'Project task ' || g,
        'todo',
        'medium',
        ${agent!.id},
        CASE (g % 3)
          WHEN 0 THEN ${projectA!.id}::uuid
          WHEN 1 THEN ${projectB!.id}::uuid
          ELSE ${projectC!.id}::uuid
        END,
        ${new Date(baseMs).toISOString()}::timestamptz - (((g + 2000) || ' minutes')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - (((g + 2000) || ' minutes')::interval)
      FROM generate_series(1, 150) g
    `;
    await ctx.db.$client`
      INSERT INTO issues (
        company_id, title, status, priority, project_id,
        conversation_agent_id, conversation_user_id, conversation_state, assignee_agent_id,
        created_by_agent_id, created_at, updated_at
      )
      SELECT
        ${companyId},
        'Conversation ' || g,
        'in_progress',
        'medium',
        ${projectA!.id}::uuid,
        ${agent!.id},
        'conv-user-' || g,
        'active',
        ${agent!.id},
        ${agent!.id},
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval)
      FROM generate_series(1, 20) g
    `;
    await ctx.db.$client`
      INSERT INTO issues (company_id, title, status, priority, created_by_user_id, created_at, updated_at)
      SELECT
        ${companyId},
        'Human created ' || g,
        'todo',
        'medium',
        CASE WHEN g <= 25 THEN ${userId} ELSE 'other-creator-' || (g % 60) END,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval)
      FROM generate_series(1, 180) g
    `;

    const sampleIssues = await ctx.db.$client<{ id: string }[]>`
      SELECT id FROM issues WHERE company_id = ${companyId} ORDER BY updated_at ASC LIMIT 40
    `;
    const sampleIssueIds = sampleIssues.map((row) => row.id);

    // Seed activity_log with heavy non-issue + local-inbox noise and a smaller set of canonical issue logs
    // across many user IDs so generic plans choose both partial activity_log indexes.
    await ctx.db.$client`
      INSERT INTO activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, created_at)
      SELECT
        ${companyId},
        'system',
        'heartbeat',
        'heartbeat_run.started',
        'heartbeat_run',
        gen_random_uuid()::text,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      FROM generate_series(1, 2000) g
    `;
    await ctx.db.$client`
      INSERT INTO activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      SELECT
        ${companyId},
        'user',
        CASE WHEN g <= 200 THEN ${userId} ELSE 'noise-user-' || (g % 50) END,
        CASE (g % 6)
          WHEN 0 THEN 'issue.read_marked'
          WHEN 1 THEN 'issue.inbox_archived'
          WHEN 2 THEN 'issue.comment_added'
          WHEN 3 THEN 'issue.created'
          WHEN 4 THEN 'issue.execution_recovery_settled'
          ELSE 'issue.recovery_action_resolved'
        END,
        'issue',
        (${sampleIssueIds}::text[])[1 + (g % ${sampleIssueIds.length})],
        CASE WHEN (g % 6) = 5
          THEN jsonb_build_object('source', 'source_revalidation', 'trigger', 'read_projection')
          ELSE '{}'::jsonb
        END,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      FROM generate_series(1, 3000) g
    `;
    await ctx.db.$client`
      INSERT INTO activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      SELECT
        ${companyId},
        'user',
        CASE WHEN g <= 10 THEN ${userId} ELSE 'actor-user-' || (g % 50) END,
        'issue.updated',
        'issue',
        (${sampleIssueIds}::text[])[1 + (g % ${sampleIssueIds.length})],
        jsonb_build_object('status', 'in_review', '_previous', jsonb_build_object('status', 'todo')),
        CASE
          WHEN g <= 5 THEN ${new Date(baseMs).toISOString()}::timestamptz + ((g || ' minutes')::interval)
          ELSE ${new Date(baseMs).toISOString()}::timestamptz - (((g + 500) || ' minutes')::interval)
        END
      FROM generate_series(1, 350) g
    `;
    // Seed comment skew (mostly agent/inbound chat comments, few direct human comments and user mentions)
    // plus archived issues so generic plans select all three issue_comments partial indexes too.
    await ctx.db.$client`
      INSERT INTO issue_comments (company_id, issue_id, author_agent_id, author_type, body, created_at)
      SELECT
        ${companyId},
        (${sampleIssueIds}::uuid[])[1 + (g % ${sampleIssueIds.length})],
        ${agent!.id},
        'agent',
        'Agent status update ' || g,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      FROM generate_series(1, 2000) g
    `;
    await ctx.db.$client`
      INSERT INTO issue_comments (company_id, issue_id, author_user_id, author_type, body, metadata, created_at)
      SELECT
        ${companyId},
        (${sampleIssueIds}::uuid[])[1 + (g % ${sampleIssueIds.length})],
        CASE WHEN g <= 300 THEN ${userId} ELSE 'chat-user-' || (g % 40) END,
        'user',
        'Inbound channel reply ' || g,
        jsonb_build_object('sourceChannel', 'slack'),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      FROM generate_series(1, 1500) g
    `;
    await ctx.db.$client`
      INSERT INTO issue_comments (company_id, issue_id, author_user_id, author_type, body, created_at)
      SELECT
        ${companyId},
        (${sampleIssueIds}::uuid[])[1 + (g % ${sampleIssueIds.length})],
        CASE WHEN g <= 5 THEN ${userId} ELSE 'human-user-' || (g % 30) END,
        'user',
        CASE WHEN g = 1 THEN 'Looping in [me](user://' || ${userId} || ')' ELSE 'Direct note ' || g END,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      FROM generate_series(1, 60) g
    `;
    await ctx.db.$client`
      INSERT INTO issue_inbox_archives (company_id, issue_id, user_id, archived_at)
      SELECT ${companyId}, id, ${userId}, ${new Date(baseMs).toISOString()}::timestamptz
      FROM issues
      WHERE company_id = ${companyId} AND created_by_user_id = ${userId}
      LIMIT 15
    `;
    await ctx.db.$client.unsafe("VACUUM ANALYZE issues, activity_log, issue_comments, issue_inbox_archives, projects");

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const readCondition = sql<boolean>`true`;
      const issuesSvc = issueService(planDb);

      // Verify the partial-index action exclusion list stays strictly disjoint from the allowlist.
      const allowlist = new Set<string>(ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS);
      for (const excluded of ISSUE_NON_PARTICIPATION_ACTIVITY_ACTIONS) {
        expect(allowlist.has(excluded), `${excluded} must not appear in both allowlist and non-participation list`).toBe(false);
      }

      // 1. selectParticipationCandidates: human origin creator, user participation, status reactivation,
      // direct human comment, human comment reactivation, user mention reactivation, and bulk_logs partial indexes.
      const participation = await captureClientQueries(planDb, () =>
        issuesSvc.list(companyId, {
          readCondition,
          touchedByUserId: userId,
          inboxArchivedByUserId: userId,
          touchedCandidates: "participation",
          status: INBOX_MINE_ISSUE_STATUS_FILTER,
          listProjection: "index",
          sortField: "updated",
          sortDir: "desc",
          limit: 20,
          includeRoutineExecutions: true,
        }),
      );
      expect(participation.result.length).toBeGreaterThan(0);
      const participationQuery = participation.queries.find((q) => q.query.includes("participant_ids AS MATERIALIZED"));
      expect(participationQuery).toBeDefined();
      // Literal positive integer LIMITs must be inlined so PostgreSQL generic plans see exact row bounds.
      expect(participationQuery!.query).toContain("LIMIT 20");
      expect(participationQuery!.query).toContain("LIMIT 2501");
      expect(participationQuery!.query).not.toMatch(/LIMIT \$\d+/i);
      // Early archive reactivation probes must bound by `> ea.archived_at` instead of scanning pre-archive history.
      expect(participationQuery!.query).not.toContain("early_status_logs AS MATERIALIZED");
      const participationNodes = await explainGenericPlan(planDb, participationQuery!);
      for (const expectedIndex of [
        "issues_company_human_origin_creator_idx",
        "activity_log_company_user_mine_participation_idx",
        "activity_log_company_issue_status_reactivation_idx",
        "issue_comments_company_direct_human_author_idx",
        "issue_comments_company_issue_human_author_idx",
        "issue_comments_company_issue_user_mention_idx",
        "activity_log_company_issue_created_idx",
      ]) {
        expect(
          participationNodes.some((n) => n.index === expectedIndex),
          `expected ${expectedIndex} in participationNodes: ${JSON.stringify(participationNodes)}`,
        ).toBe(true);
      }

      // 2. selectUpdatedCandidatePage Query 2 (`recent_log_issues`): canonical issue activity partial index.
      const updatedPage = await captureClientQueries(planDb, () =>
        issuesSvc.list(companyId, {
          readCondition,
          listProjection: "index",
          sortField: "updated",
          sortDir: "desc",
          limit: 20,
          includeRoutineExecutions: true,
        }),
      );
      expect(updatedPage.result).toHaveLength(20);
      const updatedDeltaQuery = updatedPage.queries.find((q) => q.query.includes("recent_log_issues AS MATERIALIZED"));
      expect(updatedDeltaQuery).toBeDefined();
      const updatedDeltaNodes = await explainGenericPlan(planDb, updatedDeltaQuery!);
      expect(
        updatedDeltaNodes.some((n) => n.index === "activity_log_company_issue_created_idx"),
        `updatedDeltaNodes: ${JSON.stringify(updatedDeltaNodes)}`,
      ).toBe(true);
      expect(updatedDeltaNodes.some((n) => n.type === "Seq Scan" && n.relation === "activity_log")).toBe(false);

      // 3. projectService.list task counts: non-conversation project partial index.
      const listedProjects = await captureClientQueries(planDb, () => projectService(planDb).list(companyId));
      const countById = new Map(listedProjects.result.map((project) => [project.id, project.taskCount]));
      expect(countById.get(projectA!.id)).toBe(50);
      expect(countById.get(projectB!.id)).toBe(50);
      expect(countById.get(projectC!.id)).toBe(50);
      const taskCountQuery = listedProjects.queries.find(
        (q) => q.query.includes('from "issues"') && q.query.includes('group by "issues"."project_id"'),
      );
      expect(taskCountQuery).toBeDefined();
      const taskCountNodes = await explainGenericPlan(planDb, taskCountQuery!);
      expect(
        taskCountNodes.some((n) => n.index === "issues_company_project_non_conv_idx"),
        `taskCountNodes: ${JSON.stringify(taskCountNodes)}`,
      ).toBe(true);
      expect(taskCountNodes.some((n) => n.type === "Seq Scan" && n.relation === "issues")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("matches the touched scan across the 300-3000 bounded-cutoff branch and prunes company scans when the gate is false", async () => {
    const companyId = randomUUID();
    const userId = `bounded-${randomUUID()}`;
    const otherUserId = `bounded-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Bounded Cutoff Mine",
      issuePrefix: `B${companyId.slice(0, 6).toUpperCase()}`,
    });

    // Seed 430 participating issues so `seed_top` takes 100 (`limit = 100`, `t_cutoff` set)
    // and `remaining_eligible` has 330 rows — squarely inside the (300, 3000] bounded-cutoff window.
    const issueRows = Array.from({ length: 430 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      title: `bounded-${index}`,
      status: index % 5 === 0 ? "done" : "in_progress",
      createdByUserId: userId,
      createdAt: at(0),
      updatedAt: at(100 + index),
    }));
    await ctx.db.insert(issues).values(issueRows);

    // Some old issues in `remaining_eligible` receive comments or canonical activity logs
    // AFTER `t_cutoff` (around at(430)), so they must jump into the top 100 with exact
    // canonical timestamps and unread/touched values.
    const boostedByComment = [issueRows[0]!, issueRows[5]!, issueRows[12]!];
    const boostedByLog = [issueRows[2]!, issueRows[9]!, issueRows[18]!];
    const boostedByBoth = issueRows[3]!;
    const belowCutoffOnly = issueRows[25]!;
    const archivedReactivated = issueRows[30]!;
    const archivedQuiet = issueRows[420]!;

    await ctx.db.insert(issueInboxArchives).values([
      { companyId, issueId: archivedReactivated.id, userId, archivedAt: at(500) },
      { companyId, issueId: archivedQuiet.id, userId, archivedAt: at(900) },
    ]);
    await ctx.db.insert(issueComments).values([
      ...boostedByComment.map((issue, idx) => ({
        companyId,
        issueId: issue.id,
        authorUserId: otherUserId,
        body: `recent comment ${idx}`,
        createdAt: at(700 + idx * 5),
      })),
      {
        companyId,
        issueId: boostedByBoth.id,
        authorUserId: otherUserId,
        body: "recent comment on both",
        createdAt: at(750),
      },
      {
        companyId,
        issueId: belowCutoffOnly.id,
        authorUserId: otherUserId,
        body: "old comment before cutoff",
        createdAt: at(150),
      },
      {
        companyId,
        issueId: archivedReactivated.id,
        authorUserId: otherUserId,
        body: "reactivates archived remaining issue",
        createdAt: at(760),
      },
    ]);
    await ctx.db.insert(activityLog).values([
      ...boostedByLog.map((issue, idx) => ({
        companyId,
        entityType: "issue",
        entityId: issue.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.updated",
        createdAt: at(720 + idx * 5),
      })),
      {
        companyId,
        entityType: "issue",
        entityId: boostedByBoth.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.updated",
        createdAt: at(755),
      },
      {
        companyId,
        entityType: "issue",
        entityId: belowCutoffOnly.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.read_marked",
        createdAt: at(800),
      },
    ]);
    await ctx.db.insert(issueReadStates).values([
      { companyId, issueId: boostedByComment[0]!.id, userId, lastReadAt: at(650) },
      { companyId, issueId: boostedByBoth.id, userId, lastReadAt: at(752) },
    ]);

    const filters = await mineFilters(userId, { limit: 100 });
    const topIds = await compare(companyId, filters);
    expect(topIds).toHaveLength(100);
    for (const issue of [...boostedByComment, ...boostedByLog, boostedByBoth, archivedReactivated]) {
      expect(topIds).toContain(issue.id);
    }
    expect(topIds).not.toContain(archivedQuiet.id);
    expect(topIds).not.toContain(belowCutoffOnly.id);

    // Offset page also matches the untouched scan identically.
    await compare(companyId, await mineFilters(userId, { offset: 20, limit: 50 }));

    // Verify with EXPLAIN (ANALYZE) that:
    // 1. In the (300, 3000] branch, `recent_company_comments` & `recent_company_logs` execute.
    // 2. When `remaining_eligible <= 300` (false gate), PostgreSQL prunes both company-wide scans.
    const findSubplan = (node: Record<string, unknown>, name: string): Record<string, unknown> | null => {
      if (node["Subplan Name"] === name) return node;
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans) {
          const found = findSubplan(child as Record<string, unknown>, name);
          if (found) return found;
        }
      }
      return null;
    };
    const maxRelationScanLoops = (node: Record<string, unknown>): number => {
      let max = typeof node["Relation Name"] === "string" ? Number(node["Actual Loops"] ?? 0) : 0;
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans) {
          max = Math.max(max, maxRelationScanLoops(child as Record<string, unknown>));
        }
      }
      return max;
    };

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const issuesSvc = issueService(planDb);
      const activeRun = await captureClientQueries(planDb, () =>
        issuesSvc.list(companyId, { ...filters, touchedCandidates: "participation" }),
      );
      const activeQuery = activeRun.queries.find((q) => q.query.includes("recent_company_comments AS MATERIALIZED"));
      expect(activeQuery).toBeDefined();
      const activeTree = await explainGenericPlanTree(planDb, activeQuery!);
      const activeCommentsCte = findSubplan(activeTree, "CTE recent_company_comments");
      const activeLogsCte = findSubplan(activeTree, "CTE recent_company_logs");
      expect(activeCommentsCte).not.toBeNull();
      expect(activeLogsCte).not.toBeNull();
      expect(Number(activeCommentsCte!["Actual Rows"] ?? 0)).toBeGreaterThan(0);
      expect(Number(activeLogsCte!["Actual Rows"] ?? 0)).toBeGreaterThan(0);

      // False-gate case: limit = 200 leaves only ~230 remaining_eligible (<= 300),
      // so One-Time Filter must prune the underlying table/index scans (`Actual Loops === 0`).
      const prunedRun = await captureClientQueries(planDb, () =>
        issuesSvc.list(companyId, { ...filters, limit: 200, touchedCandidates: "participation" }),
      );
      const prunedQuery = prunedRun.queries.find((q) => q.query.includes("recent_company_comments AS MATERIALIZED"));
      expect(prunedQuery).toBeDefined();
      const prunedTree = await explainGenericPlanTree(planDb, prunedQuery!);
      const prunedCommentsCte = findSubplan(prunedTree, "CTE recent_company_comments");
      const prunedLogsCte = findSubplan(prunedTree, "CTE recent_company_logs");
      expect(prunedCommentsCte).not.toBeNull();
      expect(prunedLogsCte).not.toBeNull();
      expect(maxRelationScanLoops(prunedCommentsCte!)).toBe(0);
      expect(maxRelationScanLoops(prunedLogsCte!)).toBe(0);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("lists an agent-created task with an open question for the person responsible for it", async () => {
    const companyId = randomUUID();
    const userId = `responsible-${randomUUID()}`, otherUserId = `other-${randomUUID()}`;
    await ctx.db.insert(companies).values({ id: companyId, name: "Responsible", issuePrefix: `R${companyId.slice(0, 6).toUpperCase()}` });
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Splitter", adapterType: "process", status: "active" }).returning();
    const named = new Map<string, string>();
    const add = async (name: string, values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId, title: name, status: "in_review", createdByUserId: null, createdByAgentId: agent!.id,
        assigneeAgentId: agent!.id, responsibleUserId: userId, createdAt: at(0), updatedAt: at(named.size), ...values,
      }).returning();
      named.set(name, row!.id);
      return row!.id;
    };
    const ask = (issueId: string, values: Partial<typeof issueThreadInteractions.$inferInsert> = {}) =>
      ctx.db.insert(issueThreadInteractions).values({
        companyId, issueId, kind: "ask_user_questions", status: "pending", createdByAgentId: agent!.id,
        addresseeUserId: null, addresseeAgentId: null, requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only",
        payload: { version: 1, questions: [{ id: "next", prompt: "What next on MR 952?" }] } as never, createdAt: at(600), ...values,
      });

    await ask(await add("open question, I am responsible"));
    await ask(await add("open question to anyone, I am responsible"), { requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone" });
    await ask(await add("open question, someone else responsible", { responsibleUserId: otherUserId }));
    await ask(await add("question to an agent, I am responsible"), { addresseeAgentId: agent!.id, requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone" });
    await ask(await add("question to someone else, I am responsible"), { addresseeUserId: otherUserId });
    await ask(await add("answered question, I am responsible"), { status: "answered" });
    await ask(await add("open question on done task, I am responsible", { status: "done", completedAt: at(30) }));
    await add("no question, I am responsible");

    const all = await compare(companyId, await mineFilters(userId, { limit: 1000 }));
    for (const name of ["open question, I am responsible", "open question to anyone, I am responsible"])
      expect(all, name).toContain(named.get(name));
    for (const name of [
      "open question, someone else responsible", "question to an agent, I am responsible",
      "question to someone else, I am responsible", "answered question, I am responsible",
      "open question on done task, I am responsible", "no question, I am responsible",
    ]) expect(all, name).not.toContain(named.get(name));

    const archived = named.get("open question, I am responsible")!;
    await ctx.db.insert(issueInboxArchives).values({ companyId, issueId: archived, userId, archivedAt: at(500) });
    expect(await compare(companyId, await mineFilters(userId, { limit: 1000 }))).toContain(archived);
  });

  it("ranks agent participation candidates identically across all channels, sort orders, archives, privacy, and UUID edge cases", async () => {
    const companyId = randomUUID();
    const foreignCompanyId = randomUUID();
    const userId = `board-${randomUUID()}`;
    const otherUserId = `other-${randomUUID()}`;
    await ctx.db.insert(companies).values([
      { id: companyId, name: "Agent Participation Co", issuePrefix: `A${companyId.slice(0, 6).toUpperCase()}` },
      { id: foreignCompanyId, name: "Foreign Agent Co", issuePrefix: `X${foreignCompanyId.slice(0, 6).toUpperCase()}` },
    ]);
    const [targetAgent, otherAgent] = await ctx.db.insert(agents).values([
      { companyId, name: "Target Agent", adapterType: "process", status: "active" },
      { companyId, name: "Other Agent", adapterType: "process", status: "active" },
    ]).returning();
    const [foreignAgent] = await ctx.db.insert(agents).values([
      { companyId: foreignCompanyId, name: "Foreign Agent", adapterType: "process", status: "active" },
    ]).returning();

    const named = new Map<string, string>();
    const add = async (
      name: string,
      values: Partial<typeof issues.$inferInsert> = {},
      minute = named.size + 1,
    ) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId,
        title: name,
        status: "todo",
        priority: "medium",
        createdByAgentId: otherAgent!.id,
        assigneeAgentId: otherAgent!.id,
        createdAt: at(minute),
        updatedAt: at(minute),
        ...values,
      }).returning();
      named.set(name, row!.id);
      return row!.id;
    };

    const assignedId = await add("assigned to agent", { assigneeAgentId: targetAgent!.id, priority: "high" }, 10);
    const createdId = await add("created by agent", { createdByAgentId: targetAgent!.id, priority: "critical" }, 12);
    const commentedId = await add("commented by agent", { priority: "low" }, 5);
    const deletedCommentId = await add("deleted comment by agent", { priority: "medium" }, 6);
    const activityId = await add("activity by agent", { priority: "medium" }, 7);
    const boostedByCommentId = await add("boosted by later comment", { assigneeAgentId: targetAgent!.id, priority: "medium" }, 2);
    const boostedByLogId = await add("boosted by later log", { createdByAgentId: targetAgent!.id, priority: "medium" }, 3);
    const archivedActiveId = await add("archived still archived", { assigneeAgentId: targetAgent!.id }, 20);
    const archivedReactivatedId = await add("archived then reactivated", { assigneeAgentId: targetAgent!.id }, 21);
    const searchHitId = await add("Invoice reconciliation agent task", { createdByAgentId: targetAgent!.id }, 22);

    const unrelatedId = await add("unrelated issue", {}, 50);
    const uppercaseEntityId = await add("uppercase activity entity", {}, 51);
    const paddedEntityId = await add("padded unhyphenated activity entity", {}, 52);
    const hiddenId = await add("hidden agent issue", { assigneeAgentId: targetAgent!.id, hiddenAt: at(1) }, 53);
    const pluginOpId = await add("plugin op agent issue", { assigneeAgentId: targetAgent!.id, originKind: "plugin:demo:operation" }, 54);
    const privateId = randomUUID();
    await add("private other user agent issue", {
      id: privateId,
      assigneeAgentId: targetAgent!.id,
      visibility: "private",
      privacyRootIssueId: privateId,
      responsibleUserId: otherUserId,
    }, 55);
    await ctx.db.insert(issues).values({
      companyId: foreignCompanyId,
      title: "foreign company issue",
      assigneeAgentId: foreignAgent!.id,
      createdAt: at(60),
      updatedAt: at(60),
    });

    await ctx.db.insert(issueComments).values([
      { companyId, issueId: commentedId, authorAgentId: targetAgent!.id, body: "agent note", createdAt: at(100) },
      { companyId, issueId: deletedCommentId, authorAgentId: targetAgent!.id, body: "deleted agent note", deletedAt: at(101), createdAt: at(101) },
      { companyId, issueId: boostedByCommentId, authorAgentId: otherAgent!.id, body: "later boost comment", createdAt: at(400) },
      { companyId, issueId: archivedReactivatedId, authorUserId: otherUserId, body: "human reply reactivates", createdAt: at(450) },
      { companyId, issueId: unrelatedId, authorAgentId: otherAgent!.id, body: "other agent comment", createdAt: at(500) },
    ]);
    await ctx.db.insert(activityLog).values([
      { companyId, entityType: "issue", entityId: activityId, actorType: "agent", actorId: targetAgent!.id, agentId: targetAgent!.id, action: "issue.updated", createdAt: at(110) },
      { companyId, entityType: "issue", entityId: boostedByLogId, actorType: "agent", actorId: otherAgent!.id, agentId: otherAgent!.id, action: "issue.updated", createdAt: at(410) },
      { companyId, entityType: "issue", entityId: commentedId, actorType: "user", actorId: userId, action: "issue.read_marked", createdAt: at(999) },
      { companyId, entityType: "heartbeat_run", entityId: unrelatedId, actorType: "agent", actorId: targetAgent!.id, agentId: targetAgent!.id, action: "heartbeat.run.created", createdAt: at(200) },
      { companyId, entityType: "issue", entityId: "not-a-uuid", actorType: "agent", actorId: targetAgent!.id, agentId: targetAgent!.id, action: "issue.updated", createdAt: at(201) },
      { companyId, entityType: "issue", entityId: "", actorType: "agent", actorId: targetAgent!.id, agentId: targetAgent!.id, action: "issue.updated", createdAt: at(202) },
      { companyId, entityType: "issue", entityId: uppercaseEntityId.toUpperCase(), actorType: "agent", actorId: targetAgent!.id, agentId: targetAgent!.id, action: "issue.updated", createdAt: at(203) },
      { companyId, entityType: "issue", entityId: `${paddedEntityId.replaceAll("-", "")}    `, actorType: "agent", actorId: targetAgent!.id, agentId: targetAgent!.id, action: "issue.updated", createdAt: at(204) },
    ]);
    await ctx.db.insert(issueInboxArchives).values([
      { companyId, issueId: archivedActiveId, userId, archivedAt: at(300) },
      { companyId, issueId: archivedReactivatedId, userId, archivedAt: at(300) },
    ]);

    const expectedIds = new Set([
      assignedId,
      createdId,
      commentedId,
      deletedCommentId,
      activityId,
      boostedByCommentId,
      boostedByLogId,
      archivedActiveId,
      archivedReactivatedId,
      searchHitId,
    ]);
    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board",
      source: "session",
      userId,
      authorizingUserId: userId,
    } as never);
    const svc = issueService(ctx.db);

    const viewAllFilters: IssueFilters = {
      readCondition,
      participantAgentId: targetAgent!.id,
      listProjection: "index",
      inboxArchive: { mode: "include", userId },
      includeRoutineExecutions: true,
      includeAgentCreatedTasks: true,
      sortField: "updated",
      sortDir: "desc",
      limit: 100,
    };

    const allUpdated = await svc.list(companyId, viewAllFilters);
    expect(new Set(allUpdated.map((r) => r.id))).toEqual(expectedIds);
    for (const excluded of [unrelatedId, uppercaseEntityId, paddedEntityId, hiddenId, pluginOpId, privateId]) {
      expect(allUpdated.map((r) => r.id)).not.toContain(excluded);
    }
    expect(allUpdated[0]!.id).toBe(archivedReactivatedId);
    expect(allUpdated[1]!.id).toBe(boostedByLogId);
    expect(allUpdated[2]!.id).toBe(boostedByCommentId);
    expect(allUpdated.find((r) => r.id === archivedActiveId)).toMatchObject({ isArchivedForMe: true });
    expect(allUpdated.find((r) => r.id === archivedReactivatedId)).toMatchObject({ isArchivedForMe: false });

    const top3 = await svc.list(companyId, { ...viewAllFilters, limit: 3 });
    expect(top3.map((r) => r.id)).toEqual([archivedReactivatedId, boostedByLogId, boostedByCommentId]);
    const page2 = await svc.list(companyId, { ...viewAllFilters, limit: 3, offset: 3 });
    expect(page2.map((r) => r.id)).toEqual(allUpdated.slice(3, 6).map((r) => r.id));

    for (const variant of [
      { sortField: "updated" as const, sortDir: "asc" as const, limit: 5, offset: 2 },
      { sortField: "created" as const, sortDir: "desc" as const, limit: 5, offset: 1 },
      { sortField: "created" as const, sortDir: "asc" as const, limit: 5, offset: 0 },
      { sortField: "id" as const, sortDir: "asc" as const, limit: 4, offset: 2 },
      { sortField: "id" as const, sortDir: "desc" as const, limit: 4, offset: 1 },
      { sortField: undefined, sortDir: undefined, limit: 4, offset: 0 },
      { sortField: undefined, sortDir: undefined, limit: undefined, offset: 0 },
    ]) {
      const fullCompany = await svc.list(companyId, {
        ...viewAllFilters,
        participantAgentId: undefined,
        limit: undefined,
        offset: 0,
        sortField: variant.sortField,
        sortDir: variant.sortDir,
      });
      const expectedSlice = fullCompany
        .filter((row) => expectedIds.has(row.id))
        .slice(variant.offset, variant.limit !== undefined ? variant.offset + variant.limit : undefined);
      const actual = await svc.list(companyId, {
        ...viewAllFilters,
        sortField: variant.sortField,
        sortDir: variant.sortDir,
        limit: variant.limit,
        offset: variant.offset,
      });
      expect(JSON.parse(JSON.stringify(actual))).toEqual(JSON.parse(JSON.stringify(expectedSlice)));
    }

    const searched = await svc.list(companyId, { ...viewAllFilters, q: "reconciliation" });
    expect(searched.map((r) => r.id)).toEqual([searchHitId]);
    const archivedOnly = await svc.list(companyId, {
      ...viewAllFilters,
      inboxArchive: { mode: "archived", userId },
    });
    expect(archivedOnly.map((r) => r.id)).toEqual([archivedActiveId]);
    const emptyAgent = await svc.list(companyId, { ...viewAllFilters, participantAgentId: randomUUID() });
    expect(emptyAgent).toEqual([]);
  });

  it("uses all three concurrent agent-participation partial indexes under force_generic_plan", async () => {
    const companyId = randomUUID();
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Agent Plan Co",
      issuePrefix: `P${companyId.slice(0, 6).toUpperCase()}`,
    });
    // Generic plans estimate for any agent. Keep agent participation selective
    // even when recently inserted pages still need heap visibility checks.
    const [targetAgent, ...noiseAgents] = await ctx.db.insert(agents).values([
      { companyId, name: "Target Plan Agent", adapterType: "process", status: "active" },
      ...Array.from({ length: 64 }, (_, index) => ({
        companyId,
        name: `Noise Plan Agent ${index}`,
        adapterType: "process",
        status: "active",
      })),
    ]).returning();

    const noiseAgentIds = noiseAgents.map((agent) => agent.id);

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, title, status, created_by_agent_id, assignee_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, 'Noise ' || n, 'done',
              case when n <= 5 then $2::uuid else noise.agent_id end,
              case when n between 6 and 10 then $2::uuid else noise.agent_id end,
              '2026-01-01'::timestamptz + n * interval '1 second',
              '2026-01-01'::timestamptz + n * interval '1 second'
       from generate_series(1, 2500) n
       cross join lateral (
         select ($3::uuid[])[1 + ((n - 1) % cardinality($3::uuid[]))] as agent_id
       ) noise`,
      [companyId, targetAgent!.id, noiseAgentIds],
    );
    await ctx.db.$client.unsafe(
      `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
       select $1::uuid, i.id,
              case when rn <= 5 then $2::uuid else ($3::uuid[])[1 + ((rn - 1) % cardinality($3::uuid[]))] end,
              'Comment body ' || rn,
              '2026-02-01'::timestamptz + rn * interval '1 second'
       from (select id, row_number() over (order by id) rn from issues where company_id = $1) i
       cross join generate_series(1, 2) g`,
      [companyId, targetAgent!.id, noiseAgentIds],
    );
    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', i.id::text, 'agent',
              actor.agent_id::text, actor.agent_id,
              'issue.updated', '{}'::jsonb,
              '2026-02-02'::timestamptz + rn * interval '1 second'
       from (select id, row_number() over (order by id) rn from issues where company_id = $1) i
       cross join lateral (
         select case when rn <= 5 then $2::uuid
           else ($3::uuid[])[1 + ((rn - 1) % cardinality($3::uuid[]))] end as agent_id
       ) actor
       cross join generate_series(1, 2) g`,
      [companyId, targetAgent!.id, noiseAgentIds],
    );
    // The general agent activity index also contains non-issue events.
    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action)
       select $1::uuid, 'heartbeat_run', gen_random_uuid()::text, 'agent', noise.id::text, noise.id, 'heartbeat_run.started'
       from unnest($2::uuid[]) noise(id) cross join generate_series(1, 160)`,
      [companyId, noiseAgentIds],
    );
    await ctx.db.$client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log");

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const userId = `plan-user-${randomUUID()}`;
      const readCondition = await issueReadSqlCondition(planDb, {
        type: "board",
        source: "session",
        userId,
        authorizingUserId: userId,
      } as never);
      const { queries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          readCondition,
          participantAgentId: targetAgent!.id,
          listProjection: "index",
          inboxArchive: { mode: "include", userId },
          includeRoutineExecutions: true,
          includeAgentCreatedTasks: true,
          sortField: "updated",
          sortDir: "desc",
          limit: 100,
        }),
      );

      const candidateQuery = queries.find((q) => q.query.includes("agent_participant_ids AS MATERIALIZED"));
      expect(candidateQuery).toBeDefined();
      const candidatePlan = await explainGenericPlan(planDb, candidateQuery!);
      const usedIndexes = new Set(candidatePlan.map((node) => node.index).filter(Boolean));
      expect(usedIndexes).toContain("issues_company_agent_creator_idx");
      expect(usedIndexes).toContain("issue_comments_company_agent_author_idx");
      expect(usedIndexes).toContain("activity_log_company_agent_issue_idx");

      const archiveQuery = queries.find((q) => q.query.includes(`from "issue_inbox_archives"`));
      expect(archiveQuery).toBeDefined();
      const archivePlan = await explainGenericPlan(planDb, archiveQuery!);
      expect(archivePlan.some((node) => node.type === "Seq Scan" && node.relation === "issues")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("paginates large agent participation (>3,000 remaining, mid-size cutoff, and priority boundary) with nonzero offset and tied activity times", async () => {
    const companyId = randomUUID();
    const userId = `mega-agent-user-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Mega Agent Page Co",
      issuePrefix: `M${companyId.slice(0, 6).toUpperCase()}`,
    });
    const [megaAgent, otherAgent] = await ctx.db
      .insert(agents)
      .values([
        { companyId, name: "Mega Agent", adapterType: "process", status: "active" },
        { companyId, name: "Other Agent", adapterType: "process", status: "active" },
      ])
      .returning();

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, 'Mega bulk ' || n,
              case when n <= 1250 then 'in_progress' else 'todo' end,
              case when n <= 12 then 'high' when n <= 1600 then 'medium' else 'low' end,
              case when n <= 1500 then $2::uuid else $3::uuid end,
              case when n between 1501 and 2500 then $2::uuid else $3::uuid end,
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 3120) n`,
      [companyId, megaAgent!.id, otherAgent!.id],
    );
    await ctx.db.$client.unsafe(
      `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
       select $1::uuid, i.id, $2::uuid, 'Mega comment ' || i.title,
              '2026-01-01T00:00:00Z'::timestamptz
       from issues i
       where i.company_id = $1::uuid
         and i.title in (select 'Mega bulk ' || n from generate_series(2501, 2810) n)`,
      [companyId, megaAgent!.id],
    );
    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', i.id::text, 'agent', $2::text, $2::uuid, 'issue.updated', '{}'::jsonb,
              '2026-01-01T00:00:00Z'::timestamptz
       from issues i
       where i.company_id = $1::uuid
         and i.title in (select 'Mega bulk ' || n from generate_series(2811, 3120) n)`,
      [companyId, megaAgent!.id],
    );
    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, 'Noise ' || n, 'in_progress', 'high', $2::uuid, $2::uuid,
              '2026-04-02T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-04-02T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 40) n`,
      [companyId, otherAgent!.id],
    );

    const seedTieA = randomUUID();
    const seedTieB = randomUUID();
    const seedBoundaryA = randomUUID();
    const seedBoundaryB = randomUUID();
    const seedTopNewest = randomUUID();
    const seedTopMid = randomUUID();

    const extraPromotedTopComment = randomUUID();
    const extraPromotedTieWithSeedComment = randomUUID();
    const extraPromotedTieWithSeedLog = randomUUID();
    const extraSameUpdatedTieA = randomUUID();
    const extraSameUpdatedTieB = randomUUID();
    const extraBoundaryTie1 = randomUUID();
    const extraBoundaryTie2 = randomUUID();
    const extraBoundaryTie3 = randomUUID();
    const extraBoundaryTie4 = randomUUID();

    await ctx.db.insert(issues).values([
      {
        id: seedTopNewest,
        companyId,
        title: "Seed top newest",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2026-04-01T12:00:05Z"),
        updatedAt: new Date("2026-04-01T12:00:05Z"),
      },
      {
        id: seedTopMid,
        companyId,
        title: "Seed top mid",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2026-04-01T12:00:03Z"),
        updatedAt: new Date("2026-04-01T12:00:03Z"),
      },
      {
        id: seedTieA,
        companyId,
        title: "Seed tie A",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2026-04-01T12:00:02Z"),
        updatedAt: new Date("2026-04-01T12:00:02Z"),
      },
      {
        id: seedTieB,
        companyId,
        title: "Seed tie B",
        status: "in_progress",
        priority: "medium",
        createdAt: new Date("2026-04-01T12:00:02Z"),
        updatedAt: new Date("2026-04-01T12:00:02Z"),
        createdByAgentId: megaAgent!.id,
      },
      {
        id: seedBoundaryA,
        companyId,
        title: "Seed boundary A",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2026-04-01T11:59:58Z"),
        updatedAt: new Date("2026-04-01T11:59:58Z"),
      },
      {
        id: seedBoundaryB,
        companyId,
        title: "Seed boundary B",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2026-04-01T11:59:58Z"),
        updatedAt: new Date("2026-04-01T11:59:58Z"),
      },
      {
        id: extraPromotedTopComment,
        companyId,
        title: "Extra promoted top comment",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:01Z"),
        updatedAt: new Date("2025-12-01T00:00:01Z"),
      },
      {
        id: extraPromotedTieWithSeedComment,
        companyId,
        title: "Extra promoted tie with seed via comment",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: otherAgent!.id,
        createdAt: new Date("2025-12-01T00:00:02Z"),
        updatedAt: new Date("2025-12-01T00:00:02Z"),
      },
      {
        id: extraPromotedTieWithSeedLog,
        companyId,
        title: "Extra promoted tie with seed via log",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: otherAgent!.id,
        createdAt: new Date("2025-12-01T00:00:03Z"),
        updatedAt: new Date("2025-12-01T00:00:03Z"),
      },
      {
        id: extraSameUpdatedTieA,
        companyId,
        title: "Extra identical updated+canonical tie A",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:04Z"),
        updatedAt: new Date("2025-12-01T00:00:04Z"),
      },
      {
        id: extraSameUpdatedTieB,
        companyId,
        title: "Extra identical updated+canonical tie B",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:04Z"),
        updatedAt: new Date("2025-12-01T00:00:04Z"),
      },
      {
        id: extraBoundaryTie1,
        companyId,
        title: "Extra boundary tie 1",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:05Z"),
        updatedAt: new Date("2025-12-01T00:00:05Z"),
      },
      {
        id: extraBoundaryTie2,
        companyId,
        title: "Extra boundary tie 2",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:05Z"),
        updatedAt: new Date("2025-12-01T00:00:05Z"),
      },
      {
        id: extraBoundaryTie3,
        companyId,
        title: "Extra boundary tie 3",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:06Z"),
        updatedAt: new Date("2025-12-01T00:00:06Z"),
      },
      {
        id: extraBoundaryTie4,
        companyId,
        title: "Extra boundary tie 4",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: megaAgent!.id,
        createdAt: new Date("2025-12-01T00:00:06Z"),
        updatedAt: new Date("2025-12-01T00:00:06Z"),
      },
    ]);

    await ctx.db.insert(issueComments).values([
      {
        companyId,
        issueId: extraPromotedTopComment,
        authorAgentId: otherAgent!.id,
        body: "Promotes to rank 0",
        createdAt: new Date("2026-04-01T12:00:06Z"),
      },
      {
        companyId,
        issueId: extraPromotedTieWithSeedComment,
        authorAgentId: megaAgent!.id,
        body: "Participates and ties seed rows at 12:00:02Z",
        createdAt: new Date("2026-04-01T12:00:02Z"),
      },
      {
        companyId,
        issueId: extraSameUpdatedTieA,
        authorAgentId: otherAgent!.id,
        body: "Identical canonical_at + updated_at tie A",
        createdAt: new Date("2026-04-01T12:00:01Z"),
      },
      {
        companyId,
        issueId: extraBoundaryTie1,
        authorAgentId: otherAgent!.id,
        body: "Boundary tie 1",
        createdAt: new Date("2026-04-01T11:59:58Z"),
      },
      {
        companyId,
        issueId: extraBoundaryTie2,
        authorAgentId: otherAgent!.id,
        body: "Boundary tie 2",
        createdAt: new Date("2026-04-01T11:59:58Z"),
      },
    ]);

    await ctx.db.insert(activityLog).values([
      {
        companyId,
        entityType: "issue",
        entityId: extraPromotedTopComment,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: new Date("2025-12-15T00:00:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: extraPromotedTieWithSeedLog,
        actorType: "agent",
        actorId: megaAgent!.id,
        agentId: megaAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: new Date("2026-04-01T12:00:02Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: extraSameUpdatedTieB,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: new Date("2026-04-01T12:00:01Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: extraBoundaryTie3,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: new Date("2026-04-01T11:59:58Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: extraBoundaryTie4,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: new Date("2026-04-01T11:59:58Z"),
      },
    ]);

    const svc = issueService(ctx.db);
    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board",
      source: "session",
      userId,
      authorizingUserId: userId,
    } as never);
    const baseFilters: IssueFilters = {
      readCondition,
      participantAgentId: megaAgent!.id,
      listProjection: "index",
      inboxArchive: { mode: "include", userId },
      includeRoutineExecutions: true,
      includeAgentCreatedTasks: true,
      sortField: "updated",
      sortDir: "desc",
    };

    const fullCompanyUpdated = await svc.list(companyId, {
      ...baseFilters,
      participantAgentId: undefined,
      limit: undefined,
      offset: 0,
    });
    const megaUpdatedReference = fullCompanyUpdated.filter((row) => !row.title.startsWith("Noise "));
    expect(megaUpdatedReference).toHaveLength(3135);
    expect(megaUpdatedReference[0]!.id).toBe(extraPromotedTopComment);

    const { result: pageZero, queries: pageZeroQueries } = await captureClientQueries(ctx.db, () =>
      svc.list(companyId, {
        ...baseFilters,
        limit: 10,
        offset: 0,
      }),
    );
    expect(pageZeroQueries.some((q) => q.query.includes("matched_recent AS MATERIALIZED"))).toBe(true);
    expect(pageZeroQueries.some((q) => q.query.includes("seed_top AS ("))).toBe(false);
    expect(JSON.parse(JSON.stringify(pageZero))).toEqual(
      JSON.parse(JSON.stringify(megaUpdatedReference.slice(0, 10))),
    );

    const { result: pageTwo, queries: pageTwoQueries } = await captureClientQueries(ctx.db, () =>
      svc.list(companyId, {
        ...baseFilters,
        limit: 12,
        offset: 10,
      }),
    );
    expect(pageTwoQueries.some((q) => q.query.includes("matched_recent AS MATERIALIZED"))).toBe(true);
    expect(pageTwoQueries.some((q) => q.query.includes("seed_top AS MATERIALIZED ("))).toBe(true);
    expect(pageTwoQueries.some((q) => q.query.includes("seed_top AS ("))).toBe(true);
    expect(JSON.parse(JSON.stringify(pageTwo))).toEqual(
      JSON.parse(JSON.stringify(megaUpdatedReference.slice(10, 22))),
    );

    const pageThree = await svc.list(companyId, {
      ...baseFilters,
      limit: 15,
      offset: 18,
    });
    expect(JSON.parse(JSON.stringify(pageThree))).toEqual(
      JSON.parse(JSON.stringify(megaUpdatedReference.slice(18, 33))),
    );

    const midStatusReference = megaUpdatedReference.filter((row) => row.status === "in_progress");
    expect(midStatusReference).toHaveLength(1265);
    const { result: midStatusPage, queries: midStatusQueries } = await captureClientQueries(ctx.db, () =>
      svc.list(companyId, {
        ...baseFilters,
        status: "in_progress",
        limit: 12,
        offset: 8,
      }),
    );
    expect(midStatusQueries.some((q) => q.query.includes("remaining_comments_agg AS MATERIALIZED"))).toBe(true);
    expect(midStatusQueries.some((q) => q.query.includes("matched_recent AS MATERIALIZED"))).toBe(false);
    expect(JSON.parse(JSON.stringify(midStatusPage))).toEqual(
      JSON.parse(JSON.stringify(midStatusReference.slice(8, 20))),
    );

    const fullCompanyPriority = await svc.list(companyId, {
      ...baseFilters,
      participantAgentId: undefined,
      sortField: undefined,
      sortDir: undefined,
      limit: undefined,
      offset: 0,
    });
    const megaPriorityReference = fullCompanyPriority.filter((row) => !row.title.startsWith("Noise "));
    const priorityBoundaryPage = await svc.list(companyId, {
      ...baseFilters,
      sortField: undefined,
      sortDir: undefined,
      limit: 20,
      offset: 10,
    });
    expect(JSON.parse(JSON.stringify(priorityBoundaryPage))).toEqual(
      JSON.parse(JSON.stringify(megaPriorityReference.slice(10, 30))),
    );

    const { result: unboundedMegaPriority, queries: unboundedQueries } = await captureClientQueries(ctx.db, () =>
      svc.list(companyId, {
        ...baseFilters,
        sortField: undefined,
        sortDir: undefined,
        limit: undefined,
        offset: 0,
      }),
    );
    expect(unboundedQueries.some((q) => q.query.includes("unbounded_comments_agg AS MATERIALIZED"))).toBe(true);
    expect(JSON.parse(JSON.stringify(unboundedMegaPriority))).toEqual(
      JSON.parse(JSON.stringify(megaPriorityReference)),
    );
  });

  it("handles priority buckets between 1500 and 3000 rows in a single adaptive query with exact parity and indexed generic plans", async () => {
    const companyId = randomUUID();
    const userId = `adaptive-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Adaptive Priority",
      issuePrefix: `A${companyId.slice(0, 6).toUpperCase()}`,
    });

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority, scope, visibility,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'High #' || g,
        CASE WHEN g <= 1800 THEN 'todo' ELSE 'done' END,
        CASE WHEN g <= 20 THEN 'critical' WHEN g <= 1820 THEN 'high' ELSE 'medium' END,
        'board',
        'open',
        ${userId},
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute'),
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute')
      FROM generate_series(1, 2200) AS g
    `);

    const oldestHighRows = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.companyId, companyId))
      .orderBy(issues.updatedAt)
      .limit(50);
    const boostedByCommentId = oldestHighRows[25]!.id;
    const boostedByLogId = oldestHighRows[26]!.id;
    const notBoostedByReadId = oldestHighRows[27]!.id;

    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: boostedByCommentId,
      authorUserId: userId,
      authorType: "user",
      body: "recent boost comment",
      createdAt: new Date("2026-10-03T12:00:00Z"),
    });
    await ctx.db.insert(activityLog).values([
      {
        companyId,
        entityType: "issue",
        entityId: boostedByLogId,
        actorType: "user",
        actorId: userId,
        action: "issue.updated",
        createdAt: new Date("2026-10-03T11:00:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: notBoostedByReadId,
        actorType: "user",
        actorId: userId,
        action: "issue.read_marked",
        createdAt: new Date("2026-10-03T13:00:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: "not-a-valid-uuid",
        actorType: "user",
        actorId: userId,
        action: "issue.updated",
        createdAt: new Date("2026-10-03T14:00:00Z"),
      },
    ]);

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board",
      source: "cloud_tenant",
      userId,
      authorizingUserId: userId,
      isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);
    const activeFilters: IssueFilters = {
      readCondition,
      status: "todo",
      listProjection: "index",
      includeRoutineExecutions: true,
    };

    const fullActive = await svc.list(companyId, activeFilters);

    const uncapped = await captureClientQueries(ctx.db, () =>
      svc.list(companyId, { ...activeFilters, limit: 100, offset: 0 }),
    );
    expect(uncapped.result.map((r) => r.id)).toEqual(fullActive.slice(0, 100).map((r) => r.id));
    expect(JSON.parse(JSON.stringify(uncapped.result))).toEqual(JSON.parse(JSON.stringify(fullActive.slice(0, 100))));
    expect(uncapped.result.map((r) => r.id)).toContain(boostedByCommentId);
    expect(uncapped.result.map((r) => r.id)).toContain(boostedByLogId);
    expect(uncapped.result.map((r) => r.id)).not.toContain(notBoostedByReadId);
    expect(uncapped.queries.some((q) => q.query.includes("recent_log_issues AS MATERIALIZED"))).toBe(false);

    const noiseIssueId = oldestHighRows[40]!.id;
    await ctx.db.execute(sql`
      INSERT INTO issue_comments (
        id, company_id, issue_id, author_user_id, author_type, body, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${noiseIssueId}::uuid,
        ${userId},
        'user',
        'noise-' || g,
        TIMESTAMP WITH TIME ZONE '2026-10-03T00:00:00Z' + (g * interval '1 second'),
        TIMESTAMP WITH TIME ZONE '2026-10-03T00:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 2600) AS g
    `);
    await ctx.db.execute(sql`ANALYZE issues`);
    await ctx.db.execute(sql`ANALYZE issue_comments`);
    await ctx.db.execute(sql`ANALYZE activity_log`);

    const fullActiveAfterNoise = await svc.list(companyId, activeFilters);
    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const capped = await captureClientQueries(planDb, () =>
        issueService(planDb).list(companyId, { ...activeFilters, limit: 100, offset: 0 }),
      );
      expect(capped.result.map((r) => r.id)).toEqual(fullActiveAfterNoise.slice(0, 100).map((r) => r.id));
      expect(JSON.parse(JSON.stringify(capped.result))).toEqual(JSON.parse(JSON.stringify(fullActiveAfterNoise.slice(0, 100))));
      expect(capped.queries.some((q) => q.query.includes("recent_log_issues AS MATERIALIZED"))).toBe(false);

      const narrowQuery = capped.queries.find(
        (q) => q.query.includes("recent_company_comments AS MATERIALIZED") && q.params.includes("high"),
      );
      expect(narrowQuery).toBeDefined();
      const nodes = await explainGenericPlan(planDb, narrowQuery!);
      expect(
        nodes.some((n) => n.index === "issue_comments_company_created_at_idx" && (n.loops ?? 0) > 0),
        `nodes: ${JSON.stringify(nodes)}`,
      ).toBe(true);
      expect(
        nodes.some((n) => n.index === "activity_log_company_issue_created_idx" && (n.loops ?? 0) > 0),
        `nodes: ${JSON.stringify(nodes)}`,
      ).toBe(true);
      expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_comments")).toBe(false);
      expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "activity_log")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("routes default touchedByUserId and unreadForUserId through participation candidates with priority-bucket cutoff parity", async () => {
    const companyId = randomUUID();
    const userA = `user-a-${randomUUID()}`;
    const userB = `user-b-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Default Participation Dispatch",
      issuePrefix: `DP${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [agent] = await ctx.db.insert(agents).values({
      companyId,
      name: "Worker",
      adapterType: "process",
      status: "active",
    }).returning();
    const [project] = await ctx.db.insert(projects).values({
      companyId,
      name: "Priority Project",
      status: "in_progress",
    }).returning();

    const makeIssue = async (
      title: string,
      priority: "critical" | "high" | "medium" | "low",
      minute: number,
      overrides: Partial<typeof issues.$inferInsert> = {},
    ) => {
      const [row] = await ctx.db.insert(issues).values({
        companyId,
        title,
        status: "todo",
        priority,
        originKind: "manual",
        createdByUserId: userA,
        createdAt: at(0),
        updatedAt: at(minute),
        ...overrides,
      }).returning();
      return row!.id;
    };

    const critVisible = await makeIssue("crit-visible", "critical", 10, { projectId: project!.id });
    const critArchivedReactivated = await makeIssue("crit-archived-reactivated", "critical", 5);
    const critArchivedQuiet = await makeIssue("crit-archived-quiet", "critical", 20);
    await ctx.db.insert(issueInboxArchives).values([
      { companyId, issueId: critArchivedReactivated, userId: userA, archivedAt: at(6) },
      { companyId, issueId: critArchivedQuiet, userId: userA, archivedAt: at(900) },
    ]);
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: critArchivedReactivated,
      authorUserId: userB,
      authorType: "user",
      body: "reactivating critical issue",
      createdAt: at(7),
    });

    await makeIssue("high-1", "high", 30, { projectId: project!.id });
    await makeIssue("high-2", "high", 25);

    const mediumIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      mediumIds.push(await makeIssue(`med-${i}`, "medium", 40 + i, {
        projectId: i % 2 === 0 ? project!.id : null,
      }));
    }
    const medBoostedByComment = mediumIds[0]!;
    const medBoostedByLog = mediumIds[1]!;
    const medTiedAtCutoff = mediumIds[2]!;
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: medBoostedByComment,
      authorAgentId: agent!.id,
      authorType: "agent",
      body: "late agent comment",
      createdAt: at(500),
    });
    await ctx.db.insert(activityLog).values({
      companyId,
      entityType: "issue",
      entityId: medBoostedByLog,
      actorType: "agent",
      actorId: agent!.id,
      action: "issue.updated",
      details: { status: "in_progress" },
      createdAt: at(490),
    });
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: medTiedAtCutoff,
      authorAgentId: agent!.id,
      authorType: "agent",
      body: "tie at cutoff",
      createdAt: at(50),
    });

    for (let i = 0; i < 8; i++) {
      await makeIssue(`low-${i}`, "low", 800 + i);
    }

    const otherOnly = await makeIssue("other-only", "critical", 950, { createdByUserId: userB });
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: otherOnly,
      authorAgentId: agent!.id,
      authorType: "agent",
      body: "not touched by A",
      createdAt: at(960),
    });

    const dualTouched = await makeIssue("dual-touched", "high", 28, { createdByUserId: userA });
    await ctx.db.insert(issueComments).values([
      {
        companyId,
        issueId: dualTouched,
        authorUserId: userB,
        authorType: "user",
        body: "user B participates",
        createdAt: at(29),
      },
      {
        companyId,
        issueId: dualTouched,
        authorAgentId: agent!.id,
        authorType: "agent",
        body: "unread for both",
        createdAt: at(600),
      },
    ]);
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: critVisible,
      authorAgentId: agent!.id,
      authorType: "agent",
      body: "unread on crit",
      createdAt: at(610),
    });
    await ctx.db.insert(issueReadStates).values({
      companyId,
      issueId: medBoostedByComment,
      userId: userA,
      lastReadAt: at(700),
    });

    const svc = issueService(ctx.db);
    const readCondition = sql<boolean>`true`;

    const checkParity = async (
      filters: IssueFilters,
      expectParticipationQuery: boolean,
      expectPriorityBounds: boolean,
    ) => {
      const scanRows = await svc.list(companyId, { ...filters, touchedCandidates: "scan" });
      const captured = await captureClientQueries(ctx.db, () => svc.list(companyId, filters));
      expect(captured.result.map((r) => r.id)).toEqual(scanRows.map((r) => r.id));
      expect(JSON.parse(JSON.stringify(captured.result))).toEqual(JSON.parse(JSON.stringify(scanRows)));
      expect(captured.queries.some((q) => q.query.includes("participant_ids AS MATERIALIZED"))).toBe(expectParticipationQuery);
      if (expectPriorityBounds) {
        expect(captured.queries.some((q) => q.query.includes("priority_bounds AS MATERIALIZED"))).toBe(true);
      }
      return captured.result;
    };

    const defaultTouched = await checkParity(
      { readCondition, touchedByUserId: userA, limit: 8, offset: 0 },
      true,
      true,
    );
    expect(defaultTouched.map((r) => r.id)).toContain(medBoostedByComment);
    expect(defaultTouched.map((r) => r.id)).toContain(medBoostedByLog);

    await checkParity(
      { readCondition, touchedByUserId: userA, limit: 5, offset: 3 },
      true,
      true,
    );
    await checkParity(
      { readCondition, touchedByUserId: userA, inboxArchivedByUserId: userA, limit: 6, offset: 0 },
      true,
      true,
    );
    await checkParity(
      { readCondition, touchedByUserId: userA, projectId: project!.id, limit: 5, offset: 0 },
      true,
      true,
    );
    await checkParity(
      { readCondition, touchedByUserId: userA, sortField: "updated", sortDir: "desc", limit: 6, offset: 0 },
      true,
      false,
    );
    await checkParity(
      { readCondition, touchedByUserId: userA, sortField: "created", sortDir: "desc", limit: 6, offset: 0 },
      true,
      false,
    );
    await checkParity(
      { readCondition, unreadForUserId: userA, limit: 5, offset: 0 },
      true,
      true,
    );
    await checkParity(
      { readCondition, touchedByUserId: userA, unreadForUserId: userA, limit: 5, offset: 0 },
      true,
      true,
    );
    const crossUser = await checkParity(
      { readCondition, touchedByUserId: userA, unreadForUserId: userB, limit: 5, offset: 0 },
      true,
      true,
    );
    expect(crossUser.map((r) => r.id)).toEqual([dualTouched]);
  });

  it("materializes per-user unread watermarks once in selectParticipationCandidates and countUnreadTouchedByUser with full parity and >3x fewer buffers", async () => {
    const companyId = randomUUID();
    const userId = `unread-perf-${randomUUID()}`;
    const otherUserId = `unread-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Unread Participation Perf Co",
      issuePrefix: `UP${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [agent] = await ctx.db.insert(agents).values({
      companyId,
      name: "Worker",
      adapterType: "process",
      status: "active",
    }).returning();

    await ctx.db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, priority, assignee_agent_id, created_by_user_id, origin_kind, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'UP-' || g::text,
        'Unread Perf ' || g::text,
        'todo',
        'medium',
        ${agent!.id}::uuid,
        CASE WHEN g > 1200 THEN ${userId}::text ELSE NULL END,
        CASE WHEN g > 1200 THEN 'manual' ELSE 'agent' END,
        timestamptz '2026-10-01T00:00:00Z' + (g || ' seconds')::interval,
        timestamptz '2026-10-01T00:00:00Z' + (g || ' seconds')::interval
      FROM generate_series(1, 1800) AS g
    `);

    const userIssueRows = await ctx.db.execute<{ id: string }>(sql`
      SELECT id::text AS id
      FROM ${issues}
      WHERE company_id = ${companyId}::uuid
        AND created_by_user_id = ${userId}
      ORDER BY updated_at DESC
    `);
    const userIssueIds = Array.from(userIssueRows).map((r) => r.id);
    expect(userIssueIds).toHaveLength(600);

    await ctx.db.execute(sql`
      INSERT INTO ${issueComments} (id, company_id, issue_id, author_type, author_user_id, author_agent_id, body, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        u.id::uuid,
        CASE WHEN c = 1 THEN 'user' ELSE 'agent' END,
        CASE WHEN c = 1 THEN ${userId}::text ELSE NULL END,
        CASE WHEN c = 1 THEN NULL ELSE ${agent!.id}::uuid END,
        'Comment ' || c::text || ' on ' || u.ord::text,
        timestamptz '2026-10-02T00:00:00Z' + ((c * 10) || ' seconds')::interval,
        timestamptz '2026-10-02T00:00:00Z' + ((c * 10) || ' seconds')::interval
      FROM unnest(${sql.param(userIssueIds)}::text[]) WITH ORDINALITY AS u(id, ord)
      CROSS JOIN generate_series(1, 5) AS c
    `);

    await ctx.db.execute(sql`
      INSERT INTO ${issueReadStates} (id, company_id, issue_id, user_id, last_read_at, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        u.id::uuid,
        ${userId}::text,
        CASE
          WHEN u.ord <= 12 THEN timestamptz '2026-10-01T12:00:00Z'
          ELSE timestamptz '2026-10-02T01:00:00Z'
        END,
        timestamptz '2026-10-02T01:00:00Z',
        timestamptz '2026-10-02T01:00:00Z'
      FROM unnest(${sql.param(userIssueIds)}::text[]) WITH ORDINALITY AS u(id, ord)
    `);

    const directHumanCoveredId = userIssueIds[0]!;
    const slackChannelNotDirectId = userIssueIds[1]!;
    const deletedExternalOnlyId = userIssueIds[12]!;
    const pendingRequestOpenId = userIssueIds[13]!;
    const pendingRequestDoneId = userIssueIds[14]!;
    const withdrawnReceiptId = userIssueIds[15]!;
    const archivedQuietUnreadId = userIssueIds[2]!;
    const archivedReactivatedUnreadId = userIssueIds[3]!;

    await ctx.db.insert(issueComments).values([
      {
        companyId,
        issueId: directHumanCoveredId,
        authorUserId: userId,
        authorType: "user",
        body: "Direct human reply newer than external comments",
        createdAt: new Date("2026-10-02T02:00:00Z"),
      },
      {
        companyId,
        issueId: slackChannelNotDirectId,
        authorUserId: userId,
        authorType: "user",
        metadata: { sourceChannel: "slack" } as never,
        body: "Bridged channel message does not advance direct human touch",
        createdAt: new Date("2026-10-02T02:00:00Z"),
      },
      {
        companyId,
        issueId: deletedExternalOnlyId,
        authorUserId: otherUserId,
        authorType: "user",
        deletedAt: new Date("2026-10-02T02:05:00Z"),
        body: "Soft-deleted external comment must not make task unread",
        createdAt: new Date("2026-10-02T02:00:00Z"),
      },
      {
        companyId,
        issueId: archivedReactivatedUnreadId,
        authorUserId: otherUserId,
        authorType: "user",
        body: "Other human comment reactivates archived task",
        createdAt: new Date("2026-10-02T03:00:00Z"),
      },
    ]);

    await ctx.db
      .update(issues)
      .set({ status: "done", completedAt: new Date("2026-10-02T01:30:00Z") })
      .where(eq(issues.id, pendingRequestDoneId));

    await ctx.db.insert(issueThreadInteractions).values([
      {
        companyId,
        issueId: pendingRequestOpenId,
        kind: "ask_user_questions",
        status: "pending",
        addresseeUserId: userId,
        createdByAgentId: agent!.id,
        effectiveResolverPolicy: "human_only",
        payload: { questions: [] } as never,
        createdAt: new Date("2026-10-02T02:10:00Z"),
      },
      {
        companyId,
        issueId: pendingRequestDoneId,
        kind: "ask_user_questions",
        status: "pending",
        addresseeUserId: userId,
        createdByAgentId: agent!.id,
        effectiveResolverPolicy: "human_only",
        payload: { questions: [] } as never,
        createdAt: new Date("2026-10-02T02:10:00Z"),
      },
    ]);

    await ctx.db.execute(sql`
      INSERT INTO ${activityLog} (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'system',
        'system',
        'attention.closed',
        'issue',
        CASE WHEN g = 1 THEN ${withdrawnReceiptId}::text ELSE (${sql.param(userIssueIds)}::text[])[1 + (g % 100)] END,
        CASE
          WHEN g = 1 THEN jsonb_build_object('handledForUserId', ${userId}::text, 'receipt', jsonb_build_object('outcome', 'withdrawn', 'issueId', ${withdrawnReceiptId}::text))
          WHEN g = 2 THEN jsonb_build_object('handledForUserId', ${userId}::text, 'receipt', jsonb_build_object('outcome', 'withdrawn', 'issueId', 'not-a-valid-uuid'))
          WHEN g = 3 THEN jsonb_build_object('handledForUserId', ${userId}::text, 'receipt', jsonb_build_object('outcome', 'withdrawn', 'issueId', upper(${userIssueIds[16]!}::text)))
          ELSE jsonb_build_object('handledForUserId', ${userId}::text, 'receipt', jsonb_build_object('outcome', 'resolved', 'issueId', (${sql.param(userIssueIds)}::text[])[1 + (g % 100)]))
        END,
        CASE WHEN g <= 3 THEN timestamptz '2026-10-02T02:15:00Z' ELSE timestamptz '2026-10-02T00:30:00Z' END
      FROM generate_series(1, 200) AS g
    `);

    await ctx.db.insert(issueInboxArchives).values([
      {
        companyId,
        issueId: archivedQuietUnreadId,
        userId,
        archivedAt: new Date("2026-10-02T02:30:00Z"),
      },
      {
        companyId,
        issueId: archivedReactivatedUnreadId,
        userId,
        archivedAt: new Date("2026-10-02T02:30:00Z"),
      },
    ]);

    await ctx.db.execute(sql`
      INSERT INTO ${activityLog} (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'user',
        ${userId}::text,
        'issue.updated',
        'issue',
        u.id,
        jsonb_build_object('payload', repeat(md5(u.id), 750)),
        timestamptz '2026-10-02T00:15:00Z'
      FROM unnest(${sql.param(userIssueIds.slice(0, 120))}::text[]) AS u(id)
    `);

    const singleConnDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      await singleConnDb.$client.unsafe(
        "ANALYZE issues, issue_comments, issue_read_states, issue_thread_interactions, activity_log, issue_inbox_archives",
      );
      const svc = issueService(singleConnDb);
      const readCondition = sql<boolean>`true`;

      const scanAllUnread = await svc.list(companyId, {
        readCondition,
        unreadForUserId: userId,
        listProjection: "index",
        sortField: "updated",
        sortDir: "desc",
        limit: 100,
        touchedCandidates: "scan",
      });
      const fastAllUnread = await captureClientQueries(singleConnDb, () =>
        svc.list(companyId, {
          readCondition,
          unreadForUserId: userId,
          listProjection: "index",
          sortField: "updated",
          sortDir: "desc",
          limit: 100,
        }),
      );
      expect(fastAllUnread.queries.length).toBeGreaterThan(0);
      expect(fastAllUnread.queries.some((q) => q.query.includes("user_direct_comments AS MATERIALIZED"))).toBe(true);
      expect(fastAllUnread.result.map((r) => r.id)).toEqual(scanAllUnread.map((r) => r.id));
      expect(fastAllUnread.result.map((r) => r.id)).not.toContain(directHumanCoveredId);
      expect(fastAllUnread.result.map((r) => r.id)).toContain(slackChannelNotDirectId);
      expect(fastAllUnread.result.map((r) => r.id)).not.toContain(deletedExternalOnlyId);
      expect(fastAllUnread.result.map((r) => r.id)).toContain(pendingRequestOpenId);
      expect(fastAllUnread.result.map((r) => r.id)).not.toContain(pendingRequestDoneId);
      expect(fastAllUnread.result.map((r) => r.id)).toContain(withdrawnReceiptId);
      expect(fastAllUnread.result.map((r) => r.id)).not.toContain(userIssueIds[16]!);

      const scanInboxUnread = await svc.list(companyId, {
        readCondition,
        unreadForUserId: userId,
        inboxArchivedByUserId: userId,
        listProjection: "index",
        sortField: "updated",
        sortDir: "desc",
        limit: 100,
        touchedCandidates: "scan",
      });
      const fastInboxUnread = await svc.list(companyId, {
        readCondition,
        unreadForUserId: userId,
        inboxArchivedByUserId: userId,
        listProjection: "index",
        sortField: "updated",
        sortDir: "desc",
        limit: 100,
      });
      expect(fastInboxUnread.map((r) => r.id)).toEqual(scanInboxUnread.map((r) => r.id));
      expect(fastInboxUnread.map((r) => r.id)).not.toContain(archivedQuietUnreadId);
      expect(fastInboxUnread.map((r) => r.id)).toContain(archivedReactivatedUnreadId);

      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(scanAllUnread.length);
      expect(await svc.countUnreadTouchedByUser(companyId, userId, "done")).toBe(
        scanAllUnread.filter((r) => r.status === "done").length,
      );

      const baseConds = [sql`${issues.companyId} = ${companyId}`, sql`${issues.hiddenAt} IS NULL`];
      const priorityOrder = sql`CASE ${issues.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;

      const legacyCapture = await captureClientQueries(singleConnDb, () =>
        selectParticipationCandidates(singleConnDb, {
          companyId,
          touchedByUserId: userId,
          unreadOnly: false,
          baseConditions: [
            ...baseConds,
            unreadForUserCondition(companyId, userId, undefined, { alreadyTouched: true }),
          ],
          priorityOrder,
          sortField: "updated",
          sortDir: "desc",
          limit: 100,
          offset: 0,
        }),
      );
      const setBasedCapture = await captureClientQueries(singleConnDb, () =>
        selectParticipationCandidates(singleConnDb, {
          companyId,
          touchedByUserId: userId,
          unreadOnly: true,
          baseConditions: baseConds,
          priorityOrder,
          sortField: "updated",
          sortDir: "desc",
          limit: 100,
          offset: 0,
        }),
      );
      expect(setBasedCapture.result.ids).toEqual(legacyCapture.result.ids);

      const legacyQuery = legacyCapture.queries[legacyCapture.queries.length - 1]!;
      const setBasedQuery = setBasedCapture.queries[setBasedCapture.queries.length - 1]!;

      expect(setBasedQuery.query).not.toContain("_uwr.issue_id_text");
      expect(setBasedQuery.query).toContain("LEFT JOIN user_withdrawn_receipts _uwr ON _uwr.issue_id =");

      const collectPlanNodes = (node: Record<string, unknown>): Array<Record<string, unknown>> => {
        const children = Array.isArray(node.Plans) ? (node.Plans as Array<Record<string, unknown>>) : [];
        return [node, ...children.flatMap(collectPlanNodes)];
      };

      const legacyGenericPlan = await explainGenericPlanTree(singleConnDb, legacyQuery);
      const setBasedGenericPlan = await explainGenericPlanTree(singleConnDb, setBasedQuery);

      const legacyGenericBuffers =
        Number(legacyGenericPlan["Shared Hit Blocks"] ?? 0) + Number(legacyGenericPlan["Shared Read Blocks"] ?? 0);
      const setBasedGenericBuffers =
        Number(setBasedGenericPlan["Shared Hit Blocks"] ?? 0) + Number(setBasedGenericPlan["Shared Read Blocks"] ?? 0);

      const legacyMultiLoopReadStateScans = collectPlanNodes(legacyGenericPlan).filter(
        (n) => n["Relation Name"] === "issue_read_states" && Number(n["Actual Loops"] ?? 1) > 1,
      );
      const setBasedMultiLoopReadStateScans = collectPlanNodes(setBasedGenericPlan).filter(
        (n) => n["Relation Name"] === "issue_read_states" && Number(n["Actual Loops"] ?? 1) > 1,
      );
      expect(legacyMultiLoopReadStateScans.length).toBeGreaterThan(0);
      expect(setBasedMultiLoopReadStateScans).toEqual([]);
      expect(setBasedGenericBuffers).toBeLessThan(legacyGenericBuffers);

      const setBasedNodes = collectPlanNodes(setBasedGenericPlan);
      const misroutedClientRequestScans = setBasedNodes.filter(
        (n) => n["Index Name"] === "issue_comments_agent_client_request_uq",
      );
      expect(misroutedClientRequestScans).toEqual([]);
      const unreadCommentLimitSubplan = setBasedNodes.find((n) => {
        if (n["Node Type"] !== "Limit" || Number(n["Actual Loops"] ?? 0) < 100) return false;
        return collectPlanNodes(n).some(
          (child) => child["Index Name"] === "issue_comments_company_issue_created_at_idx",
        );
      });
      expect(unreadCommentLimitSubplan).toBeDefined();
      const unreadCommentSubplanNodes = collectPlanNodes(unreadCommentLimitSubplan!);
      expect(unreadCommentSubplanNodes.filter((n) => n["Node Type"] === "Sort")).toEqual([]);
      expect(Number(unreadCommentLimitSubplan!["Actual Rows"] ?? 0)).toBeLessThanOrEqual(1);

      const setBasedNoSeqPlan = await explainGenericPlanTree(singleConnDb, setBasedQuery, {
        disableSeqScan: true,
      });
      const setBasedNoSeqNodes = collectPlanNodes(setBasedNoSeqPlan);
      expect(
        setBasedNoSeqNodes.some((n) => n["Index Name"] === "activity_log_company_handled_for_created_idx"),
      ).toBe(true);
      expect(
        setBasedNoSeqNodes.some((n) =>
          [
            "activity_log_company_user_mine_participation_idx",
            "activity_log_company_user_participation_idx",
            "activity_log_company_user_issue_actor_idx",
          ].includes(String(n["Index Name"] ?? "")),
        ),
      ).toBe(true);
    } finally {
      await singleConnDb.$client.end({ timeout: 1 });
    }
  });
});
