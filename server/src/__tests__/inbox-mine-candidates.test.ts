import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  activityLog, agents, chatConversations, chatEndpoints, companies, heartbeatRuns, issueComments, issueInboxArchives, issueReadStates, issues, issueThreadInteractions, projectAccessMembers, projects, toolApplications, toolConnections,
} from "@paperclipai/db";
import { INBOX_MINE_ISSUE_STATUS_FILTER } from "@paperclipai/shared";
import { expect, it } from "vitest";
import { issueReadSqlCondition } from "../services/authorization.js";
import { issueService, type IssueFilters } from "../services/issues.js";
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
    const scan = await svc.list(companyId, filters);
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
});
