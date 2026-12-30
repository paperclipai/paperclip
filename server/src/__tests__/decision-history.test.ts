import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, approvals, budgetIncidents, budgetPolicies, chatTaskHandoffs, companies, createDb, decisions, decisionTargetIssues, heartbeatRuns, issueApprovals, issueComments, issueRecoveryActions, issueRelations, issues, issueThreadInteractions, projects } from "@paperclipai/db";
import { attentionRoutes } from "../routes/attention.js";
import { errorHandler } from "../middleware/index.js";
import { approvalHistoryAction, decisionHistoryAction, decisionHistoryService, decodeDecisionHistoryCursor, decisionHistoryHref, decisionHistoryTarget, interactionHistoryAction, itemVerdictsHistoryLabel } from "../services/decision-history.js";
import { issueService } from "../services/issues.js";
import {
  hydrateSuccessfulRunHandoffLiveness,
  selectLatestSuccessfulRunHandoffActivityRows,
} from "../services/successful-run-handoff-state.js";
import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";
import { decisionRetentionService } from "../services/decision-retention.js";
import { documentService } from "../services/documents.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

describe("decision receipt navigation", () => {
  it("preserves all verdict outcomes in a mixed review summary", () => {
    expect(itemVerdictsHistoryLabel({ outcome: "resolved", items: [{ verdict: "approve" }, { verdict: "reject" }, { verdict: "defer" }] }))
      .toBe("1 approved · 1 rejected · 1 deferred");
    expect(itemVerdictsHistoryLabel({ outcome: "resolved", items: [{ verdict: "reject" }] })).toBe("1 rejected");
    expect(itemVerdictsHistoryLabel({ outcome: "cancelled", items: [{ verdict: "approve" }] })).toBeNull();
  });
  it("pins the reviewed document and interaction and ignores arbitrary custom URLs", () => {
    const target = decisionHistoryTarget({ target: { type: "issue_document", key: "launch copy", revisionId: "old-revision", href: "https://untrusted.example" } });
    expect(decisionHistoryHref("PAP", "PAP-1", "issue_thread_interaction", "interaction", target)).toBe("/PAP/issues/PAP-1#document-launch%20copy&revision=old-revision&interaction=interaction");
    expect(decisionHistoryTarget({ target: { type: "custom", href: "javascript:alert(1)" } })).toBeNull();
  });
  it("rejects malformed or incompatible pagination cursors", () => {
    expect(() => decodeDecisionHistoryCursor("nope", "newest")).toThrow("Invalid decision history cursor");
    expect(() => decodeDecisionHistoryCursor(Buffer.from(JSON.stringify({ at: "today", id: "x", sort: "oldest" })).toString("base64url"), "newest")).toThrow();
  });
  it("names each action with the receipt's verb (PAP-767)", () => {
    const by = { resolvedByUserId: "scott" };
    expect(interactionHistoryAction({ ...by, kind: "request_confirmation", status: "accepted", result: { outcome: "accepted" } })).toEqual({ outcome: "approved", detail: null });
    expect(interactionHistoryAction({ ...by, kind: "request_confirmation", status: "rejected", result: { outcome: "rejected" } })).toEqual({ outcome: "changes_requested", detail: null });
    expect(interactionHistoryAction({ ...by, kind: "ask_user_questions", status: "answered", result: {} })).toEqual({ outcome: "answered", detail: null });
    expect(interactionHistoryAction({ ...by, kind: "request_item_verdicts", status: "answered", result: { outcome: "resolved", items: [{ verdict: "approve" }] } }))
      .toEqual({ outcome: "answered", detail: "1 approved" });
    expect(interactionHistoryAction({ ...by, kind: "ask_user_questions", status: "cancelled", result: { outcome: "withdrawn" } })).toEqual({ outcome: "withdrawn", detail: null });
    // Nobody acted on an expired or task-closed card, or the agent withdrew it.
    expect(interactionHistoryAction({ ...by, kind: "request_confirmation", status: "expired", result: { outcome: "issue_closed" } })).toBeNull();
    expect(interactionHistoryAction({ resolvedByUserId: null, kind: "ask_user_questions", status: "cancelled", result: { outcome: "withdrawn" } })).toBeNull();
    expect(approvalHistoryAction({ status: "approved", decidedByUserId: "scott", type: "request_board_approval" })).toEqual({ outcome: "approved", detail: null });
    expect(approvalHistoryAction({ status: "rejected", decidedByUserId: "dotta", type: "budget_override_required" })).toEqual({ outcome: "kept_paused", detail: null });
    expect(approvalHistoryAction({ status: "approved", decidedByUserId: "dotta", type: "budget_override_required" })).toEqual({ outcome: "limit_raised", detail: null });
    expect(approvalHistoryAction({ status: "cancelled", decidedByUserId: null, type: "budget_override_required" })).toBeNull();
    expect(decisionHistoryAction({ status: "decided", resolvedByUserId: "scott", chosenLabel: "Ship it" })).toEqual({ outcome: "decided", detail: "Ship it" });
  });
  it("preserves the owning task while the receipt points to its origin interaction", () => {
    const target = decisionHistoryTarget({ target: { type: "issue_document", issueId: "task-b", key: "plan", revisionId: "b-v1" } });
    expect(target).toEqual({ kind: "issue_document", issueId: "task-b", key: "plan", revisionId: "b-v1" });
    expect(decisionHistoryHref("PAP", "PAP-A", "issue_thread_interaction", "review-a", target)).toBe("/PAP/issues/PAP-A#document-plan&revision=b-v1&interaction=review-a&documentIssue=task-b");
  });
});

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("canonical decision history database projection", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (!externalUrl) temp = await startEmbeddedPostgresTestDatabase("paperclip-decision-history-");
    db = createDb(externalUrl ?? temp!.connectionString);
    if (externalUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (externalUrl && db) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    await db?.$client.end({ timeout: 1 });
    await temp?.cleanup();
  });

  it("projects mixed review verdicts into history instead of generic answers", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Review history", issuePrefix: "VRD" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Reviewed outputs" });
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_item_verdicts", status: "answered",
      resolvedAt: new Date(), resolvedByUserId: "reviewer", payload: { version: 1, prompt: "Review outputs", items: [] },
      result: { version: 1, outcome: "resolved", complete: true, items: [
        { id: "copy", verdict: "approve", resolvedAt: new Date().toISOString() },
        { id: "art", verdict: "reject", resolvedAt: new Date().toISOString() },
        { id: "extra", verdict: "defer", resolvedAt: new Date().toISOString() },
      ] } });
    const page = await decisionHistoryService(db).list(companyId, { actor: { type: "board", userId: "reviewer" }, userId: "reviewer" });
    expect(page.items[0]?.label).toBe("1 approved · 1 rejected · 1 deferred");
  });

  it("returns a cross-task document receipt whose exact revision belongs to the target, not the origin", async () => {
    const companyId = randomUUID(), originId = randomUUID(), documentOwnerId = randomUUID(), interactionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cross-task review", issuePrefix: "XDR" });
    await db.insert(issues).values([
      { id: originId, companyId, identifier: "XDR-1", title: "Review in origin task" },
      { id: documentOwnerId, companyId, identifier: "XDR-2", title: "Document owning task" },
    ]);
    const documents = documentService(db);
    const reviewed = (await documents.upsertIssueDocument({ issueId: documentOwnerId, key: "plan", title: "Reviewed plan", body: "Approved v1 body", format: "markdown", createdByUserId: "reviewer" })).document;
    await documents.upsertIssueDocument({ issueId: documentOwnerId, key: "plan", title: "Later plan", body: "Later v2 body", format: "markdown", baseRevisionId: reviewed.latestRevisionId, createdByUserId: "reviewer" });
    await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId: originId, kind: "request_confirmation", status: "accepted", resolvedByUserId: "reviewer", resolvedAt: new Date(), payload: { version: 1, prompt: "Review the other task's plan", target: { type: "issue_document", issueId: documentOwnerId, documentId: reviewed.id, key: "plan", revisionId: reviewed.latestRevisionId } } });
    const page = await decisionHistoryService(db).list(companyId, { actor: { type: "board", userId: "reviewer" }, userId: "reviewer" });
    expect(page.items).toHaveLength(1);
    const receipt = page.items[0]!;
    expect(receipt.issueId).toBe(originId);
    expect(receipt.target).toMatchObject({ kind: "issue_document", issueId: documentOwnerId, revisionId: reviewed.latestRevisionId });
    expect(receipt.href).toBe(`/XDR/issues/XDR-1#document-plan&revision=${reviewed.latestRevisionId}&interaction=${interactionId}&documentIssue=${documentOwnerId}`);
    expect(await documents.getIssueDocumentRevision(originId, "plan", reviewed.latestRevisionId!)).toBeNull();
    expect((await documents.getIssueDocumentRevision(documentOwnerId, "plan", reviewed.latestRevisionId!))?.body).toBe("Approved v1 body");
  });

  it("filters item reviews by recorded verdicts before pagination and keeps mixed reviews in both outcomes", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Verdict filters", issuePrefix: "VFL" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Review outputs" });
    for (const [title, verdicts] of [
      ["Approved outputs", ["approve", "approve"]], ["Rejected outputs", ["reject"]],
      ["Mixed outputs", ["approve", "reject", "defer"]], ["Deferred outputs", ["defer"]],
    ] as const) {
      await db.insert(issueThreadInteractions).values({ companyId, issueId, title,
        kind: "request_item_verdicts", status: "answered", resolvedAt: new Date(),
        payload: { version: 1, prompt: "Review", items: [] },
        result: { version: 1, outcome: "resolved", complete: true,
          items: verdicts.map((verdict, index) => ({ id: String(index), verdict, resolvedAt: new Date().toISOString() })) } });
    }
    await db.insert(issueThreadInteractions).values([
      { companyId, issueId, title: "Question answered", kind: "ask_user_questions", status: "answered", resolvedAt: new Date(), payload: { version: 1, questions: [] } },
      { companyId, issueId, title: "Confirmation approved", kind: "request_confirmation", status: "accepted", resolvedAt: new Date(), payload: { version: 1, prompt: "Approve?" } },
      { companyId, issueId, title: "Confirmation rejected", kind: "request_confirmation", status: "rejected", resolvedAt: new Date(), payload: { version: 1, prompt: "Approve?" } },
    ]);
    const service = decisionHistoryService(db);
    const options = { actor: { type: "board" as const, userId: "reviewer" }, userId: "reviewer" };
    for (const [outcome, titles] of [
      ["accepted", ["Approved outputs", "Mixed outputs", "Confirmation approved"]],
      ["rejected", ["Rejected outputs", "Mixed outputs", "Confirmation rejected"]],
      ["answered", ["Question answered"]],
    ] as const) {
      const found = []; let cursor: string | undefined;
      do {
        const page = await service.list(companyId, { ...options, outcome, limit: 1, cursor });
        found.push(...page.items.map(item => item.title));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(new Set(found)).toEqual(new Set(titles));
      expect(found).toHaveLength(titles.length);
    }
    expect((await service.list(companyId, options)).items).toHaveLength(7);
  });

  // PAP-749 task 2e: approvals in history; Withdrawn, Expired and Closed with task filters.
  it("adds approvals and keeps Withdrawn, Expired and Closed with task apart across every source", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    const companyId = randomUUID(), agentId = randomUUID(), projectId = randomUUID(), issueId = randomUUID(), privateId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Approval history", issuePrefix: "APH" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Requester", role: "engineer", adapterType: "codex_local" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Launch" });
    await db.insert(issues).values([
      { id: issueId, companyId, identifier: "APH-1", title: "Launch plan", projectId },
      { id: privateId, companyId, identifier: "APH-2", title: "Private plan", visibility: "private", createdByUserId: "somebody-else" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId });
    const at = (minutes: number) => new Date(Date.parse("2026-10-29T12:00:00.000Z") + minutes * 60_000);
    const approved = randomUUID(), withdrawn = randomUUID(), cancelled = randomUUID(), rejected = randomUUID(), pending = randomUUID(), hidden = randomUUID();
    await db.insert(approvals).values([
      { id: approved, companyId, type: "request_board_approval", status: "approved", requestedByAgentId: agentId, payload: { title: "Ship the launch" }, decidedByUserId: "scott", decidedAt: at(1) },
      { id: withdrawn, companyId, type: "approve_ceo_strategy", status: "cancelled", payload: { summary: "Old strategy" }, decisionNote: "Plan changed", decidedByUserId: "scott", decidedAt: at(2) },
      { id: cancelled, companyId, type: "budget_override_required", status: "cancelled", payload: {}, decidedAt: at(3) },
      { id: rejected, companyId, type: "request_board_approval", status: "rejected", payload: { title: "Raise the price" }, decisionNote: "No", decidedByUserId: "dotta", decidedAt: at(4) },
      { id: pending, companyId, type: "request_board_approval", status: "pending", payload: { title: "Still open" } },
      { id: hidden, companyId, type: "request_board_approval", status: "approved", payload: { title: "Private approval" }, decidedAt: at(5) },
    ]);
    await db.insert(issueApprovals).values([
      { companyId, issueId, approvalId: approved },
      { companyId, issueId: privateId, approvalId: hidden },
    ]);
    const expiredQ = randomUUID(), closedQ = randomUUID(), withdrawnQ = randomUUID();
    await db.insert(issueThreadInteractions).values([
      { id: expiredQ, companyId, issueId, kind: "request_confirmation", status: "expired", title: "Timed out", resolvedAt: at(6), payload: { version: 1, prompt: "?" }, result: { version: 1, outcome: "stale_target" } },
      { id: closedQ, companyId, issueId, kind: "request_confirmation", status: "expired", title: "Closed with task", resolvedAt: at(7), payload: { version: 1, prompt: "?" }, result: { version: 1, outcome: "issue_closed" } },
      { id: withdrawnQ, companyId, issueId, kind: "ask_user_questions", status: "cancelled", title: "Withdrawn question", resolvedAt: at(8), resolvedByUserId: "scott", payload: { version: 1, questions: [] }, result: { version: 1, outcome: "withdrawn", reason: "Out of date" } },
    ]);
    const decisionExpired = randomUUID(), decisionWithdrawn = randomUUID();
    const decisionBase = { companyId, originIssueId: issueId, originAgentId: agentId, originRunId: runId, body: "Choose", options: [{ id: "yes", label: "Yes", effects: [] }], expiresAt: at(0), signedSpec: "test", targetSnapshots: {} };
    await db.insert(decisions).values([
      { ...decisionBase, id: decisionExpired, title: "Expired decision", status: "expired", decidedAt: at(9) },
      { ...decisionBase, id: decisionWithdrawn, title: "Withdrawn decision", status: "cancelled", decidedAt: at(10), decidedByUserId: "scott", metadata: { cancelReason: "Not needed" } },
    ]);
    // Dotta's approval that Scott withdrew for her shows in her "Handled for me".
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "scott", action: "approval.cancelled", entityType: "approval", entityId: withdrawn,
      details: { handledForUserId: "dotta", receipt: { outcome: "withdrawn", sourceKind: "approval", sourceId: withdrawn, issueId: null, title: "Old strategy", actorUserId: "scott" } } });

    const service = decisionHistoryService(db);
    const options = { actor: { type: "board" as const, userId: "scott", ignoreInstanceAdmin: true, authorizingUserId: "scott" }, userId: "scott" };
    const ids = async (extra: Record<string, unknown> = {}) => (await service.list(companyId, { ...options, limit: 100, ...extra })).items.map((item) => item.sourceId);

    const all = await service.list(companyId, { ...options, limit: 100 });
    // Pending and private-task approvals stay out.
    expect(new Set(all.items.filter((item) => item.sourceKind === "approval").map((item) => item.sourceId))).toEqual(new Set([approved, withdrawn, cancelled, rejected]));
    const approvedItem = all.items.find((item) => item.sourceId === approved)!;
    expect(approvedItem).toMatchObject({ id: `approval:${approved}`, title: "Ship the launch", label: "Approved", outcome: "approved", resultOutcome: null,
      issueId, issueIdentifier: "APH-1", projectId, agentId, agentName: "Requester", resolvedByUserId: "scott", href: `/APH/approvals/${approved}` });
    expect(all.items.find((item) => item.sourceId === withdrawn)).toMatchObject({ title: "Old strategy", label: "Withdrawn by user", resultOutcome: "withdrawn",
      reason: "Plan changed", issueId: null, issueTitle: null });
    expect(all.items.find((item) => item.sourceId === cancelled)).toMatchObject({ title: "budget override required", label: "Cancelled", resultOutcome: null, reason: null });
    expect(all.items.find((item) => item.sourceId === rejected)).toMatchObject({ label: "Rejected", reason: null });
    expect(all.items.find((item) => item.sourceId === withdrawnQ)).toMatchObject({ resultOutcome: "withdrawn", reason: "Out of date" });
    expect(all.items.find((item) => item.sourceId === closedQ)).toMatchObject({ label: "Closed with task", resultOutcome: "issue_closed" });
    expect(all.items.find((item) => item.sourceId === decisionWithdrawn)).toMatchObject({ resultOutcome: "withdrawn", reason: "Not needed" });

    expect(new Set(await ids({ outcome: "withdrawn" }))).toEqual(new Set([withdrawn, withdrawnQ, decisionWithdrawn]));
    expect(new Set(await ids({ outcome: "expired" }))).toEqual(new Set([expiredQ, decisionExpired]));
    expect(await ids({ outcome: "issue_closed" })).toEqual([closedQ]);
    expect(new Set(await ids({ outcome: "accepted" }))).toEqual(new Set([approved]));
    expect(new Set(await ids({ outcome: "rejected" }))).toEqual(new Set([rejected]));
    expect(new Set(await ids({ outcome: "cancelled" }))).toEqual(new Set([withdrawn, cancelled, withdrawnQ, decisionWithdrawn]));
    expect(await ids({ outcome: "answered" })).toEqual([]);
    expect(await ids({ search: "launch" })).toEqual(expect.arrayContaining([approved]));
    expect(await ids({ search: "Old strategy" })).toEqual([withdrawn]);
    expect(new Set(await ids({ agentId }))).toEqual(new Set([approved, decisionExpired, decisionWithdrawn]));
    expect(await ids({ projectId })).toEqual(expect.arrayContaining([approved]));
    expect(await ids({ projectId })).not.toContain(withdrawn);
    expect(await ids({ issueIds: [issueId] })).toContain(approved);
    expect(await ids({ issueIds: [issueId] })).not.toContain(withdrawn);
    expect(await service.list(companyId, { ...options, userId: "dotta", limit: 100, handledForMe: true }).then((page) => page.items.map((item) => item.sourceId))).toEqual([withdrawn]);
    expect((await service.list(companyId, { ...options, limit: 100 })).items.find((item) => item.sourceId === withdrawn)?.handledForUserId).toBe("dotta");

    // One keyset cursor pages through all three sources without gaps.
    const paged: string[] = []; let cursor: string | undefined;
    do {
      const page = await service.list(companyId, { ...options, limit: 2, cursor });
      paged.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(paged).toEqual(all.items.map((item) => item.id));
  });

  it("shows Keep paused on a budget hard stop as kept paused by the actor, for the budget owner (PAP-767)", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), policyId = randomUUID(), incidentId = randomUUID(), approvalId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Budget history", issuePrefix: "BDH" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Spendy Agent", role: "engineer", adapterType: "codex_local" });
    await db.insert(budgetPolicies).values({ id: policyId, companyId, scopeType: "agent", scopeId: agentId, windowKind: "calendar_month_utc", amount: 10_000 });
    // `budgets.resolveIncident` rejects the approval as the person who kept it paused.
    await db.insert(approvals).values({ id: approvalId, companyId, type: "budget_override_required", status: "rejected",
      payload: { scopeName: "Spendy Agent" }, decidedByUserId: "dotta", decidedAt: new Date() });
    await db.insert(budgetIncidents).values({ id: incidentId, companyId, policyId, scopeType: "agent", scopeId: agentId, metric: "billed_cents",
      windowKind: "calendar_month_utc", windowStart: new Date("2026-11-01T00:00:00.000Z"), windowEnd: new Date("2026-12-01T00:00:00.000Z"),
      thresholdType: "hard", amountLimit: 10_000, amountObserved: 10_000, status: "dismissed", approvalId });
    // The receipt names the budget card (the incident), not its approval.
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "dotta", action: "budget.incident_resolved", entityType: "budget_incident", entityId: incidentId,
      details: { action: "keep_paused", handledForUserId: "scott", receipt: { outcome: "kept_paused", sourceKind: "budget_alert", sourceId: incidentId, issueId: null, title: "Spendy Agent budget hard stop", actorUserId: "dotta" } } });

    const service = decisionHistoryService(db);
    const scott = { actor: { type: "board" as const, userId: "scott", ignoreInstanceAdmin: true, authorizingUserId: "scott" }, userId: "scott", limit: 100 };
    const handled = await service.list(companyId, { ...scott, handledForMe: true });
    expect(handled.items).toEqual([expect.objectContaining({ sourceKind: "approval", sourceId: approvalId, label: "Kept paused",
      action: { outcome: "kept_paused", detail: null }, resolvedByUserId: "dotta", handledForUserId: "scott" })]);
    // Dotta acted for Scott, so it is not in her own "Handled for me".
    expect((await service.list(companyId, { ...scott, userId: "dotta", handledForMe: true })).items).toEqual([]);
    expect((await service.list(companyId, scott)).items.find((item) => item.sourceId === approvalId)?.handledForUserId).toBe("scott");
  });

  // PAP-768: "Handled by me or for me" is the default history; Everyone is a scope.
  it("scopes history to what I handled, what was handled for me and cards whose audience is me", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Personal history", issuePrefix: "PHS" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", adapterType: "codex_local" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId });
    const [scottTask, childTask, dottaTask, assignedTask, agentTask] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(issues).values([
      { id: scottTask, companyId, identifier: "PHS-1", title: "Scott: task you created", createdByUserId: "scott", originKind: "manual" },
      // Agent work under Scott's task is still his (the instigator walk).
      { id: childTask, companyId, identifier: "PHS-2", title: "Agent child", parentId: scottTask, createdByAgentId: agentId, originKind: "manual" },
      { id: dottaTask, companyId, identifier: "PHS-3", title: "Dotta's task", createdByUserId: "dotta", originKind: "manual" },
      // A human assignee comes before the instigator.
      { id: assignedTask, companyId, identifier: "PHS-4", title: "Dotta's task for Scott", createdByUserId: "dotta", assigneeUserId: "scott", originKind: "manual" },
      { id: agentTask, companyId, identifier: "PHS-5", title: "Routine work", createdByAgentId: agentId, originKind: "routine_execution" },
    ]);
    const at = (minutes: number) => new Date(Date.parse("2026-11-02T12:00:00.000Z") + minutes * 60_000);
    const payload = { version: 1 as const, prompt: "?" };
    const [answeredOwn, expiredOwn, expiredChild, answeredForDotta, forRiley, expiredAssigned, transferred, ownerless] =
      Array.from({ length: 8 }, () => randomUUID());
    await db.insert(issueThreadInteractions).values([
      { id: answeredOwn, companyId, issueId: scottTask, kind: "request_confirmation", status: "accepted", resolvedAt: at(1), resolvedByUserId: "scott", payload },
      { id: expiredOwn, companyId, issueId: scottTask, kind: "request_confirmation", status: "expired", resolvedAt: at(2), payload },
      { id: expiredChild, companyId, issueId: childTask, kind: "request_confirmation", status: "expired", resolvedAt: at(3), payload },
      { id: answeredForDotta, companyId, issueId: dottaTask, kind: "request_confirmation", status: "accepted", resolvedAt: at(4), resolvedByUserId: "scott", payload },
      // An explicit addressee wins over the task's person.
      { id: forRiley, companyId, issueId: scottTask, addresseeUserId: "riley", kind: "request_confirmation", status: "expired", resolvedAt: at(5), payload },
      { id: expiredAssigned, companyId, issueId: assignedTask, kind: "request_confirmation", status: "expired", resolvedAt: at(6), payload },
      { id: transferred, companyId, issueId: agentTask, addresseeUserId: "riley", kind: "request_confirmation", status: "accepted", resolvedAt: at(7), resolvedByUserId: "riley", payload },
      { id: ownerless, companyId, issueId: agentTask, kind: "request_confirmation", status: "expired", resolvedAt: at(8), payload },
    ]);
    // Scott moved Dotta's card to Riley; the receipt names him and her.
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "scott", action: "attention.transferred", entityType: "issue", entityId: agentTask,
      details: { handledForUserId: "dotta", receipt: { outcome: "transferred", sourceKind: "issue_thread_interaction", sourceId: transferred, issueId: agentTask, title: "Moved", actorUserId: "scott", transferredToUserId: "riley" } } });
    const [requestedByDotta, onScottTask, systemApproval] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(approvals).values([
      { id: requestedByDotta, companyId, type: "request_board_approval", status: "rejected", requestedByUserId: "dotta", payload: { title: "Dotta asks" }, decidedByUserId: "scott", decidedAt: at(9) },
      { id: onScottTask, companyId, type: "request_board_approval", status: "approved", requestedByAgentId: agentId, payload: { title: "On Scott's task" }, decidedByUserId: "riley", decidedAt: at(10) },
      { id: systemApproval, companyId, type: "approve_ceo_strategy", status: "approved", payload: { title: "Nobody's" }, decidedAt: at(11) },
    ]);
    await db.insert(issueApprovals).values({ companyId, issueId: scottTask, approvalId: onScottTask });
    const [decisionOnScottTask, decisionWithdrawnByDotta] = [randomUUID(), randomUUID()];
    const decisionBase = { companyId, originAgentId: agentId, originRunId: runId, body: "Choose", options: [{ id: "yes", label: "Yes", effects: [] }], expiresAt: at(0), signedSpec: "test", targetSnapshots: {} };
    await db.insert(decisions).values([
      { ...decisionBase, id: decisionOnScottTask, originIssueId: scottTask, title: "Scott's decision", status: "expired", decidedAt: at(12) },
      { ...decisionBase, id: decisionWithdrawnByDotta, originIssueId: agentTask, title: "Withdrawn by Dotta", status: "cancelled", decidedAt: at(13), decidedByUserId: "dotta" },
    ]);

    const service = decisionHistoryService(db);
    const ids = async (userId: string, extra: Record<string, unknown> = {}) => new Set((await service.list(companyId, {
      actor: { type: "board", userId, ignoreInstanceAdmin: true, authorizingUserId: userId }, userId, limit: 100, ...extra,
    })).items.map((item) => item.sourceId));
    expect(await ids("scott", { scope: "mine" })).toEqual(new Set([answeredOwn, expiredOwn, expiredChild, answeredForDotta, expiredAssigned, transferred,
      requestedByDotta, onScottTask, decisionOnScottTask]));
    // Dotta no longer sees "PHS-1 · Scott: task you created", which Scott answered on his own task.
    expect(await ids("dotta", { scope: "mine" })).toEqual(new Set([answeredForDotta, transferred, requestedByDotta, decisionWithdrawnByDotta]));
    expect(await ids("riley", { scope: "mine" })).toEqual(new Set([forRiley, transferred, onScottTask]));
    // Everyone (and no scope, the API default) is every person's history.
    const everyone = await ids("dotta", { scope: "all" });
    expect(everyone).toEqual(await ids("dotta"));
    expect(everyone.size).toBe(13);
    expect(everyone.has(answeredOwn)).toBe(true);
    // Outcome filters and Handled for me keep working inside each scope.
    expect(await ids("scott", { scope: "mine", outcome: "expired" })).toEqual(new Set([expiredOwn, expiredChild, expiredAssigned, decisionOnScottTask]));
    expect(await ids("dotta", { scope: "mine", outcome: "expired" })).toEqual(new Set());
    expect(await ids("dotta", { scope: "all", outcome: "expired" })).toEqual(new Set([expiredOwn, expiredChild, forRiley, expiredAssigned, ownerless, decisionOnScottTask]));
    expect(await ids("dotta", { scope: "mine", handledForMe: true })).toEqual(new Set([transferred]));
    expect(await ids("dotta", { scope: "mine", outcome: "accepted" })).toEqual(new Set([answeredForDotta, transferred]));
    // One keyset cursor still pages through the scoped sources without gaps.
    const paged: string[] = []; let cursor: string | undefined;
    do {
      const page = await service.list(companyId, { actor: { type: "board", userId: "scott", ignoreInstanceAdmin: true, authorizingUserId: "scott" },
        userId: "scott", scope: "mine", limit: 2, cursor });
      paged.push(...page.items.map((item) => item.sourceId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(paged)).toEqual(await ids("scott", { scope: "mine" }));
    expect(paged).toHaveLength(9);
  });

  it("paginates both sources without losing answered questions; filters before limiting; isolates companies and private tasks", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    const companyId = randomUUID(), otherCompanyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), hiddenId = randomUUID(), otherIssueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values([{ id: companyId, name: "History", issuePrefix: "HIS" }, { id: otherCompanyId, name: "Other", issuePrefix: "OTH" }]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", role: "engineer", adapterType: "codex_local" });
    await db.insert(issues).values([
      { id: issueId, companyId, identifier: "HIS-1", title: "Launch copy" },
      { id: hiddenId, companyId, identifier: "HIS-2", title: "Private launch", visibility: "private", createdByUserId: "somebody-else" },
      { id: otherIssueId, companyId: otherCompanyId, identifier: "OTH-1", title: "Other company" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId });
    const at = new Date("2026-10-26T12:00:00.000Z");
    const copy = randomUUID(), visual = randomUUID(), question = randomUUID();
    await db.insert(issueThreadInteractions).values([
      { id: copy, companyId, issueId, kind: "request_confirmation", status: "accepted", title: "Copy approved", createdByAgentId: agentId, resolvedByUserId: "reviewer", resolvedAt: at, payload: { version: 1, prompt: "Approve?", target: { type: "issue_document", key: "copy", revisionId: randomUUID() } }, result: { version: 1, outcome: "accepted" } },
      { id: question, companyId, issueId, kind: "ask_user_questions", status: "answered", title: "Which channels?", resolvedAt: at, payload: { version: 1, questions: [] }, result: { version: 1, answers: [] } },
      { companyId, issueId: hiddenId, kind: "ask_user_questions", status: "answered", title: "Secret", resolvedAt: at, payload: { version: 1, questions: [] } },
      { companyId: otherCompanyId, issueId: otherIssueId, kind: "ask_user_questions", status: "answered", title: "Other secret", resolvedAt: at, payload: { version: 1, questions: [] } },
    ]);
    await db.insert(decisions).values({ id: visual, companyId, originIssueId: issueId, originAgentId: agentId, originRunId: runId, title: "Visual review", body: "Choose", options: [{ id: "yes", label: "Visual approved", effects: [] }], chosenOptionId: "yes", status: "decided", decidedAt: at, expiresAt: at, decidedByUserId: "reviewer", signedSpec: "test", targetSnapshots: {} });
    // PostgreSQL now() can have more precision than the JSON Date cursor.
    await db.execute(sql`update ${issueThreadInteractions} set resolved_at = '2026-10-26T12:00:00.123456Z'::timestamptz where id = ${copy}`);
    await db.execute(sql`update ${issueThreadInteractions} set resolved_at = '2026-10-26T12:00:00.123789Z'::timestamptz where id = ${question}`);
    const service = decisionHistoryService(db);
    const options = { actor: { type: "board" as const, userId: "reviewer", ignoreInstanceAdmin: true, authorizingUserId: "reviewer" }, userId: "reviewer", limit: 1 };
    const result = [];
    let cursor: string | undefined;
    do {
      const page = await service.list(companyId, { ...options, cursor });
      result.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(result.map((item) => item.sourceId))).toEqual(new Set([copy, visual, question]));
    expect(result).toHaveLength(3);
    expect(result.find((item) => item.sourceId === question)?.label).toBe("Answers recorded");
    const filtered = await service.list(companyId, { ...options, search: "channels", sort: "oldest" });
    expect(filtered.items.map((item) => item.sourceId)).toEqual([question]);
    expect((await service.list(companyId, { ...options, limit: 100, since: "2026-10-26T12:00:00.100Z" })).items).toHaveLength(2);
    expect((await service.list(companyId, { ...options, issueIds: [] })).items).toEqual([]);
    // A visible origin does not grant access to a private Decision-v1 target.
    await db.insert(decisionTargetIssues).values({ companyId, decisionId: visual, issueId: hiddenId });
    const secured = await service.list(companyId, { ...options, limit: 100 });
    expect(secured.items.map((item) => item.sourceId)).not.toContain(visual);
  });

  it("hydrates valid pending-question interactions in one batch and skips unparseable legacy payloads", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), conversationId = randomUUID(), taskId = randomUUID();
    const userId = "owner-user";
    await db.insert(companies).values({ id: companyId, name: "Chat Perf", issuePrefix: "CHP" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Codie", role: "engineer", adapterType: "codex_local" });
    await db.insert(issues).values([
      {
        id: conversationId, companyId, identifier: "CHP-1", title: "Chat with Codie",
        assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: userId,
        conversationState: "waiting", conversationSessionGeneration: 0, status: "in_review", createdByUserId: userId,
      },
      {
        id: taskId, companyId, identifier: "CHP-2", title: "Follow up",
        assigneeAgentId: agentId, createdByUserId: userId, status: "in_progress",
      },
    ]);
    const validId = randomUUID(), legacyId = randomUUID();
    await db.insert(issueThreadInteractions).values([
      {
        id: validId, companyId, issueId: taskId, kind: "ask_user_questions", status: "pending",
        title: "Valid question", createdByAgentId: agentId, addresseeUserId: userId,
        payload: {
          version: 1,
          questions: [{ id: "q1", prompt: "Ship now?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }],
        },
      },
      {
        id: legacyId, companyId, issueId: taskId, kind: "ask_user_questions", status: "pending",
        title: "Legacy question", createdByAgentId: agentId, addresseeUserId: userId,
        payload: { questions: [{ id: "q1", prompt: "Legacy shape without version" }] } as never,
      },
    ]);
    const receipts = conversationDecisionReceiptsService(db);
    const items = await receipts.listPendingQuestions(companyId, conversationId, {
      actor: { type: "board", userId, source: "cloud_tenant", isInstanceAdmin: false },
      userId,
    });
    expect(items.map((item) => item.subject.id)).toEqual(expect.arrayContaining([validId, legacyId]));
    expect(items.find((item) => item.subject.id === validId)?.interaction).toMatchObject({
      id: validId,
      kind: "ask_user_questions",
      title: "Valid question",
    });
    expect(items.find((item) => item.subject.id === legacyId)?.interaction).toBeUndefined();
  });

  it("shows a subtask's question and answer in the chat that handed off its parent, and in no other chat", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), userId = "owner-user";
    const conversationId = randomUUID(), otherConversationId = randomUUID(), taskId = randomUUID();
    const subtaskId = randomUUID(), elsewhereId = randomUUID(), privateId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Subtask questions", issuePrefix: "SUB" });
    await db.insert(agents).values([agentId, otherAgentId].map((id, index) => ({ id, companyId, name: `Agent ${index}`, role: "engineer", adapterType: "codex_local" })));
    const chat = (id: string, agent: string, identifier: string) => ({ id, companyId, identifier, title: "Chat", assigneeAgentId: agent, conversationAgentId: agent,
      conversationUserId: userId, conversationState: "waiting" as const, conversationSessionGeneration: 0, status: "in_review", createdByUserId: userId });
    await db.insert(issues).values([chat(conversationId, agentId, "SUB-1"), chat(otherConversationId, otherAgentId, "SUB-2"),
      { id: taskId, companyId, identifier: "SUB-3", title: "Handed off", assigneeAgentId: agentId, createdByAgentId: agentId, status: "blocked" }]);
    const subtask = { companyId, parentId: taskId, assigneeAgentId: agentId, createdByAgentId: agentId, status: "in_review" };
    await db.insert(issues).values([{ ...subtask, id: subtaskId, identifier: "SUB-4", title: "Subtask" },
      { ...subtask, id: elsewhereId, identifier: "SUB-5", title: "Handed off by the other chat" },
      { ...subtask, id: privateId, identifier: "SUB-6", title: "Private", visibility: "private", createdByUserId: "somebody-else" }]);
    await db.insert(chatTaskHandoffs).values([{ companyId, conversationId, taskId, agentId, sessionGeneration: 0 },
      { companyId, conversationId: otherConversationId, taskId: elsewhereId, agentId: otherAgentId, sessionGeneration: 0 }]);
    const questions = new Map([subtaskId, elsewhereId, privateId].map(issueId => [issueId, randomUUID()]));
    await db.insert(issueThreadInteractions).values([...questions].map(([issueId, id]) => ({ id, companyId, issueId, kind: "ask_user_questions" as const, status: "pending" as const,
      title: "Who is it for?", createdByAgentId: agentId,
      payload: { version: 1 as const, questions: [{ id: "q1", prompt: "Who is it for?", selectionMode: "single" as const, options: [{ id: "a", label: "A" }] }] } })));
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    const receipts = conversationDecisionReceiptsService(db);
    const options = { actor: { type: "board" as const, userId, source: "cloud_tenant" as const, isInstanceAdmin: false }, userId };
    const pending = async (chatId: string) => (await receipts.listPendingQuestions(companyId, chatId, options)).map(item => item.subject.id);
    expect(await pending(conversationId)).toEqual([questions.get(subtaskId)]);
    expect(await pending(otherConversationId)).toEqual([questions.get(elsewhereId)]);

    await db.update(issueThreadInteractions).set({ status: "answered", resolvedByUserId: userId, resolvedAt: new Date(), result: { version: 1, answers: [] } })
      .where(eq(issueThreadInteractions.companyId, companyId));
    expect(await pending(conversationId)).toEqual([]);
    const answered = async (chatId: string) => (await receipts.list(companyId, chatId, options)).items.map(item => item.sourceId);
    expect(await answered(conversationId)).toEqual([questions.get(subtaskId)]);
    expect(await answered(otherConversationId)).toEqual([questions.get(elsewhereId)]);
  });

  it("filters conversation pending-questions in SQL and short-circuits when historical direct tasks have no open questions", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const handoffTaskId = randomUUID();
    const staleGenHandoffTaskId = randomUUID();
    const activeDirectTaskId = randomUUID();
    const userId = "chat-sql-perf-user";
    const actor = { type: "board" as const, userId, source: "cloud_tenant" as const, isInstanceAdmin: false };

    await db.insert(companies).values({ id: companyId, name: "Chat SQL Perf", issuePrefix: "CSP" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Chat Agent", role: "engineer", adapterType: "codex_local" });
    await db.insert(issues).values([
      {
        id: conversationId, companyId, identifier: "CSP-1", title: "Standing chat",
        conversationAgentId: agentId, conversationUserId: userId, conversationState: "waiting",
        conversationSessionGeneration: 1, assigneeAgentId: agentId, createdByUserId: userId, status: "in_review",
      },
      {
        id: handoffTaskId, companyId, identifier: "CSP-2", title: "Current gen handoff",
        assigneeAgentId: agentId, createdByUserId: userId, status: "in_progress",
      },
      {
        id: staleGenHandoffTaskId, companyId, identifier: "CSP-3", title: "Previous gen handoff",
        assigneeAgentId: agentId, createdByUserId: userId, status: "in_progress",
      },
      {
        id: activeDirectTaskId, companyId, identifier: "CSP-4", title: "Direct task",
        assigneeAgentId: agentId, createdByUserId: userId, status: "in_progress",
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: randomUUID(),
        companyId,
        identifier: `CSP-${i + 10}`,
        title: `Historical direct task ${i}`,
        assigneeAgentId: agentId,
        createdByUserId: userId,
        status: "done",
      })),
    ]);
    await db.insert(chatTaskHandoffs).values([
      { companyId, conversationId, taskId: handoffTaskId, agentId, sessionGeneration: 1 },
      { companyId, conversationId, taskId: staleGenHandoffTaskId, agentId, sessionGeneration: 0 },
    ]);

    const connStr = externalUrl ?? temp!.connectionString;
    const planDb = createDb(connStr, { maxConnections: 1 });
    try {
      const receipts = conversationDecisionReceiptsService(planDb);

      // With zero pending questions across 40+ historical direct tasks, listPendingQuestions
      // must drive from the partial-indexed issue_thread_interactions query and short-circuit
      // without scanning handoff/direct task scopes or running attention queries.
      const emptyCall = await captureClientQueries(planDb, () =>
        receipts.listPendingQuestions(companyId, conversationId, { actor, userId }),
      );
      expect(emptyCall.result).toEqual([]);
      expect(
        emptyCall.queries.some(
          (q) =>
            q.query.includes('from "issue_thread_interactions"') &&
            q.query.includes(`"status" = 'pending'`),
        ),
      ).toBe(true);
      expect(emptyCall.queries.some((q) => q.query.includes('from "chat_task_handoffs"'))).toBe(false);
      expect(emptyCall.queries.filter((q) => q.query.includes('from "issues"'))).toHaveLength(1);
      expect(emptyCall.queries.some((q) => q.query.includes('from "inbox_dismissals"'))).toBe(false);

      // Decision receipts after reset with missing boundary fail closed for direct tasks,
      // skip the direct-tasks scan, and prune zero-receipt handoff tasks in SQL without
      // invoking decisionHistoryService.list().
      const postResetHistoryCall = await captureClientQueries(planDb, () =>
        receipts.list(companyId, conversationId, { actor, userId }),
      );
      expect(postResetHistoryCall.result).toEqual({ items: [], nextCursor: null });
      expect(postResetHistoryCall.queries.some((q) => q.query.includes('"conversation_agent_id" is null'))).toBe(false);
      expect(postResetHistoryCall.queries.some((q) => q.query.includes('from "approvals"'))).toBe(false);

      // When a conversation has neither handoffs nor direct history scope, skip decisionHistoryService.list completely.
      const emptyAgentId = randomUUID();
      const emptyConversationId = randomUUID();
      await db.insert(agents).values({ id: emptyAgentId, companyId, name: "Empty Chat Agent", role: "engineer", adapterType: "codex_local" });
      await db.insert(issues).values({
        id: emptyConversationId, companyId, identifier: "CSP-99", title: "Empty reset chat",
        conversationAgentId: emptyAgentId, conversationUserId: userId, conversationState: "waiting",
        conversationSessionGeneration: 2, assigneeAgentId: emptyAgentId, createdByUserId: userId, status: "in_review",
      });
      const emptyHistoryCall = await captureClientQueries(planDb, () =>
        receipts.list(companyId, emptyConversationId, { actor, userId }),
      );
      expect(emptyHistoryCall.result).toEqual({ items: [], nextCursor: null });
      expect(emptyHistoryCall.queries.some((q) => q.query.includes('from "approvals"'))).toBe(false);

      // Now add pending questions on current-gen handoff, a handoff from before the last /new, and direct task.
      const handoffQuestionId = randomUUID();
      const staleGenQuestionId = randomUUID();
      const directQuestionId = randomUUID();
      await db.insert(issueThreadInteractions).values([
        {
          id: handoffQuestionId, companyId, issueId: handoffTaskId, kind: "ask_user_questions", status: "pending",
          title: "Handoff Q", createdByAgentId: agentId, addresseeUserId: userId,
          payload: { version: 1, questions: [{ id: "q1", prompt: "Handoff?", selectionMode: "single", options: [{ id: "y", label: "Yes" }] }] },
        },
        {
          id: staleGenQuestionId, companyId, issueId: staleGenHandoffTaskId, kind: "ask_user_questions", status: "pending",
          title: "Stale Gen Q", createdByAgentId: agentId, addresseeUserId: userId,
          payload: { version: 1, questions: [{ id: "q1", prompt: "Old?", selectionMode: "single", options: [{ id: "y", label: "Yes" }] }] },
        },
        {
          id: directQuestionId, companyId, issueId: activeDirectTaskId, kind: "ask_user_questions", status: "pending",
          title: "Direct Q", createdByAgentId: agentId, addresseeUserId: userId,
          payload: { version: 1, questions: [{ id: "q1", prompt: "Direct?", selectionMode: "single", options: [{ id: "y", label: "Yes" }] }] },
        },
      ]);

      const activeCall = await captureClientQueries(planDb, () =>
        receipts.listPendingQuestions(companyId, conversationId, { actor, userId }),
      );
      expect(new Set(activeCall.result.map((item) => item.subject.id))).toEqual(new Set([handoffQuestionId, staleGenQuestionId, directQuestionId]));
      // Single UNION ALL scope query (1 round-trip combining handoff and direct arms).
      const activeScopeQueries = activeCall.queries.filter((q) => q.query.includes('"chat_task_handoffs"'));
      expect(activeScopeQueries).toHaveLength(1);
      expect(activeScopeQueries[0]!.query.toLowerCase()).toContain("union all");
      // Pending-only interactions must still be pruned by list() (0 resolved receipts).
      const pendingOnlyHistoryCall = await captureClientQueries(planDb, () =>
        receipts.list(companyId, conversationId, { actor, userId }),
      );
      expect(pendingOnlyHistoryCall.result).toEqual({ items: [], nextCursor: null });
      expect(pendingOnlyHistoryCall.queries.some((q) => q.query.includes('from "approvals"'))).toBe(false);

      // Seed resolved receipts across all 3 sources on distinct single-source tasks
      // (interaction-only handoff, approval-only handoff, decision-only post-boundary
      // direct task, plus a separate pre-boundary direct task) so removing any one
      // EXISTS branch in hasResolvedReceiptCondition() fails this test.
      const boundaryCommentId = randomUUID();
      const boundaryAt = new Date("2026-10-06T12:00:00.000Z");
      const beforeBoundaryAt = new Date("2026-10-06T11:55:00.000Z");
      const afterBoundaryAt = new Date("2026-10-06T12:05:00.000Z");
      await db.insert(issueComments).values({
        id: boundaryCommentId, companyId, issueId: conversationId, authorUserId: userId, body: "/new", createdAt: boundaryAt,
      });
      await db.update(issues).set({ conversationBoundaryCommentId: boundaryCommentId }).where(eq(issues.id, conversationId));

      const handoffApprovalTaskId = randomUUID();
      const preBoundaryDirectTaskId = randomUUID();
      await db.insert(issues).values([
        {
          id: handoffApprovalTaskId, companyId, identifier: "CSP-5", title: "Approval-only handoff",
          assigneeAgentId: agentId, createdByUserId: userId, status: "in_progress",
        },
        {
          id: preBoundaryDirectTaskId, companyId, identifier: "CSP-6", title: "Pre-boundary direct task",
          assigneeAgentId: agentId, createdByUserId: userId, status: "done",
        },
      ]);
      await db.insert(chatTaskHandoffs).values({
        companyId, conversationId, taskId: handoffApprovalTaskId, agentId, sessionGeneration: 1,
      });

      const resolvedInteractionId = randomUUID();
      const preBoundaryInteractionId = randomUUID();
      const resolvedDecisionId = randomUUID();
      const resolvedApprovalId = randomUUID();
      const decisionRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: decisionRunId, companyId, agentId, status: "succeeded", invocationSource: "manual",
      });
      await db.insert(issueThreadInteractions).values([
        {
          id: resolvedInteractionId, companyId, issueId: handoffTaskId, kind: "request_confirmation", status: "accepted",
          title: "Resolved handoff confirm", createdByAgentId: agentId, resolvedByUserId: userId, resolvedAt: afterBoundaryAt,
          payload: { version: 1, prompt: "Ship it?" }, result: { version: 1, outcome: "accepted" },
        },
        {
          id: preBoundaryInteractionId, companyId, issueId: preBoundaryDirectTaskId, kind: "request_confirmation", status: "accepted",
          title: "Pre-boundary direct confirm", createdByAgentId: agentId, resolvedByUserId: userId, resolvedAt: beforeBoundaryAt,
          payload: { version: 1, prompt: "Old?" }, result: { version: 1, outcome: "accepted" },
        },
      ]);
      await db.insert(decisions).values({
        id: resolvedDecisionId, companyId, originAgentId: agentId, originIssueId: activeDirectTaskId, originRunId: decisionRunId,
        title: "Post-boundary direct decision", body: "Pick one", options: [{ id: "a", label: "Option A", effects: [] }],
        status: "decided", chosenOptionId: "a", decidedByUserId: userId, decidedAt: afterBoundaryAt,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"), signedSpec: "sig", targetSnapshots: {}, updatedAt: afterBoundaryAt,
      });
      await db.insert(approvals).values({
        id: resolvedApprovalId, companyId, type: "hire_agent", requestedByAgentId: agentId,
        status: "approved", payload: { title: "Handoff approval" }, decidedByUserId: userId, decidedAt: afterBoundaryAt, updatedAt: afterBoundaryAt,
      });
      await db.insert(issueApprovals).values({
        companyId, issueId: handoffApprovalTaskId, approvalId: resolvedApprovalId, linkedByAgentId: agentId,
      });

      const resolvedPage = await receipts.list(companyId, conversationId, { actor, userId });
      expect(new Set(resolvedPage.items.map((item) => item.id))).toEqual(new Set([
        `issue_thread_interaction:${resolvedInteractionId}`,
        `decision:${resolvedDecisionId}`,
        `approval:${resolvedApprovalId}`,
      ]));

      // Seed 300 unrelated company tasks across another agent/user and prove with
      // generic EXPLAIN plans that the combined UNION ALL taskScopes() query stays
      // indexed (no Seq Scan on issues) on both the source() and preauthorized paths.
      const unrelatedAgentId = randomUUID();
      await db.insert(agents).values({
        id: unrelatedAgentId, companyId, name: "Unrelated Agent", role: "engineer", adapterType: "codex_local",
      });
      await db.insert(issues).values(
        Array.from({ length: 300 }, (_, i) => ({
          id: randomUUID(),
          companyId,
          identifier: `CSP-${i + 200}`,
          title: `Unrelated company task ${i}`,
          assigneeAgentId: unrelatedAgentId,
          createdByUserId: `other-user-${i % 10}`,
          status: "done",
        })),
      );
      await planDb.execute(sql`analyze issues`);
      await planDb.execute(sql`analyze chat_task_handoffs`);

      const sourceListCall = await captureClientQueries(planDb, () =>
        receipts.list(companyId, conversationId, { actor, userId }),
      );
      const sourceScopeQuery = sourceListCall.queries.find((q) => q.query.toLowerCase().includes("union all"));
      expect(sourceScopeQuery).toBeDefined();
      expect(sourceScopeQuery!.query).not.toContain("conversation_issue");
      const sourcePlan = (await explainGenericPlan(planDb, sourceScopeQuery!)).join("\n");
      expect(sourcePlan).not.toMatch(/Seq Scan on issues\b/);

      const preauthListCall = await captureClientQueries(planDb, () =>
        receipts.list(companyId, conversationId, {
          actor,
          userId,
          conversation: {
            id: conversationId,
            companyId,
            conversationAgentId: agentId,
            conversationUserId: userId,
            conversationProjectId: null,
            conversationSessionGeneration: 1,
            conversationBoundaryCommentId: boundaryCommentId,
            createdAt: boundaryAt,
          },
        }),
      );
      expect(new Set(preauthListCall.result.items.map((item) => item.id))).toEqual(new Set([
        `issue_thread_interaction:${resolvedInteractionId}`,
        `decision:${resolvedDecisionId}`,
        `approval:${resolvedApprovalId}`,
      ]));
      const preauthScopeQuery = preauthListCall.queries.find((q) => q.query.toLowerCase().includes("union all"));
      expect(preauthScopeQuery).toBeDefined();
      const preauthPlan = (await explainGenericPlan(planDb, preauthScopeQuery!)).join("\n");
      expect(preauthPlan).not.toMatch(/Seq Scan on issues\b/);

      // Passing a stale conversation snapshot (generation 0) while the live DB
      // row is already on generation 1 must still exclude old-generation handoffs.
      const staleSnapshotItems = await receipts.listPendingQuestions(companyId, conversationId, {
        actor,
        userId,
        conversation: {
          id: conversationId,
          companyId,
          conversationAgentId: agentId,
          conversationUserId: userId,
          conversationProjectId: null,
          conversationSessionGeneration: 0,
          conversationBoundaryCommentId: null,
          createdAt: new Date(),
        },
      });
      expect(new Set(staleSnapshotItems.map((item) => item.subject.id))).toEqual(new Set([handoffQuestionId, staleGenQuestionId, directQuestionId]));
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("syncItems skips the write transaction in steady state and still updates when activityAt changes", async () => {
    const companyId = randomUUID();
    const sourceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "RetentionFastPath", issuePrefix: `RF${companyId.slice(0, 4).toUpperCase()}` });
    const retention = decisionRetentionService(db);
    const initialAt = "2026-12-04T12:00:00.000Z";
    const first = await retention.syncItems(companyId, [
      { sourceKind: "issue_thread_interaction", subject: { id: sourceId }, activityAt: initialAt },
    ]);
    const key = `issue_thread_interaction:${sourceId}`;
    const created = first.get(key);
    expect(created).toBeDefined();
    expect(created?.version).toBe(1);

    const txSpy = vi.spyOn(db, "transaction");
    try {
      const steady = await retention.syncItems(companyId, [
        { sourceKind: "issue_thread_interaction", subject: { id: sourceId }, activityAt: initialAt },
      ]);
      expect(txSpy).not.toHaveBeenCalled();
      expect(steady.get(key)).toEqual(created);

      const updatedAt = "2026-12-04T12:05:00.000Z";
      const updated = await retention.syncItems(companyId, [
        { sourceKind: "issue_thread_interaction", subject: { id: sourceId }, activityAt: updatedAt },
      ]);
      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(updated.get(key)?.version).toBe(2);
      expect(updated.get(key)?.sourceActivityAt.toISOString()).toBe(updatedAt);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("paginates cleanly across multi-batch private rows and approval timestamp cutoffs in both sort orders", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const publicIssueId = randomUUID();
    const privateIssueId = randomUUID();
    const viewerId = "history-batch-viewer";
    const otherUserId = "history-batch-other";
    await db.insert(companies).values({ id: companyId, name: "History Batch Privacy", issuePrefix: "HBP" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Batch Agent", role: "engineer", adapterType: "codex_local" });
    await db.insert(issues).values([
      { id: publicIssueId, companyId, identifier: "HBP-1", title: "Public task", createdByUserId: viewerId },
      { id: privateIssueId, companyId, identifier: "HBP-2", title: "Private task", visibility: "private", createdByUserId: otherUserId },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId });

    const base = Date.parse("2026-10-20T12:00:00.000Z");
    const at = (minuteOffset: number) => new Date(base + minuteOffset * 60_000);

    // Seed 4 private interactions newer than 3 readable interactions, 2 private
    // decisions newer than 1 readable decision, and 4 private approvals ahead of
    // 2 readable approvals (one inside and one strictly outside the page-1 cutoff).
    const readableInteractionIds = [randomUUID(), randomUUID(), randomUUID()];
    const readableDecisionId = randomUUID();
    const readableApprovalNewerId = randomUUID();
    const readableApprovalOlderId = randomUUID();
    const privateApprovalIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

    await db.insert(issueThreadInteractions).values([
      ...[20, 19, 18, 17].map((offset) => ({
        companyId, issueId: privateIssueId, kind: "ask_user_questions" as const, status: "answered" as const,
        title: `Private Q ${offset}`, resolvedByUserId: viewerId, resolvedAt: at(offset),
        payload: { version: 1 as const, questions: [] }, result: { version: 1 as const, answers: [] },
      })),
      { id: readableInteractionIds[0]!, companyId, issueId: publicIssueId, kind: "ask_user_questions", status: "answered",
        title: "Public Q 1", resolvedByUserId: viewerId, resolvedAt: at(12), payload: { version: 1 as const, questions: [] }, result: { version: 1 as const, answers: [] } },
      { id: readableInteractionIds[1]!, companyId, issueId: publicIssueId, kind: "ask_user_questions", status: "answered",
        title: "Public Q 2", resolvedByUserId: viewerId, resolvedAt: at(10), payload: { version: 1 as const, questions: [] }, result: { version: 1 as const, answers: [] } },
      { id: readableInteractionIds[2]!, companyId, issueId: publicIssueId, kind: "ask_user_questions", status: "answered",
        title: "Public Q 3", resolvedByUserId: viewerId, resolvedAt: at(6), payload: { version: 1 as const, questions: [] }, result: { version: 1 as const, answers: [] } },
    ]);
    await db.insert(decisions).values([
      ...[16, 15].map((offset) => ({
        companyId, originIssueId: privateIssueId, originAgentId: agentId, originRunId: runId,
        title: `Private D ${offset}`, body: "Choose", options: [{ id: "yes", label: "Yes", effects: [] }],
        chosenOptionId: "yes", status: "decided" as const, decidedAt: at(offset), expiresAt: at(offset),
        decidedByUserId: viewerId, signedSpec: "test", targetSnapshots: {},
      })),
      { id: readableDecisionId, companyId, originIssueId: publicIssueId, originAgentId: agentId, originRunId: runId,
        title: "Public D 1", body: "Choose", options: [{ id: "yes", label: "Yes", effects: [] }],
        chosenOptionId: "yes", status: "decided", decidedAt: at(8), expiresAt: at(8),
        decidedByUserId: viewerId, signedSpec: "test", targetSnapshots: {} },
    ]);
    await db.insert(approvals).values([
      ...privateApprovalIds.map((id, idx) => ({
        id, companyId, type: "request_board_approval", status: "approved",
        requestedByAgentId: agentId, decidedByUserId: viewerId, decidedAt: at(25 - idx),
        payload: { title: `Private A ${idx}`, issueId: privateIssueId },
      })),
      { id: readableApprovalNewerId, companyId, type: "request_board_approval", status: "approved",
        requestedByAgentId: agentId, decidedByUserId: viewerId, decidedAt: at(11),
        payload: { title: "Public A newer", issueId: publicIssueId } },
      { id: readableApprovalOlderId, companyId, type: "request_board_approval", status: "approved",
        requestedByAgentId: agentId, decidedByUserId: viewerId, decidedAt: at(2),
        payload: { title: "Public A older", issueId: publicIssueId } },
    ]);
    await db.insert(issueApprovals).values([
      ...privateApprovalIds.map((approvalId) => ({ companyId, issueId: privateIssueId, approvalId })),
      { companyId, issueId: publicIssueId, approvalId: readableApprovalNewerId },
      { companyId, issueId: publicIssueId, approvalId: readableApprovalOlderId },
    ]);

    const service = decisionHistoryService(db);
    const actor = { type: "board" as const, userId: viewerId, ignoreInstanceAdmin: true, authorizingUserId: viewerId };
    const expectedNewest = [
      readableInteractionIds[0]!,
      readableApprovalNewerId,
      readableInteractionIds[1]!,
      readableDecisionId,
      readableInteractionIds[2]!,
      readableApprovalOlderId,
    ];

    for (const sort of ["newest", "oldest"] as const) {
      const full = await service.list(companyId, { actor, userId: viewerId, scope: "mine", sort, limit: 100 });
      const expected = sort === "newest" ? expectedNewest : [...expectedNewest].reverse();
      expect(full.items.map((item) => item.sourceId), `${sort} full list`).toEqual(expected);

      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await service.list(companyId, { actor, userId: viewerId, scope: "mine", sort, limit: 2, cursor });
        paged.push(...page.items.map((item) => item.sourceId));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(paged, `${sort} cursor-paginated list`).toEqual(expected);
    }
  });

  it("emits Server-Timing phases without raw identifiers on /attention/history and includes handled-for budget receipts", async () => {
    const companyId = randomUUID();
    const policyId = randomUUID();
    const approvalId = randomUUID();
    const incidentId = randomUUID();
    const viewerId = "history-timing-viewer";
    const otherUserId = "history-timing-actor";
    await db.insert(companies).values({
      id: companyId, name: "History Timing Co", issuePrefix: "HTC", budgetOwnerUserId: viewerId,
    });
    await db.insert(budgetPolicies).values({
      id: policyId, companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents",
      windowKind: "calendar_month_utc", amount: 1000, warnPercent: 80, hardStopEnabled: true, notifyEnabled: true, isActive: true,
    });
    await db.insert(approvals).values({
      id: approvalId, companyId, type: "budget_override_required", status: "approved",
      decidedByUserId: otherUserId, decidedAt: new Date("2026-10-25T10:00:00.000Z"),
      payload: { title: "Budget hard stop" },
    });
    await db.insert(budgetIncidents).values({
      id: incidentId, companyId, policyId, scopeType: "company", scopeId: companyId, metric: "billed_cents",
      windowKind: "calendar_month_utc", windowStart: new Date("2026-10-01T00:00:00.000Z"),
      windowEnd: new Date("2026-11-01T00:00:00.000Z"), thresholdType: "hard",
      amountLimit: 1000, amountObserved: 1200, status: "resolved", approvalId,
      resolvedAt: new Date("2026-10-25T10:00:00.000Z"),
    });
    await db.insert(activityLog).values({
      companyId, actorType: "user", actorId: otherUserId, action: "budget.incident_resolved",
      entityType: "budget_incident", entityId: incidentId,
      details: {
        handledForUserId: viewerId,
        receipt: {
          outcome: "limit_raised", sourceKind: "budget_alert", sourceId: incidentId,
          issueId: null, title: "Budget hard stop", actorUserId: otherUserId,
        },
      },
      createdAt: new Date("2026-10-25T10:00:00.000Z"),
    });

    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = {
        type: "board", source: "session", userId: viewerId, companyIds: [companyId], isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", attentionRoutes(db));
    app.use(errorHandler);

    const handledRes = await request(app)
      .get(`/api/companies/${companyId}/attention/history?scope=mine&handledForMe=true&limit=20`)
      .expect(200);
    expect(handledRes.body.items).toHaveLength(1);
    expect(handledRes.body.items[0]).toMatchObject({
      sourceKind: "approval",
      sourceId: approvalId,
      handledForUserId: viewerId,
    });
    const handledTiming = String(handledRes.headers["server-timing"] ?? "");
    expect(handledTiming).toContain("paperclip_attention_history;dur=");
    expect(handledTiming).toContain("history_bootstrap;dur=");
    expect(handledTiming).toContain("history_scope_inputs;dur=");
    expect(handledTiming).toContain("history_approvals;dur=");
    expect(handledTiming).toContain("history_handled_for;dur=");
    expect(handledTiming).not.toContain(companyId);
    expect(handledTiming).not.toContain(viewerId);
    expect(handledTiming).not.toContain(approvalId);

    const mineRes = await request(app)
      .get(`/api/companies/${companyId}/attention/history?scope=mine&limit=20`)
      .expect(200);
    expect(mineRes.body.items.map((item: { sourceId: string }) => item.sourceId)).toContain(approvalId);
    const mineTiming = String(mineRes.headers["server-timing"] ?? "");
    expect(mineTiming).toContain("history_interactions;dur=");
    expect(mineTiming).toContain("history_decisions;dur=");
    expect(mineTiming).toContain("history_approvals;dur=");
  });

  it("uses the UTC millisecond history and active-wake partial indexes under generic prepared plans without full-history sorts", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const altIssueId = randomUUID();
    const blockedId = randomUUID();
    const recoveryActionId = randomUUID();
    const userId = "generic-plan-viewer";
    const baseMs = Date.parse("2025-06-01T12:00:00.000Z");

    await db.insert(companies).values({ id: companyId, name: "Plan Co", issuePrefix: "PLN" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Plan Agent", role: "engineer", status: "active" });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Main task", status: "in_progress", identifier: "PLN-1", createdByUserId: userId, assigneeAgentId: agentId },
      { id: altIssueId, companyId, title: "Alt task", status: "in_progress", identifier: "PLN-2", createdByUserId: userId, assigneeAgentId: agentId },
      { id: blockedId, companyId, title: "Blocked task", status: "blocked", identifier: "PLN-3", createdByUserId: userId, assigneeAgentId: agentId },
    ]);
    await db.$client`
      insert into issues (id, company_id, title, status, priority, identifier, created_by_user_id, assignee_agent_id)
      select gen_random_uuid(), ${companyId}, 'Filler task ' || g, 'in_progress', 'medium', 'PLN-' || (g + 3), ${userId}, ${agentId}
      from generate_series(1, 200) g
    `;
    await db.insert(issueRelations).values({ companyId, issueId, relatedIssueId: blockedId, type: "blocks" });
    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: issueId,
      kind: "resume",
      status: "active",
      ownerType: "agent",
      ownerAgentId: agentId,
      cause: "stalled",
      fingerprint: "generic-plan-fp",
      nextAction: "resume",
    });

    // Seed resolved history (including same-millisecond microsecond ties) + pending rows
    await db.$client`
      with company_issues as (
        select id, row_number() over (order by id) - 1 as idx, count(*) over () as total
        from issues
        where company_id = ${companyId}
      )
      insert into issue_thread_interactions (id, company_id, issue_id, kind, status, title, payload, resolved_at, resolved_by_user_id, created_at, updated_at)
      select
        gen_random_uuid(),
        ${companyId},
        ci.id,
        'ask_user_questions',
        case when g <= 25 then 'pending' else 'answered' end,
        'Interaction ' || g,
        '{}'::jsonb,
        case
          when g <= 25 then null
          when g <= 35 then ${new Date(baseMs).toISOString()}::timestamptz + ((g * 23) || ' microseconds')::interval
          else ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval) + ((g % 999) || ' microseconds')::interval
        end,
        case when g <= 25 then null else ${userId} end,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      from generate_series(1, 2025) g
      join company_issues ci on ci.idx = (g % ci.total)
    `;
    await db.$client`
      insert into approvals (id, company_id, type, status, payload, decided_at, decided_by_user_id, created_at, updated_at)
      select
        gen_random_uuid(),
        ${companyId},
        'hire_agent',
        case when g <= 25 then 'pending' else 'approved' end,
        '{"title":"Approve"}'::jsonb,
        case
          when g <= 25 then null
          when g <= 35 then ${new Date(baseMs).toISOString()}::timestamptz + ((g * 19) || ' microseconds')::interval
          else ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval) + ((g % 999) || ' microseconds')::interval
        end,
        case when g <= 25 then null else ${userId} end,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      from generate_series(1, 2025) g
    `;
    await db.$client`
      insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload, requested_at, created_at, updated_at)
      select
        gen_random_uuid(),
        ${companyId},
        ${agentId},
        'on_demand',
        case when g <= 15 then 'queued' else 'completed' end,
        case
          when g <= 5 then jsonb_build_object('issueId', ${issueId}::text, 'recoveryActionId', ${recoveryActionId}::text)
          when g <= 10 then jsonb_build_object('issueId', ${issueId}::text)
          when g <= 15 then jsonb_build_object('taskId', ${altIssueId}::text)
          when g <= 1015 then '{}'::jsonb
          else jsonb_build_object('issueId', gen_random_uuid()::text, 'recoveryActionId', gen_random_uuid()::text)
        end,
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval),
        ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
      from generate_series(1, 3015) g
    `;
    await db.$client`analyze issues, issue_thread_interactions, approvals, agent_wakeup_requests`;

    const connStr = externalUrl ?? temp!.connectionString;
    const planDb = createDb(connStr, { maxConnections: 1 });
    try {
      const captureCalls = <T>(fn: () => Promise<T>) => captureClientQueries(planDb, fn);
      const explainGeneric = (captured: Parameters<typeof explainGenericPlan>[1]) => explainGenericPlan(planDb, captured);

      const actor = { type: "board" as const, userId, source: "local_implicit" as const, isInstanceAdmin: true, companyIds: [companyId] };
      const historySvc = decisionHistoryService(planDb);

      const newest = await captureCalls(() => historySvc.list(companyId, { actor, userId, scope: "all", limit: 10, sort: "newest" }));
      expect(newest.result.items).toHaveLength(10);
      expect(newest.result.nextCursor).toBeTruthy();

      const cursorPage = await captureCalls(() =>
        historySvc.list(companyId, { actor, userId, scope: "all", limit: 10, sort: "newest", cursor: newest.result.nextCursor! }),
      );
      expect(cursorPage.result.items).toHaveLength(10);
      expect(new Set([...newest.result.items, ...cursorPage.result.items].map((i) => i.id)).size).toBe(20);

      const oldest = await captureCalls(() => historySvc.list(companyId, { actor, userId, scope: "all", limit: 10, sort: "oldest" }));
      expect(oldest.result.items).toHaveLength(10);

      const sincePage = await captureCalls(() =>
        historySvc.list(companyId, {
          actor,
          userId,
          scope: "all",
          limit: 10,
          sort: "newest",
          since: new Date(baseMs - 60_000).toISOString(),
        }),
      );
      expect(sincePage.result.items).toHaveLength(10);

      for (const [label, queries] of [
        ["newest", newest.queries],
        ["cursor", cursorPage.queries],
        ["oldest", oldest.queries],
        ["since", sincePage.queries],
      ] as const) {
        const interactionQuery = queries.find((q) => q.query.includes('from "issue_thread_interactions"'));
        expect(interactionQuery, `${label} interaction query`).toBeDefined();
        const interactionNodes = await explainGeneric(interactionQuery!);
        expect(interactionNodes.some((n) => n.index === "issue_thread_interactions_company_resolved_at_idx"), `${label} interaction index`).toBe(true);
        expect(interactionNodes.filter((n) => n.type === "Sort" || n.type === "Incremental Sort"), `${label} interaction sorts`).toEqual([]);

        const approvalQuery = queries.find((q) => q.query.includes('from "approvals"'));
        expect(approvalQuery, `${label} approval query`).toBeDefined();
        const approvalNodes = await explainGeneric(approvalQuery!);
        expect(approvalNodes.some((n) => n.index === "approvals_company_history_resolved_idx"), `${label} approval index`).toBe(true);
        const approvalMainSorts = approvalNodes.filter(
          (n) => (n.type === "Sort" || n.type === "Incremental Sort") && !n.sortKey?.every((k) => k.includes("first_link")),
        );
        expect(approvalMainSorts, `${label} approval main sorts`).toEqual([]);
      }

      const pendingHandoff = {
        state: "required" as const,
        required: true,
        hasLiveContinuation: false,
        sourceRunId: null,
        correctiveRunId: null,
        assigneeAgentId: agentId,
        detectedProgressSummary: null,
        createdAt: new Date(baseMs).toISOString(),
      };
      // Seed historical runs (to ensure generic plans do not scan historical context_snapshot rows)
      // and live runs (both issueId and fallback taskId), plus multiple handoff transitions per issue.
      const liveIssueRunId = randomUUID();
      const liveTaskFallbackRunId = randomUUID();
      const decoyCompanyId = randomUUID();
      await db.insert(companies).values({ id: decoyCompanyId, name: "Handoff decoy", issuePrefix: `D${decoyCompanyId.slice(0, 6)}` });
      await db.$client`
        insert into heartbeat_runs (id, company_id, agent_id, status, context_snapshot, created_at)
        select
          gen_random_uuid(),
          ${companyId},
          ${agentId},
          'succeeded',
          jsonb_build_object('issueId', case when g % 2 = 0 then ${issueId}::text else ${altIssueId}::text end),
          ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' minutes')::interval)
        from generate_series(1, 200) g
      `;
      await db.insert(heartbeatRuns).values([
        { id: liveIssueRunId, companyId, agentId, status: "running", contextSnapshot: { issueId } },
        { id: liveTaskFallbackRunId, companyId, agentId, status: "scheduled_retry", contextSnapshot: { taskId: altIssueId } },
        { id: randomUUID(), companyId, agentId, status: "queued", contextSnapshot: null },
        { id: randomUUID(), companyId, agentId, status: "queued", contextSnapshot: ["non-object"] as unknown as Record<string, unknown> },
      ]);
      const handoffOlderId = randomUUID();
      const handoffLatestId = randomUUID();
      const handoffTieLoId = "00000000-0000-0000-0000-000000000001";
      const handoffTieHiId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
      const tieAt = new Date(baseMs + 5_000);
      await db.insert(activityLog).values([
        { id: handoffOlderId, companyId, actorType: "system", actorId: "heartbeat", action: "issue.successful_run_handoff_required", entityType: "issue", entityId: issueId, createdAt: new Date(baseMs) },
        { id: handoffLatestId, companyId, actorType: "system", actorId: "heartbeat", action: "issue.successful_run_handoff_resolved", entityType: "issue", entityId: issueId, createdAt: new Date(baseMs + 1_000) },
        { id: handoffTieLoId, companyId, actorType: "system", actorId: "heartbeat", action: "issue.successful_run_handoff_required", entityType: "issue", entityId: altIssueId, createdAt: tieAt },
        { id: handoffTieHiId, companyId, actorType: "system", actorId: "heartbeat", action: "issue.successful_run_handoff_escalated", entityType: "issue", entityId: altIssueId, createdAt: tieAt },
        { id: randomUUID(), companyId, actorType: "system", actorId: "heartbeat", action: "issue.updated", entityType: "issue", entityId: issueId, createdAt: new Date(baseMs + 2_000) },
        { id: randomUUID(), companyId: decoyCompanyId, actorType: "system", actorId: "heartbeat", action: "issue.successful_run_handoff_required", entityType: "issue", entityId: issueId, createdAt: new Date(baseMs + 9_000) },
      ]);
      await db.$client`
        insert into activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, created_at)
        select
          gen_random_uuid(),
          ${companyId},
          'system',
          'heartbeat',
          case when g % 3 = 0 then 'heartbeat_run.started' else 'issue.updated' end,
          case when g % 3 = 0 then 'heartbeat_run' else 'issue' end,
          case when g % 2 = 0 then ${issueId}::text else ${altIssueId}::text end,
          ${new Date(baseMs).toISOString()}::timestamptz - ((g || ' seconds')::interval)
        from generate_series(1, 1500) g
      `;
      await db.$client`analyze heartbeat_runs, activity_log`;

      const latestActivity = await captureCalls(() =>
        selectLatestSuccessfulRunHandoffActivityRows(planDb, companyId, [issueId, altIssueId, issueId]),
      );
      expect(latestActivity.result).toHaveLength(2);
      const byEntity = new Map(latestActivity.result.map((row) => [row.entityId, row]));
      expect(byEntity.get(issueId)?.action).toBe("issue.successful_run_handoff_resolved");
      expect(byEntity.get(altIssueId)?.action).toBe("issue.successful_run_handoff_escalated");
      const activityQuery = latestActivity.queries.find((q) => q.query.includes('from "activity_log"'));
      expect(activityQuery).toBeDefined();
      expect(activityQuery!.query).toContain("distinct on");
      expect(activityQuery!.query).toContain("'issue.successful_run_handoff_required'");
      const activityNodes = await explainGeneric(activityQuery!);
      expect(
        activityNodes.some((n) => n.index === "activity_log_company_issue_handoff_idx"),
        `activityNodes: ${JSON.stringify(activityNodes)}`,
      ).toBe(true);
      expect(activityNodes.filter((n) => n.type === "Sort" || n.type === "Incremental Sort")).toEqual([]);
      expect(activityNodes.some((n) => n.type === "Seq Scan" && n.relation === "activity_log")).toBe(false);

      const handoff = await captureCalls(() =>
        hydrateSuccessfulRunHandoffLiveness(
          planDb,
          companyId,
          new Map([
            [issueId, pendingHandoff],
            [altIssueId, pendingHandoff],
          ]),
        ),
      );
      expect(handoff.result.get(issueId)).toMatchObject({ hasLiveContinuation: true, liveRunId: liveIssueRunId });
      expect(handoff.result.get(altIssueId)).toMatchObject({ hasLiveContinuation: true, liveRunId: liveTaskFallbackRunId });
      const handoffRunQuery = handoff.queries.find((q) => q.query.includes('from "heartbeat_runs"'));
      expect(handoffRunQuery).toBeDefined();
      const handoffRunNodes = await explainGeneric(handoffRunQuery!);
      expect(
        handoffRunNodes.some((n) => n.index === "heartbeat_runs_company_live_ctx_issue_idx"),
        `handoffRunNodes: ${JSON.stringify(handoffRunNodes)}`,
      ).toBe(true);
      expect(handoffRunNodes.some((n) => n.index === "heartbeat_runs_company_ctx_issue_created_idx")).toBe(false);
      expect(handoffRunNodes.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_runs")).toBe(false);
      const handoffWakeQuery = handoff.queries.find((q) => q.query.includes('from "agent_wakeup_requests"'));
      expect(handoffWakeQuery).toBeDefined();
      const handoffWakeNodes = await explainGeneric(handoffWakeQuery!);
      expect(handoffWakeNodes.some((n) => n.index === "agent_wakeup_requests_company_active_issue_idx")).toBe(true);
      expect(handoffWakeNodes.some((n) => n.type === "Seq Scan" && n.relation === "agent_wakeup_requests")).toBe(false);

      const blockerList = await captureCalls(() =>
        issueService(planDb).list(companyId, {
          issueIds: [blockedId, issueId],
          includeBlockedBy: true,
          includeBlockedInboxAttention: true,
        }),
      );
      const recoveryWakeQuery = blockerList.queries.find(
        (q) => q.query.includes('from "agent_wakeup_requests"') && q.query.includes("recoveryActionId"),
      );
      expect(recoveryWakeQuery).toBeDefined();
      const recoveryWakeNodes = await explainGeneric(recoveryWakeQuery!);
      expect(recoveryWakeNodes.some((n) => n.index === "agent_wakeup_requests_company_active_recovery_action_idx")).toBe(true);
      expect(recoveryWakeNodes.some((n) => n.type === "Seq Scan" && n.relation === "agent_wakeup_requests")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
