import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@paperclipai/db/schema/index";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  agentRuntimeState,
  heartbeatRunEvents,
  heartbeatRuns,
  approvals,
  companies,
  companyMemberships,
  createDb,
  decisionQueueItems,
  decisionQueues,
  decisionRetention,
  decisionTrainingExamples,
  decisionTriage,
  documents,
  executionWorkspaces,
  issueApprovals,
  issueComments,
  issueDocuments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import type { AttentionAudience, AttentionFeedView, AttentionItem, RequestConfirmationToolActionPayload } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  attentionChangeFingerprint,
  attentionService,
  dismissalCoversChange,
  escalateStaleAudience,
  resolveAttentionStale,
} from "../services/attention.js";
import { expirePendingInteractionsOnClosedIssues } from "../services/closed-issue-interaction-sweep.js";
import { decisionRetentionService } from "../services/decision-retention.js";
import { planDocumentMap } from "../services/attention-feed-presentation.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { inboxDismissalService } from "../services/inbox-dismissals.js";
import { attachProviderRetryChains, attentionRunHistory, attentionRunHistoryQuery } from "../services/attention-provider-limits.js";
import { pendingUserRequestRowCondition } from "../services/issue-participation.js";

const googleReviewIds = vi.hoisted(() => new Set<string>());
vi.mock("../services/tool-access/connections/google-content-retention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/tool-access/connections/google-content-retention.js")>();
  return {
    ...actual,
    interactionsCarryingGoogleWorkspaceAction: async (...args: Parameters<typeof actual.interactionsCarryingGoogleWorkspaceAction>) => {
      const found = await actual.interactionsCarryingGoogleWorkspaceAction(...args);
      for (const id of args[2]) if (googleReviewIds.has(id)) found.add(id);
      return found;
    },
  };
});

const TOOL_ACTION = {
  version: 1,
  actionRequestId: "tool-approval",
  invocationId: "invocation",
  toolName: "calendar.create_event",
  toolDisplayName: "Create event",
  connectionId: null,
  applicationId: "google-calendar",
  appDisplayName: "Google Calendar",
  risk: "write",
  previewMarkdown: "Create the calendar event.",
  argumentsSummaryJson: "{}",
  argumentsHash: "fixture-arguments",
  expiresAt: null,
} satisfies RequestConfirmationToolActionPayload;

const DAY = 86_400_000;
const SCOTT = "scott";
const DOTTA = "dotta";
const POOL: AttentionAudience = { kind: "pool", userId: null, reason: "none" };
const FOR_SCOTT: AttentionAudience = { kind: "user", userId: SCOTT, reason: "addressee" };

// PAP-749 task 2a: the pure stale, escalation and fingerprint rules.
describe("attention stale and change rules (PAP-749 task 2a)", () => {
  const now = Date.parse("2026-10-29T12:00:00.000Z");
  const ago = (days: number) => new Date(now - days * DAY);
  const stale = (input: Partial<Parameters<typeof resolveAttentionStale>[0]>) => resolveAttentionStale({
    sourceKind: "issue_thread_interaction",
    issueStatus: "in_progress",
    since: ago(1),
    createdAt: ago(1),
    audience: FOR_SCOTT,
    now,
    ...input,
  });

  it("applies the closed-task, decision, 30-day and 7-day rules in order", () => {
    expect(stale({})).toBeNull();
    expect(stale({ issueStatus: "done" })).toEqual({ reason: "issue_closed" });
    expect(stale({ issueStatus: "cancelled", since: ago(60) })).toEqual({ reason: "issue_closed" });
    expect(stale({ since: ago(29) })).toBeNull();
    expect(stale({ since: ago(30) })).toEqual({ reason: "aged" });
    // The clock is the last important change, not the creation date.
    expect(stale({ createdAt: ago(60), since: ago(2) })).toBeNull();
    expect(stale({ audience: POOL, since: ago(6) })).toBeNull();
    expect(stale({ audience: POOL, since: ago(7) })).toEqual({ reason: "unowned" });
    expect(stale({ audience: POOL, since: ago(31) })).toEqual({ reason: "aged" });
    // 7-day decision window: 85% gone is stale, 50% is not.
    const decision = { sourceKind: "decision" as const, createdAt: ago(6), expiresAt: new Date(now + DAY) };
    expect(stale({ ...decision, createdAt: ago(5.95), since: ago(5.95) })).toEqual({ reason: "decision_expiring" });
    expect(stale({ ...decision, createdAt: ago(3.5), since: ago(3.5), expiresAt: new Date(now + 3.5 * DAY) })).toBeNull();
  });

  it("escalates an old Unassigned card to Company and an old required card to the owner or Company", () => {
    expect(escalateStaleAudience({ audience: POOL, since: ago(6), required: false, now })).toEqual(POOL);
    expect(escalateStaleAudience({ audience: POOL, since: ago(8), required: false, now }))
      .toEqual({ kind: "company", userId: null, reason: "none" });
    // A non-required card keeps its person; only required gates escalate.
    expect(escalateStaleAudience({ audience: FOR_SCOTT, since: ago(45), required: false, now })).toEqual(FOR_SCOTT);
    expect(escalateStaleAudience({ audience: FOR_SCOTT, since: ago(29), required: true, now })).toEqual(FOR_SCOTT);
    expect(escalateStaleAudience({ audience: FOR_SCOTT, since: ago(31), required: true, now }))
      .toEqual({ kind: "company", userId: null, reason: "none" });
    expect(escalateStaleAudience({
      audience: FOR_SCOTT, since: ago(31), required: true, now,
      companyConfig: { defaultDecisionOwnerUserId: DOTTA },
    })).toEqual({ kind: "user", userId: DOTTA, reason: "escalation_owner" });
    const company = { kind: "company" as const, userId: null, reason: "none" as const };
    expect(escalateStaleAudience({ audience: company, since: ago(90), required: true, now })).toEqual(company);
  });

  it("returns a hidden card only when its content changes or it comes to the viewer", () => {
    const content = { kind: "request_confirmation", payload: { prompt: "Ship?" } };
    const mine = attentionChangeFingerprint({ sourceKind: "issue_thread_interaction", content, forViewer: true });
    const other = attentionChangeFingerprint({ sourceKind: "issue_thread_interaction", content, forViewer: false });
    const edited = attentionChangeFingerprint({
      sourceKind: "issue_thread_interaction",
      content: { ...content, payload: { prompt: "Ship today?" } },
      forViewer: true,
    });
    // Key order does not matter; the hash is over canonical JSON.
    expect(attentionChangeFingerprint({
      sourceKind: "issue_thread_interaction",
      content: { payload: { prompt: "Ship?" }, kind: "request_confirmation" },
      forViewer: true,
    })).toBe(mine);

    expect(dismissalCoversChange(null, mine)).toBeNull();
    expect(dismissalCoversChange(mine, mine)).toBe(true);
    expect(dismissalCoversChange(mine, edited)).toBe(false);
    // The card comes to you again: hidden while it was someone else's.
    expect(dismissalCoversChange(other, mine)).toBe(false);
    // A hand-off away from you is an assignee change, not a reason to return.
    expect(dismissalCoversChange(mine, other)).toBe(true);
  });
});

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres attention current-card tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("attention current cards (PAP-749 task 2a)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-attention-current-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  });

  afterEach(async () => {
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedCompany(prefix = "CUR") {
    const companyId = randomUUID();
    const workerId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `${prefix} Co`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: workerId, companyId, name: "Worker", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    return { companyId, workerId };
  }

  let issueSeq = 0;
  async function insertIssue(input: {
    companyId: string;
    status?: string;
    createdByUserId?: string | null;
    createdByAgentId?: string | null;
    assigneeAgentId?: string | null;
    executionWorkspaceId?: string | null;
  }) {
    const id = randomUUID();
    issueSeq += 1;
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      identifier: `${issueSeq}`,
      title: `Issue ${issueSeq}`,
      status: input.status ?? "in_progress",
      priority: "medium",
      assigneeAgentId: input.assigneeAgentId ?? null,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      createdByUserId: input.createdByUserId ?? null,
      createdByAgentId: input.createdByAgentId ?? null,
      originKind: input.createdByAgentId ? "task_watchdog" : "manual",
      originFingerprint: `cur-${issueSeq}`,
    });
    return id;
  }

  async function insertInteraction(input: {
    companyId: string;
    issueId: string;
    workerId: string;
    kind?: string;
    addresseeUserId?: string | null;
    sourceRunId?: string | null;
    payload?: typeof issueThreadInteractions.$inferInsert.payload;
    ageDays?: number;
    dismissedAt?: Date | null;
  }) {
    const id = randomUUID();
    const at = new Date(Date.now() - (input.ageDays ?? 0) * DAY);
    await db.insert(issueThreadInteractions).values({
      id,
      companyId: input.companyId,
      issueId: input.issueId,
      kind: input.kind ?? "request_confirmation",
      status: "pending",
      title: "Approve the plan",
      createdByAgentId: input.workerId,
      addresseeUserId: input.addresseeUserId ?? null,
      sourceRunId: input.sourceRunId ?? null,
      payload: input.payload ?? { version: 1, prompt: "Approve this plan?" },
      dismissedAt: input.dismissedAt ?? null,
      createdAt: at,
      updatedAt: at,
    });
    return id;
  }

  async function list(companyId: string, userId: string, view?: AttentionFeedView) {
    return (await attentionService(db).list(companyId, { userId, view })).items;
  }

  it.each(["done", "cancelled"])("keeps unresolved ownership recovery visible when a task is %s", async (status) => {
    const { companyId } = await seedCompany();
    const task = await insertIssue({ companyId, status, createdByUserId: SCOTT });
    const limitedTask = await insertIssue({ companyId, status, createdByUserId: SCOTT });
    const [ownership] = await db.insert(issueRecoveryActions).values([
      { companyId, sourceIssueId: task, kind: "active_run_watchdog", ownerType: "board",
        cause: "ownership_owner_unprovable", fingerprint: "owner", nextAction: "Confirm the previous server stopped." },
      { companyId, sourceIssueId: limitedTask, kind: "active_run_watchdog", ownerType: "board",
        cause: "native_provider_usage_limit", fingerprint: "limit", nextAction: "Retry after restoring capacity." },
    ]).returning();
    const cards = (await list(companyId, SCOTT, "company")).filter(item => item.sourceKind === "recovery_action");
    expect(cards.map(item => item.subject.id)).toEqual([ownership!.id]);
    const summary = await attentionService(db).summary(companyId, { userId: SCOTT });
    expect(summary.countsBySourceKind.recovery_action).toBe(1);
  });

  it("clears an agent's last provider error when the task finishes without another run", async () => {
    const { companyId, workerId } = await seedCompany();
    const issueId = await insertIssue({ companyId });
    const error = "Provider usage limit reached";
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: workerId, issueId, scopeKind: "issue",
      error, errorCode: "native_provider_usage_limit", status: "failed" }).returning();
    await db.insert(agentRuntimeState).values({ agentId: workerId, companyId, lastRunId: run!.id, lastError: error, adapterType: "process" });
    await db.update(agents).set({ status: "error", errorReason: error }).where(eq(agents.id, workerId));
    const errors = async () => (await list(companyId, SCOTT, "company")).filter(item => item.sourceKind === "agent_error_alert");
    expect(await errors()).toHaveLength(1);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
    expect(await errors()).toHaveLength(0);
    await db.update(agents).set({ errorReason: "Different failure" }).where(eq(agents.id, workerId));
    expect(await errors()).toHaveLength(1);
  });

  it("keeps unverified quota retries task-scoped through archive, exhaustion, and recovery", async () => {
    const { companyId, workerId } = await seedCompany();
    const makeTask = () => insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const [first, second, third] = await Promise.all([makeTask(), makeTask(), makeTask()]);
    const due = new Date(Date.now() + 60_000);
    const base = { companyId, agentId: workerId, scopeKind: "issue" } as const;
    async function start(issueId: string) {
      const [run] = await db.insert(heartbeatRuns).values({ ...base, issueId, status: "failed",
        errorCode: "native_provider_usage_limit" }).returning();
      return queue(issueId, run!.id);
    }
    async function queue(issueId: string, parent: string) {
      const [retry] = await db.insert(heartbeatRuns).values({ ...base, issueId, status: "scheduled_retry",
        retryOfRunId: parent, scheduledRetryAt: due }).returning();
      return retry!.id;
    }
    let retry = await start(first);
    const secondRetry = await start(second);
    await start(third);
    const cards = async (view: AttentionFeedView) => (await list(companyId, SCOTT, view)).filter(item => item.providerLimit);
    const waiting = await cards("waiting");
    expect(waiting).toHaveLength(3);
    expect(new Set(waiting.map(item => item.dismissalKey)).size).toBe(3);
    const original = waiting.find(item => item.relatedIssue?.id === first)!;
    expect(original.providerLimit).toMatchObject({ grouping: "retry_chain", attempts: 1, resetAt: null,
      retryAt: due.toISOString(), state: "scheduled" });
    await inboxDismissalService(db).dismiss(companyId, SCOTT, original.dismissalKey, new Date(), original.changeFingerprint);

    for (let count = 2; count <= 4; count++) {
      await db.update(heartbeatRuns).set({ status: "failed", errorCode: "native_provider_usage_limit" }).where(eq(heartbeatRuns.id, retry));
      retry = await queue(first, retry);
    }
    expect((await cards("waiting")).map(item => item.relatedIssue?.id).sort()).toEqual([second, third].sort());
    const archived = await cards("archived");
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({ dismissalKey: original.dismissalKey, providerLimit: { attempts: 4 } });

    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "native_provider_usage_limit" }).where(eq(heartbeatRuns.id, retry));
    await db.insert(heartbeatRunEvents).values({ companyId, agentId: workerId, runId: retry, seq: 1,
      eventType: "lifecycle", message: "Bounded retry exhausted" });
    const manual = await cards("mine");
    expect(manual).toHaveLength(1);
    expect(manual[0]).toMatchObject({ relatedIssue: { id: first }, providerLimit: { attempts: 5, state: "needs_retry" } });
    expect(await cards("archived")).toHaveLength(0);
    expect(await cards("waiting")).toHaveLength(2);

    await db.update(heartbeatRuns).set({ status: "queued", scheduledRetryAt: null }).where(eq(heartbeatRuns.id, secondRetry));
    const queued = (await cards("waiting")).find(item => item.relatedIssue?.id === second);
    expect(queued?.providerLimit).toMatchObject({ attempts: 1, state: "retry_requested", resetAt: null });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, secondRetry));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, first));
    expect((await cards("waiting")).map(item => item.relatedIssue?.id)).toEqual([third]);
    expect(await cards("mine")).toHaveLength(0);
  });

  it("honors an older per-run archive without folding unrelated retries on the same task", async () => {
    const { companyId, workerId } = await seedCompany();
    const task = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const other = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const base = { companyId, agentId: workerId, scopeKind: "issue" } as const;
    async function failed(issueId: string, parent: string | null, code = "provider_limit_wait") {
      const [run] = await db.insert(heartbeatRuns).values({ ...base, issueId, retryOfRunId: parent,
        status: "failed", errorCode: code }).returning();
      return run!.id;
    }
    const otherRoot = await failed(other, null);
    const root = await failed(task, otherRoot); // A cross-task pointer cannot establish a shared chain.
    const middle = await failed(task, root);
    const transient = await failed(task, middle, "transient_error");
    const tip = await failed(task, transient);
    const separate = await failed(task, null);
    for (const parent of [tip, separate]) {
      await db.insert(heartbeatRuns).values({ ...base, issueId: task, retryOfRunId: parent,
        status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 60_000) });
    }
    const waiting = await list(companyId, SCOTT, "waiting");
    const before = waiting.find(item => item.providerLimit?.runId === tip)!;
    expect(before.providerLimit?.attempts).toBe(3);
    const oldEpisode = createHash("sha256").update(middle).digest("hex");
    const oldKey = before.dismissalKey.replace(before.providerLimit!.episode, oldEpisode);
    await inboxDismissalService(db).dismiss(companyId, SCOTT, oldKey, new Date(), before.changeFingerprint);
    expect((await list(companyId, SCOTT, "archived")).map(item => item.dismissalKey)).toEqual([oldKey]);
    expect((await list(companyId, SCOTT, "waiting")).map(item => item.providerLimit?.runId)).toEqual([separate]);
  });

  it("keeps a native retry linked to an archived provider limit through its saved retry request", async () => {
    const { companyId, workerId } = await seedCompany();
    const issueId = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const [initialRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId: workerId, issueId, scopeKind: "issue", runtimeMode: "native",
      status: "failed", errorCode: "native_provider_usage_limit",
    }).returning();
    const evidence = { runId: initialRun!.id, providerLimitAutomatic: true, providerLimitEstimated: true };
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", ownerType: "board",
      cause: "native_provider_usage_limit", fingerprint: "limit", nextAction: "Retry when capacity returns.", evidence,
    }).returning();
    const [original] = await list(companyId, SCOTT, "waiting");
    expect(original?.providerLimit).toMatchObject({ grouping: "retry_chain", attempts: 1 });
    await inboxDismissalService(db).dismiss(companyId, SCOTT, original!.dismissalKey, new Date(), original!.changeFingerprint);

    const requestId = randomUUID();
    const [retry] = await db.insert(heartbeatRuns).values({
      companyId, agentId: workerId, issueId, scopeKind: "issue", runtimeMode: "native",
      status: "failed", errorCode: "native_provider_usage_limit",
      contextSnapshot: { issueId, previousRunId: initialRun!.id, taskRetryRequestId: requestId },
    }).returning();
    const taskRetry = {
      schema: "paperclip.task-retry.v1", generationId: requestId, sourceRunId: initialRun!.id,
      actorId: SCOTT, strategy: "evaluate", initiatedBy: "provider_limit_reset",
    };
    await db.insert(agentWakeupRequests).values({
      id: requestId, companyId, agentId: workerId, source: "on_demand", reason: "task_retry",
      requestedByActorType: "user", requestedByActorId: SCOTT, runId: retry!.id,
      payload: { issueId, taskRetry },
    });
    await db.update(issueRecoveryActions).set({ evidence: { ...evidence, runId: retry!.id } })
      .where(eq(issueRecoveryActions.id, hold!.id));
    expect(await list(companyId, SCOTT, "waiting")).toHaveLength(0);
    expect(await list(companyId, SCOTT, "archived")).toEqual([expect.objectContaining({
      dismissalKey: original!.dismissalKey,
      providerLimit: expect.objectContaining({ attempts: 2, runId: retry!.id }),
    })]);

    await db.update(agentWakeupRequests).set({ payload: { issueId: randomUUID(), taskRetry } })
      .where(eq(agentWakeupRequests.id, requestId));
    expect(await list(companyId, SCOTT, "archived")).toHaveLength(0);
    expect(await list(companyId, SCOTT, "waiting")).toEqual([expect.objectContaining({
      providerLimit: expect.objectContaining({ attempts: 1, runId: retry!.id }),
    })]);
  });

  it("uses indexed history pages and recovery probes as unrelated runs accumulate", async () => {
    const { companyId, workerId } = await seedCompany();
    const task = await insertIssue({ companyId, createdByUserId: SCOTT });
    const unrelated = await insertIssue({ companyId, createdByUserId: SCOTT });
    await db.execute(sql`
      insert into ${heartbeatRuns} (company_id, agent_id, issue_id, scope_kind, status, created_at)
      select ${companyId}::uuid, ${workerId}::uuid, ${unrelated}::uuid, 'issue', 'succeeded',
        now() - n * interval '1 second'
      from generate_series(1, 5000) n
    `);
    await db.execute(sql`
      insert into ${heartbeatRuns} (company_id, agent_id, issue_id, scope_kind, status, created_at)
      select ${companyId}::uuid, ${workerId}::uuid, ${task}::uuid, 'issue', 'failed',
        now() - interval '1 day' - n * interval '1 microsecond'
      from generate_series(1, 101) n
    `);
    await db.insert(heartbeatRuns).values({
      companyId, agentId: workerId, scopeKind: "issue", status: "succeeded", contextSnapshot: { taskId: task },
    });
    await db.execute(sql`analyze ${heartbeatRuns}`);

    const allowed = sql`true`;
    const first = await attentionRunHistory(db, companyId, allowed);
    expect(first).toHaveLength(100);
    expect(new Set(first.map(row => row.outcome))).toEqual(new Set(["Work resumed"]));
    const before = { at: first.at(-1)!.recordedAt, id: first.at(-1)!.runId };
    const second = await attentionRunHistory(db, companyId, allowed, before);
    expect(second).toEqual([expect.objectContaining({ taskId: task, outcome: "Work resumed" })]);
    expect(first.some(row => row.runId === second[0]?.runId)).toBe(false);

    const query = attentionRunHistoryQuery(db, companyId, allowed, before);
    const plan = JSON.stringify(await db.execute(sql`explain (format json) ${query}`));
    expect(plan).toContain("heartbeat_runs_attention_history_idx");
    expect(plan).toContain("heartbeat_runs_attention_resumed_idx");
  });

  function find(items: AttentionItem[], sourceId: string) {
    return items.find((item) => item.subject.id === sourceId) ?? null;
  }

  it("lists only current interactions, with the same active-request predicate as Mine", async () => {
    const { companyId, workerId } = await seedCompany();
    const task = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });

    const current = await insertInteraction({ companyId, issueId: task, workerId, addresseeUserId: SCOTT });
    // A person deferred an ordinary request: it leaves the required list.
    const deferred = await insertInteraction({
      companyId, issueId: task, workerId, addresseeUserId: SCOTT, kind: "request_checkbox_confirmation",
      payload: { version: 1, prompt: "Pick some", options: [{ id: "a", label: "A" }] },
      dismissedAt: new Date(),
    });
    // A governed request keeps its gate even after a dismiss.
    const governed = await insertInteraction({
      companyId, issueId: task, workerId, addresseeUserId: SCOTT, kind: "request_confirmation",
      payload: { version: 1, prompt: "Allow the tool?", toolAction: TOOL_ACTION },
      dismissedAt: new Date(),
    });
    // An ordinary question or plain confirmation followed by a later human comment is historical.
    const historical = await insertInteraction({
      companyId, issueId: task, workerId, addresseeUserId: SCOTT, kind: "ask_user_questions", ageDays: 1,
      payload: { version: 1, questions: [{ id: "q", prompt: "Which one?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] },
    });
    const historicalConfirmation = await insertInteraction({
      companyId, issueId: task, workerId, addresseeUserId: SCOTT, kind: "request_confirmation", ageDays: 1,
      payload: { version: 1, prompt: "Proceed with old plan?" },
    });
    const replyAt = new Date(Date.now() - 60_000);
    await db.insert(issueComments).values({
      companyId,
      issueId: task,
      authorUserId: SCOTT,
      body: "Use the first one.",
      createdAt: replyAt,
      updatedAt: replyAt,
    });

    const listed = (await list(companyId, SCOTT))
      .filter((item) => item.sourceKind === "issue_thread_interaction")
      .map((item) => item.subject.id)
      .sort();
    expect(listed).toEqual([current, governed].sort());
    expect(listed).not.toContain(deferred);
    expect(listed).not.toContain(historical);
    expect(listed).not.toContain(historicalConfirmation);

    // Mine (`pendingUserRequestRowCondition`) selects exactly the same cards.
    const mine = await db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
      .where(pendingUserRequestRowCondition(companyId, SCOTT));
    expect(mine.map((row) => row.id).sort()).toEqual(listed);
  });

  it("labels 30-day-old cards stale and escalates a stale approval without withdrawing it", async () => {
    const { companyId, workerId } = await seedCompany();
    const task = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const fresh = await insertInteraction({ companyId, issueId: task, workerId, ageDays: 10 });
    const old = await insertInteraction({ companyId, issueId: task, workerId, kind: "suggest_tasks", ageDays: 31,
      payload: { version: 1, tasks: [{ clientKey: "a", title: "Follow up" }] } });
    const governed = await insertInteraction({ companyId, issueId: task, workerId, kind: "request_confirmation",
      addresseeUserId: SCOTT, ageDays: 40, payload: { version: 1, prompt: "Allow?", toolAction: TOOL_ACTION } });
    const approvalId = randomUUID();
    const approvalAt = new Date(Date.now() - 31 * DAY);
    await db.insert(approvals).values({
      id: approvalId, companyId, type: "request_board_approval", status: "pending",
      requestedByUserId: SCOTT, payload: { title: "Ship it" }, createdAt: approvalAt, updatedAt: approvalAt,
    });

    let items = await list(companyId, SCOTT, "all");
    expect(find(items, fresh)?.stale).toBeNull();
    expect(find(items, fresh)?.audience).toEqual({ kind: "user", userId: SCOTT, reason: "instigator" });
    // An ordinary stale card stays with its person, in the Stale group.
    expect(find(items, old)?.stale).toEqual({ reason: "aged" });
    expect(find(items, old)?.audience).toEqual({ kind: "user", userId: SCOTT, reason: "instigator" });
    // Required cards go to Company when no escalation owner is set.
    expect(find(items, approvalId)?.stale).toEqual({ reason: "aged" });
    expect(find(items, approvalId)?.audience).toEqual({ kind: "company", userId: null, reason: "none" });
    expect(find(items, governed)?.audience).toEqual({ kind: "company", userId: null, reason: "none" });
    // The UI reads `required` so "Withdraw all stale" leaves these with a person (task 2c).
    expect(find(items, approvalId)?.required).toBe(true);
    expect(find(items, governed)?.required).toBe(true);
    expect(find(items, old)?.required).toBe(false);
    expect(find(await list(companyId, SCOTT, "company"), approvalId)).not.toBeNull();
    expect(find(await list(companyId, SCOTT, "mine"), approvalId)).toBeNull();

    // With a default decision owner, the stale approval goes to that person.
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: DOTTA, status: "active", membershipRole: "admin",
    });
    await db.update(companies).set({ defaultDecisionOwnerUserId: DOTTA }).where(eq(companies.id, companyId));
    items = await list(companyId, DOTTA, "mine");
    expect(find(items, approvalId)?.audience).toEqual({ kind: "user", userId: DOTTA, reason: "escalation_owner" });

    // Listing never withdraws, expires or approves anything.
    const [approval] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    expect(approval?.status).toBe("pending");
    const statuses = await db.select({ status: issueThreadInteractions.status }).from(issueThreadInteractions)
      .where(inArray(issueThreadInteractions.id, [old, governed]));
    expect(statuses.map((row) => row.status)).toEqual(["pending", "pending"]);
  });

  it("keeps aged stale cards out of the badge and view counts in feed and summary", async () => {
    const { companyId, workerId } = await seedCompany();
    const task = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const fresh = await insertInteraction({
      companyId, issueId: task, workerId, addresseeUserId: SCOTT, ageDays: 2,
      kind: "ask_user_questions", payload: { version: 1, questions: [] },
    });
    const aged = await insertInteraction({
      companyId, issueId: task, workerId, addresseeUserId: SCOTT, ageDays: 31,
      kind: "suggest_tasks", payload: { version: 1, tasks: [{ clientKey: "a", title: "Follow up" }] },
    });
    const svc = attentionService(db);
    const feed = await svc.list(companyId, { userId: SCOTT, view: "mine", all: true, allowUnscopedAll: true });
    expect(feed.items.map((item) => item.subject.id).sort()).toEqual([fresh, aged].sort());
    expect(feed.items.find((item) => item.subject.id === aged)?.stale).toEqual({ reason: "aged" });
    expect(feed.items.find((item) => item.subject.id === fresh)?.stale).toBeNull();
    expect(feed.deskBadgeCount).toBe(1);
    expect(feed.viewCounts.mine).toBe(1);

    const summary = await svc.summary(companyId, { userId: SCOTT });
    expect(summary.deskBadgeCount).toBe(1);
    expect(summary.viewCounts.mine).toBe(1);
  });

  it("matches feed and summary badge counts for an approval on a closed task", async () => {
    const { companyId } = await seedCompany();
    const doneTask = await insertIssue({ companyId, status: "done", createdByUserId: SCOTT });
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId, companyId, type: "request_board_approval", status: "pending",
      requestedByUserId: SCOTT, payload: { title: "Ship it" },
    });
    await db.insert(issueApprovals).values({ companyId, issueId: doneTask, approvalId });
    const svc = attentionService(db);
    const feed = await svc.list(companyId, { userId: SCOTT, view: "mine", all: true, allowUnscopedAll: true });
    expect(feed.items.find((item) => item.subject.id === approvalId)?.stale).toEqual({ reason: "issue_closed" });
    expect(feed.deskBadgeCount).toBe(0);
    expect(feed.viewCounts.mine).toBe(0);

    const summary = await svc.summary(companyId, { userId: SCOTT });
    expect(summary.deskBadgeCount).toBe(0);
    expect(summary.viewCounts.mine).toBe(0);
  });

  it("still counts a snoozed stale card in Archived, not in the badge", async () => {
    const { companyId, workerId } = await seedCompany();
    const task = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const aged = await insertInteraction({
      companyId, issueId: task, workerId, ageDays: 31,
      kind: "suggest_tasks", payload: { version: 1, tasks: [{ clientKey: "a", title: "Follow up" }] },
    });
    await inboxDismissalService(db).snooze(
      companyId,
      SCOTT,
      `attention:interaction:${aged}`,
      new Date("2099-03-01T00:00:00.000Z"),
      new Date(),
      null,
    );
    const feed = await attentionService(db).list(companyId, {
      userId: SCOTT, view: "mine", all: true, allowUnscopedAll: true,
    });
    expect(feed.deskBadgeCount).toBe(0);
    expect(feed.viewCounts.mine).toBe(0);
    expect(feed.viewCounts.archived).toBe(1);
  });

  it.each([DOTTA, null])("collects an addressed stale required request for its escalation queue (%s)", async (owner) => {
    const { companyId, workerId } = await seedCompany();
    if (owner) await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "admin" });
    await db.update(companies).set({ defaultDecisionOwnerUserId: owner }).where(eq(companies.id, companyId));
    const issueId = await insertIssue({ companyId, createdByUserId: SCOTT });
    const sourceId = await insertInteraction({ companyId, issueId, workerId, addresseeUserId: SCOTT, ageDays: 31,
      kind: "request_confirmation", payload: { version: 1, prompt: "Review", toolAction: TOOL_ACTION } });
    const incoming = await list(companyId, DOTTA, owner ? "mine" : "company");
    expect(find(incoming, sourceId)).toMatchObject({ required: true, audience: owner ? { kind: "user", userId: owner } : { kind: "company" } });
    expect(find(await list(companyId, SCOTT, "mine"), sourceId)).toBeNull();
  });

  it("labels cards on closed tasks stale", async () => {
    const { companyId, workerId } = await seedCompany();
    const doneTask = await insertIssue({ companyId, status: "done", createdByUserId: SCOTT });
    const cancelledTask = await insertIssue({ companyId, status: "cancelled", createdByUserId: SCOTT });
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId, companyId, type: "request_board_approval", status: "pending",
      requestedByUserId: SCOTT, payload: { title: "Approve the launch" },
    });
    await db.insert(issueApprovals).values({ companyId, issueId: doneTask, approvalId });
    // Older code left this card pending when the task was cancelled.
    const leftover = await insertInteraction({ companyId, issueId: cancelledTask, workerId });

    const items = await list(companyId, SCOTT);
    expect(find(items, approvalId)?.stale).toEqual({ reason: "issue_closed" });
    expect(find(items, leftover)?.stale).toEqual({ reason: "issue_closed" });
  });

  it("moves an Unassigned card with no owner for 7 days to Company", async () => {
    const { companyId, workerId } = await seedCompany();
    const agentTask = await insertIssue({ companyId, createdByAgentId: workerId, assigneeAgentId: workerId });
    const recent = await insertInteraction({ companyId, issueId: agentTask, workerId, ageDays: 3 });
    const unowned = await insertInteraction({ companyId, issueId: agentTask, workerId, kind: "suggest_tasks",
      ageDays: 8, payload: { version: 1, tasks: [{ clientKey: "a", title: "Triage" }] } });

    const all = await list(companyId, SCOTT, "all");
    expect(find(all, recent)?.audience).toEqual(POOL);
    expect(find(all, recent)?.stale).toBeNull();
    expect(find(all, unowned)?.audience).toEqual({ kind: "company", userId: null, reason: "none" });
    expect(find(all, unowned)?.stale).toEqual({ reason: "unowned" });
    expect(find(await list(companyId, SCOTT, "unassigned"), unowned)).toBeNull();
    expect(find(await list(companyId, SCOTT, "company"), unowned)).not.toBeNull();
  });

  it("brings a hidden card back only on an important change", async () => {
    const { companyId, workerId } = await seedCompany();
    const otherAgent = randomUUID();
    await db.insert(agents).values({
      id: otherAgent, companyId, name: "Other", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const task = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const dismissed = await insertInteraction({ companyId, issueId: task, workerId, ageDays: 2 });
    const snoozed = await insertInteraction({ companyId, issueId: task, workerId, kind: "suggest_tasks", ageDays: 2,
      payload: { version: 1, tasks: [{ clientKey: "a", title: "One" }] } });
    const legacy = await insertInteraction({ companyId, issueId: task, workerId, kind: "request_checkbox_confirmation",
      ageDays: 2, payload: { version: 1, prompt: "Pick", options: [] } });
    const agentTask = await insertIssue({ companyId, createdByAgentId: workerId, assigneeAgentId: workerId });
    const pooled = await insertInteraction({ companyId, issueId: agentTask, workerId, ageDays: 1 });

    const dismissals = inboxDismissalService(db);
    const before = await list(companyId, SCOTT);
    const hide = (id: string) => find(before, id)!;
    await dismissals.dismiss(companyId, SCOTT, hide(dismissed).dismissalKey, new Date(), hide(dismissed).changeFingerprint);
    await dismissals.snooze(companyId, SCOTT, hide(snoozed).dismissalKey, new Date(Date.now() + 7 * DAY), new Date(),
      hide(snoozed).changeFingerprint);
    await dismissals.dismiss(companyId, SCOTT, hide(pooled).dismissalKey, new Date(), hide(pooled).changeFingerprint);
    // A row saved before fingerprints existed keeps the activity-time rule.
    await dismissals.dismiss(companyId, SCOTT, hide(legacy).dismissalKey, new Date());

    const visible = async () => (await list(companyId, SCOTT)).map((item) => item.subject.id);
    const hidden = await visible();
    for (const id of [dismissed, snoozed, pooled, legacy]) expect(hidden).not.toContain(id);

    // Log-only activity and an assignee change do not bring the cards back.
    const later = new Date(Date.now() + 60_000);
    await db.update(issueThreadInteractions).set({ updatedAt: later })
      .where(inArray(issueThreadInteractions.id, [dismissed, snoozed, pooled, legacy]));
    await db.update(issues).set({ assigneeAgentId: otherAgent, updatedAt: later }).where(eq(issues.id, task));
    let ids = await visible();
    expect(ids).not.toContain(dismissed);
    expect(ids).not.toContain(snoozed);
    expect(ids).not.toContain(pooled);
    // The legacy row still uses the old rule, so the newer activity shows it.
    expect(ids).toContain(legacy);

    // A changed proposal brings the card back, even mid-snooze.
    await db.update(issueThreadInteractions)
      .set({ payload: { version: 1, prompt: "Approve the revised plan?" } })
      .where(eq(issueThreadInteractions.id, dismissed));
    await db.update(issueThreadInteractions)
      .set({ payload: { version: 1, tasks: [{ clientKey: "a", title: "One" }, { clientKey: "b", title: "Two" }] } })
      .where(eq(issueThreadInteractions.id, snoozed));
    // The pooled card comes to Scott: that is also a reason to return.
    await db.update(issueThreadInteractions).set({ addresseeUserId: SCOTT })
      .where(eq(issueThreadInteractions.id, pooled));
    ids = await visible();
    expect(ids).toContain(dismissed);
    expect(ids).toContain(snoozed);
    expect(ids).toContain(pooled);
  });

  it("expires pending cards on closed tasks once, and a second sweep changes nothing", async () => {
    const { companyId, workerId } = await seedCompany();
    const cancelledTask = await insertIssue({ companyId, status: "cancelled", createdByUserId: SCOTT });
    const doneTask = await insertIssue({ companyId, status: "done", createdByUserId: SCOTT });
    const answeredTask = await insertIssue({ companyId, status: "done", createdByUserId: SCOTT });
    const openTask = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });

    const onCancelled = [
      await insertInteraction({ companyId, issueId: cancelledTask, workerId }),
      await insertInteraction({ companyId, issueId: cancelledTask, workerId, kind: "ask_user_questions",
        payload: { version: 1, questions: [{ id: "q", prompt: "Why?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] } }),
    ];
    const onDone = await insertInteraction({ companyId, issueId: doneTask, workerId });
    // A done task keeps an ordinary historical question answerable.
    const historical = await insertInteraction({ companyId, issueId: answeredTask, workerId, kind: "ask_user_questions",
      ageDays: 1, payload: { version: 1, questions: [{ id: "q", prompt: "Which?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] } });
    await db.insert(issueComments).values({ companyId, issueId: answeredTask, authorUserId: SCOTT, body: "Answered here." });
    const onOpen = await insertInteraction({ companyId, issueId: openTask, workerId });

    const first = await expirePendingInteractionsOnClosedIssues(db);
    expect(first).toEqual({ issues: 2, expired: 3, failed: 0 });

    const statusOf = async () => new Map((await db
      .select({ id: issueThreadInteractions.id, status: issueThreadInteractions.status, result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.companyId, companyId)))
      .map((row) => [row.id, row]));
    const afterFirst = await statusOf();
    for (const id of [...onCancelled, onDone]) {
      expect(afterFirst.get(id)?.status).toBe("expired");
      expect(afterFirst.get(id)?.result).toMatchObject({ outcome: "issue_closed" });
    }
    expect(afterFirst.get(historical)?.status).toBe("pending");
    expect(afterFirst.get(onOpen)?.status).toBe("pending");

    const sweepEntries = () => db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.thread_interaction_expired"),
      eq(activityLog.actorId, "attention.closed_issue_sweep"),
    ));
    const entries = await sweepEntries();
    expect(entries).toHaveLength(3);
    expect(entries.every((entry) => entry.actorType === "system")).toBe(true);

    const second = await expirePendingInteractionsOnClosedIssues(db);
    expect(second).toEqual({ issues: 0, expired: 0, failed: 0 });
    expect(await statusOf()).toEqual(afterFirst);
    expect(await sweepEntries()).toHaveLength(3);
  });

  it("keeps sweeping and logs what closed when one card on an issue cannot expire", async () => {
    const { companyId, workerId } = await seedCompany();
    const cancelledTask = await insertIssue({ companyId, status: "cancelled", createdByUserId: SCOTT });
    const confirmation = await insertInteraction({ companyId, issueId: cancelledTask, workerId, ageDays: 2 });
    // A legacy payload that no longer passes validation.
    const broken = await insertInteraction({ companyId, issueId: cancelledTask, workerId, kind: "ask_user_questions",
      ageDays: 1, payload: { version: 1, questions: [{ id: "q", prompt: "Why?", selectionMode: "single", options: [] }] } });
    const otherTask = await insertIssue({ companyId, status: "cancelled", createdByUserId: SCOTT });
    const other = await insertInteraction({ companyId, issueId: otherTask, workerId });

    const result = await expirePendingInteractionsOnClosedIssues(db);
    expect(result.failed).toBe(1);
    const rows = new Map((await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.companyId, companyId))).map((row) => [row.id, row.status]));
    expect(rows.get(other)).toBe("expired");
    expect(rows.get(broken)).toBe("pending");
    const logged = (await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.actorId, "attention.closed_issue_sweep"),
    ))).map((entry) => (entry.details as { interactionId?: string } | null)?.interactionId);
    // Every card that did close is in the activity log, including the one
    // that closed before its sibling failed.
    for (const id of [other, ...(rows.get(confirmation) === "expired" ? [confirmation] : [])]) {
      expect(logged).toContain(id);
    }
    expect(result.expired).toBe(logged.length);
  });

  function formatPreparedParams(params: unknown[]) {
    return params.map((param) => {
      if (typeof param === "number") return String(param);
      if (typeof param === "boolean") return param ? "true" : "false";
      if (param instanceof Date) return `'${param.toISOString()}'`;
      if (Array.isArray(param)) return `'{${param.map((p) => `"${String(p).replaceAll('"', '\\"').replaceAll("'", "''")}"`).join(",")}}'`;
      if (typeof param === "string") return `'${param.replaceAll("'", "''")}'`;
      if (param === null) return "NULL";
      throw new Error(`Unsupported param type: ${typeof param}`);
    }).join(", ");
  }

  async function explainGenericQuery(stmtName: string, queryText: string, params: unknown[]) {
    const formatted = formatPreparedParams(params);
    const executeSql = params.length > 0 ? `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmtName}(${formatted})` : `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmtName}`;
    return db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
      await tx.execute(sql.raw(`PREPARE ${stmtName} AS ${queryText}`));
      const rows = await tx.execute(sql.raw(executeSql));
      await tx.execute(sql.raw(`DEALLOCATE ${stmtName}`));
      return rows.map((row) => String(Object.values(row)[0])).join("\n");
    });
  }

  it("hydrates inline interactions on attention feed items in one batch while withholding Google Workspace reviews from support sessions", async () => {
    const { companyId, workerId } = await seedCompany("HYD");
    const issueA = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const issueB = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });

    const ordinaryId = await insertInteraction({
      companyId,
      issueId: issueA,
      workerId,
      addresseeUserId: SCOTT,
      kind: "ask_user_questions",
      payload: {
        version: 1,
        questions: [{ id: "q1", prompt: "Pick deployment ring", selectionMode: "single", options: [{ id: "canary", label: "Canary" }] }],
      },
    });
    const googleId = await insertInteraction({
      companyId,
      issueId: issueB,
      workerId,
      addresseeUserId: SCOTT,
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Send email via Gmail?",
        toolAction: {
          ...TOOL_ACTION,
          actionRequestId: randomUUID(),
          invocationId: randomUUID(),
          applicationId: randomUUID(),
          argumentsHash: "a".repeat(64),
        },
      },
    });

    const finalizedConfirmationIds: string[] = [];
    let pendingSyncConfirmationId = "";
    for (let index = 0; index < 8; index++) {
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: `ws-${index}`,
      }).returning();
      const extraIssueId = await insertIssue({
        companyId,
        createdByUserId: SCOTT,
        assigneeAgentId: workerId,
        executionWorkspaceId: workspace!.id,
      });
      const [sourceRun] = await db.insert(heartbeatRuns).values({
        companyId,
        agentId: workerId,
        issueId: extraIssueId,
        scopeKind: "issue",
        runtimeMode: "native",
        status: index === 0 ? "running" : "succeeded",
      }).returning();
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId: workspace!.id,
        heartbeatRunId: sourceRun!.id,
        issueId: extraIssueId,
        phase: "workspace_prepare",
        status: "succeeded",
      });
      if (index > 0) {
        await db.insert(workspaceOperations).values({
          companyId,
          executionWorkspaceId: workspace!.id,
          heartbeatRunId: sourceRun!.id,
          issueId: extraIssueId,
          phase: "workspace_finalize",
          status: "succeeded",
        });
      }
      const confirmationId = await insertInteraction({
        companyId,
        issueId: extraIssueId,
        workerId,
        addresseeUserId: SCOTT,
        sourceRunId: sourceRun!.id,
        kind: "request_confirmation",
        payload: {
          version: 1,
          prompt: `Confirm workspace changes ${index}?`,
        },
      });
      if (index === 0) pendingSyncConfirmationId = confirmationId;
      else finalizedConfirmationIds.push(confirmationId);
    }

    googleReviewIds.add(googleId);
    try {
      const queries: string[] = [];
      const observedDb = drizzle(db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof db;
      const svc = attentionService(observedDb);

      // Normal owner session: all 10 interactions across 10 issues hydrate in one batched listByIds + readiness pass.
      queries.length = 0;
      const ownerFeed = await svc.list(companyId, {
        userId: SCOTT,
        view: "mine",
        all: true,
        allowUnscopedAll: true,
        actor: { type: "board", source: "cloud_tenant", userId: SCOTT, companyIds: [companyId], isInstanceAdmin: false },
      });
      expect(ownerFeed.items).toHaveLength(10);
      const ownerOrdinary = ownerFeed.items.find((item) => item.subject.id === ordinaryId);
      const ownerGoogle = ownerFeed.items.find((item) => item.subject.id === googleId);
      expect(ownerOrdinary?.interaction).toMatchObject({ id: ordinaryId, kind: "ask_user_questions" });
      expect(ownerGoogle?.interaction).toMatchObject({ id: googleId, kind: "request_confirmation" });
      expect(ownerFeed.items.find((item) => item.subject.id === pendingSyncConfirmationId)?.interaction).toMatchObject({
        id: pendingSyncConfirmationId,
        acceptanceBlocker: "workspace_sync_pending",
      });
      for (const readyId of finalizedConfirmationIds) {
        const readyInteraction = ownerFeed.items.find((item) => item.subject.id === readyId)?.interaction;
        expect(readyInteraction).toMatchObject({ id: readyId, kind: "request_confirmation" });
        expect(readyInteraction?.acceptanceBlocker).toBeUndefined();
      }
      // Constant query count across 10 workspace-backed issues, never N+1 on interactions or workspace_operations.
      const interactionSelects = queries.filter((q) => q.includes('"issue_thread_interactions"') && q.trimStart().toLowerCase().startsWith("select"));
      expect(interactionSelects.length).toBeLessThanOrEqual(3);
      const workspaceOpSelects = queries.filter((q) => q.includes('"workspace_operations"') && q.trimStart().toLowerCase().startsWith("select"));
      expect(workspaceOpSelects).toHaveLength(1);

      // Cloud support session: ordinary interaction stays hydrated, Google Workspace review interaction is withheld.
      const supportFeed = await svc.list(companyId, {
        userId: SCOTT,
        view: "mine",
        all: true,
        allowUnscopedAll: true,
        actor: {
          type: "board",
          source: "cloud_tenant",
          supportSession: true,
          userId: SCOTT,
          companyIds: [companyId],
          isInstanceAdmin: false,
        } as never,
      });
      const supportOrdinary = supportFeed.items.find((item) => item.subject.id === ordinaryId);
      const supportGoogle = supportFeed.items.find((item) => item.subject.id === googleId);
      expect(supportOrdinary?.interaction).toMatchObject({ id: ordinaryId, kind: "ask_user_questions" });
      expect(supportGoogle?.interaction).toBeUndefined();

      // Summary reads skip presentation hydration completely.
      const summaryFeed = await svc.list(companyId, {
        userId: SCOTT,
        all: true,
        allowUnscopedAll: true,
        summaryOnly: true,
      });
      expect(summaryFeed.items.every((item) => item.interaction === undefined)).toBe(true);
    } finally {
      googleReviewIds.clear();
    }
  });

  it("uses decision_retention_company_source_uq with source_kind and batches changed activity updates in one SQL UPDATE", async () => {
    const { companyId } = await seedCompany("RET");
    const baseTime = Date.parse("2026-11-10T10:00:00.000Z");

    const bulkRetention = Array.from({ length: 1500 }, (_, i) => ({
      id: randomUUID(),
      companyId,
      sourceKind: i % 2 === 0 ? "approval" : "issue_thread_interaction",
      sourceId: randomUUID(),
      sourceActivityAt: new Date(baseTime - i * 1000),
      version: 1,
    }));
    for (let start = 0; start < bulkRetention.length; start += 500) {
      await db.insert(decisionRetention).values(bulkRetention.slice(start, start + 500));
    }
    await db.execute(sql`analyze ${decisionRetention}`);

    const targets = bulkRetention.slice(0, 12).map((row) => ({
      sourceKind: row.sourceKind as AttentionItem["sourceKind"],
      subject: { id: row.sourceId },
      activityAt: row.sourceActivityAt.toISOString(),
    }));

    const logged: Array<{ query: string; params: unknown[] }> = [];
    const observedDb = drizzle(db.$client, {
      schema,
      logger: { logQuery(query, params) { logged.push({ query, params }); } },
    }) as typeof db;
    const retention = decisionRetentionService(observedDb);

    // Steady-state fast path: 1 SELECT using (company_id, source_kind, source_id).
    const steady = await retention.syncItems(companyId, targets);
    expect(steady.size).toBe(12);
    expect(logged).toHaveLength(1);
    const selectPlan = await explainGenericQuery("q_retention_sync_select", logged[0]!.query, logged[0]!.params);
    expect(selectPlan).toContain("decision_retention_company_source_uq");
    expect(selectPlan).toContain("source_kind");
    expect(selectPlan).not.toContain("Seq Scan on decision_retention");

    // Mutated activity timestamps across all 12 items: 1 bulk UPDATE instead of 12 serial UPDATEs,
    // returning all current retention flags (keep + archive metadata) alongside the bumped version.
    const archivedAt = new Date(baseTime + 30_000);
    await db
      .update(decisionRetention)
      .set({
        keep: true,
        archivedAt,
        archivedReason: "resolved_elsewhere",
        archivedByType: "user",
        archivedByUserId: SCOTT,
        archiveVersion: 3,
      })
      .where(and(
        eq(decisionRetention.companyId, companyId),
        eq(decisionRetention.sourceKind, targets[0]!.sourceKind),
        eq(decisionRetention.sourceId, targets[0]!.subject.id),
      ));

    logged.length = 0;
    const bumpedAt = new Date(baseTime + 60_000).toISOString();
    const updated = await retention.syncItems(
      companyId,
      targets.map((item) => ({ ...item, activityAt: bumpedAt })),
    );
    expect(updated.size).toBe(12);
    for (const item of targets) {
      const row = updated.get(`${item.sourceKind}:${item.subject.id}`);
      expect(row?.version).toBe(2);
      expect(row?.sourceActivityAt.toISOString()).toBe(bumpedAt);
    }
    const flaggedRow = updated.get(`${targets[0]!.sourceKind}:${targets[0]!.subject.id}`);
    expect(flaggedRow).toMatchObject({
      keep: true,
      archivedReason: "resolved_elsewhere",
      archivedByType: "user",
      archivedByUserId: SCOTT,
      archiveVersion: 3,
      version: 2,
    });
    expect(flaggedRow?.archivedAt?.toISOString()).toBe(archivedAt.toISOString());
    const updateStatements = logged.filter((entry) => entry.query.trimStart().toLowerCase().startsWith("update"));
    expect(updateStatements).toHaveLength(1);
  });

  it("uses composite index on decision_training_examples across approvals and interactions, UUID PK on agent_wakeup_requests, and 1KB prefix slice in planDocumentMap", async () => {
    const { companyId, workerId } = await seedCompany("IDX");
    const taskId = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });

    // 1. Seed large plan document (> 40 KB) whose opening includes two fenced code blocks with
    //    prose explanation between them, and verify planDocumentMap strips both code blocks without
    //    swallowing the prose between them, caps wire transfer to 1,024 chars, and avoids joining issues.
    const fencedExample = "```ts\n" + "const exampleStep = `configure_canary_ring`;\n".repeat(35) + "```";
    const secondFencedExample = "```bash\npnpm deploy --ring=prod\n```\n\n~~~yaml\nreplicas: 3\n~~~";
    expect(fencedExample.length).toBeGreaterThan(1500);
    const largePlanBody = `# Rollout Plan\n\n${fencedExample}\n\nShip canary traffic first, then ramp to 100%.\n\n${secondFencedExample}\n\n${"Detailed verification step. ".repeat(1800)}`;
    expect(largePlanBody.length).toBeGreaterThan(40_000);
    const [planDoc] = await db.insert(documents).values({
      companyId,
      title: "Rollout Plan",
      format: "markdown",
      latestBody: largePlanBody,
    }).returning();
    await db.insert(issueDocuments).values({
      companyId,
      issueId: taskId,
      documentId: planDoc!.id,
      key: "plan",
    });

    const planLogged: Array<{ query: string; params: unknown[] }> = [];
    const planObservedDb = drizzle(db.$client, {
      schema,
      logger: { logQuery(query, params) { planLogged.push({ query, params }); } },
    }) as typeof db;
    const planMap = await planDocumentMap(planObservedDb, companyId, [taskId]);
    const loadedPlan = planMap.get(taskId);
    expect(loadedPlan?.title).toBe("Rollout Plan");
    expect(loadedPlan?.body.length).toBe(1024);
    expect(loadedPlan?.body).not.toContain("configure_canary_ring");
    expect(loadedPlan?.body).not.toContain("pnpm deploy");
    expect(loadedPlan?.body).not.toContain("replicas: 3");
    expect(loadedPlan?.body).toContain("Ship canary traffic first, then ramp to 100%.");
    expect(planLogged).toHaveLength(1);
    expect(planLogged[0]!.query).not.toContain('"issues"');

    // Also verify a >5 KB fenced code block cut off at the 4 KB inner slice never leaks code into the excerpt.
    const cutOffTaskId = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
    const [cutOffDoc] = await db.insert(documents).values({
      companyId,
      title: "Cut Off Fence Plan",
      format: "markdown",
      latestBody: `# Summary First\n\n\`\`\`sql\n${"SELECT * FROM huge_example_table;\n".repeat(200)}\`\`\`\n\nTrailing note.`,
    }).returning();
    await db.insert(issueDocuments).values({
      companyId,
      issueId: cutOffTaskId,
      documentId: cutOffDoc!.id,
      key: "plan",
    });
    const cutOffPlan = (await planDocumentMap(db, companyId, [cutOffTaskId])).get(cutOffTaskId);
    expect(cutOffPlan?.body).not.toContain("huge_example_table");
    expect(cutOffPlan?.body).toContain("Summary First");

    const planInteractionId = await insertInteraction({
      companyId,
      issueId: taskId,
      workerId,
      addresseeUserId: SCOTT,
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Approve rollout plan?",
        target: { type: "issue_document", key: "plan" },
      } as never,
    });
    const [approvalRow] = await db.insert(approvals).values({
      companyId,
      type: "hire_agent",
      status: "pending",
      requestedByUserId: SCOTT,
      payload: { title: "Hire SRE agent" },
    }).returning();
    await db.insert(issueApprovals).values({
      companyId,
      issueId: taskId,
      approvalId: approvalRow!.id,
    });

    // 2. Seed 1,500 decision_training_examples rows in this company + matching rows for BOTH approval and interaction.
    const cutoff = new Date();
    const trainingRows: Array<typeof decisionTrainingExamples.$inferInsert> = Array.from({ length: 1500 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      sourceKind: idx % 2 === 0 ? "interaction" : "approval",
      sourceId: randomUUID(),
      issueId: taskId,
      cutoffAt: cutoff,
      snapshot: {} as never,
      createdByUserId: "other-reviewer",
    }));
    const interactionExampleId = randomUUID();
    const approvalExampleId = randomUUID();
    trainingRows.push(
      {
        id: interactionExampleId,
        companyId,
        sourceKind: "interaction",
        sourceId: planInteractionId,
        issueId: taskId,
        cutoffAt: cutoff,
        snapshot: {} as never,
        createdByUserId: SCOTT,
      },
      {
        id: approvalExampleId,
        companyId,
        sourceKind: "approval",
        sourceId: approvalRow!.id,
        issueId: taskId,
        cutoffAt: cutoff,
        snapshot: {} as never,
        createdByUserId: SCOTT,
      },
    );
    for (let start = 0; start < trainingRows.length; start += 500) {
      await db.insert(decisionTrainingExamples).values(trainingRows.slice(start, start + 500));
    }
    await db.execute(sql`analyze ${decisionTrainingExamples}`);

    const logged: Array<{ query: string; params: unknown[] }> = [];
    const observedDb = drizzle(db.$client, {
      schema,
      logger: { logQuery(query, params) { logged.push({ query, params }); } },
    }) as typeof db;

    const feed = await attentionService(observedDb).list(companyId, {
      userId: SCOTT,
      view: "mine",
      all: true,
      allowUnscopedAll: true,
    });
    const planItem = feed.items.find((item) => item.subject.id === planInteractionId);
    const approvalItem = feed.items.find((item) => item.subject.id === approvalRow!.id);
    expect(planItem?.trainingExampleId).toBe(interactionExampleId);
    expect(approvalItem?.trainingExampleId).toBe(approvalExampleId);
    expect(planItem?.detail).toMatchObject({
      kind: "plan_approval",
      planTitle: "Rollout Plan",
      summaryExcerpt: expect.stringContaining("Rollout Plan Ship canary traffic first"),
    });

    const trainingQuery = logged.find((entry) => entry.query.includes('"decision_training_examples"'));
    expect(trainingQuery).toBeDefined();
    const trainingPlan = await explainGenericQuery("q_training_examples", trainingQuery!.query, trainingQuery!.params);
    expect(trainingPlan).toContain("decision_training_examples_source_author_uq");
    expect(trainingPlan).not.toContain("decision_training_examples_company_created_at_idx");
    expect(trainingPlan).not.toContain("Seq Scan on decision_training_examples");

    // 3. Seed 1,500 agent_wakeup_requests rows and verify attachProviderRetryChains uses agent_wakeup_requests_pkey.
    const [initialRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId: workerId, issueId: taskId, scopeKind: "issue", runtimeMode: "native",
      status: "failed", errorCode: "native_provider_usage_limit",
    }).returning();
    const retryRequestId = randomUUID();
    const [retryRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId: workerId, issueId: taskId, scopeKind: "issue", runtimeMode: "native",
      status: "failed", errorCode: "native_provider_usage_limit",
      contextSnapshot: { issueId: taskId, previousRunId: initialRun!.id, taskRetryRequestId: retryRequestId },
    }).returning();

    const wakeupNoise = Array.from({ length: 1500 }, () => ({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      source: "on_demand",
      reason: "task_retry",
      requestedByActorType: "user",
      requestedByActorId: SCOTT,
      runId: retryRun!.id,
      payload: { issueId: taskId },
    }));
    for (let start = 0; start < wakeupNoise.length; start += 500) {
      await db.insert(agentWakeupRequests).values(wakeupNoise.slice(start, start + 500));
    }
    await db.insert(agentWakeupRequests).values({
      id: retryRequestId,
      companyId,
      agentId: workerId,
      source: "on_demand",
      reason: "task_retry",
      requestedByActorType: "user",
      requestedByActorId: SCOTT,
      runId: retryRun!.id,
      payload: {
        issueId: taskId,
        taskRetry: {
          schema: "paperclip.task-retry.v1",
          generationId: retryRequestId,
          sourceRunId: initialRun!.id,
          actorId: SCOTT,
          strategy: "evaluate",
          initiatedBy: "provider_limit_reset",
        },
      },
    });
    await db.execute(sql`analyze ${agentWakeupRequests}; analyze ${heartbeatRuns}`);

    let capturedRetrySql: SQL | null = null;
    const execSpy = vi.spyOn(db, "execute").mockImplementation((async (query: unknown) => {
      capturedRetrySql = query as SQL;
      return [] as never;
    }) as unknown as typeof db.execute);
    try {
      await attachProviderRetryChains(
        db,
        companyId,
        [{
          audience: FOR_SCOTT,
          providerLimit: {
            grouping: "retry_chain",
            runId: retryRun!.id,
            episode: "ep",
            attempts: 1,
            resetAt: null,
            retryAt: null,
            state: "needs_retry",
            agentId: workerId,
            agentName: "Worker",
          },
        } as AttentionItem],
        new Map(),
      );
    } finally {
      execSpy.mockRestore();
    }

    expect(capturedRetrySql).not.toBeNull();
    const dialect = new PgDialect();
    const { sql: retryQueryText, params: retryParams } = dialect.sqlToQuery(capturedRetrySql!);
    expect(retryQueryText).not.toContain("wake.id::text");
    const retryPlan = await explainGenericQuery("q_provider_retry_chain", retryQueryText, retryParams);
    expect(retryPlan).toContain("agent_wakeup_requests_pkey");
  });

  it("enriches only view-matched cards on view=mine while preserving identical summary counts and blockingIssueMap privacy", async () => {
    const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    try {
      const { companyId, workerId } = await seedCompany("VMN");
      await db.insert(companyMemberships).values([
        { companyId, principalType: "user", principalId: SCOTT, membershipRole: "member", status: "active" },
        { companyId, principalType: "user", principalId: DOTTA, membershipRole: "member", status: "active" },
      ]);

      // 1. SCOTT's cards ("mine"):
      // a) Addressed question interaction routed from DOTTA -> SCOTT (matches "questions" seeded queue).
      const scottQuestionIssueId = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
      const scottQuestionId = await insertInteraction({
        companyId,
        issueId: scottQuestionIssueId,
        workerId,
        addresseeUserId: SCOTT,
        kind: "ask_user_questions",
        payload: {
          version: 1,
          questions: [{ id: "q1", prompt: "Ship v2?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }],
        },
      });
      await db.insert(activityLog).values([
        {
          companyId,
          actorType: "user",
          actorId: DOTTA,
          action: "attention.transferred",
          entityType: "issue",
          entityId: scottQuestionIssueId,
          details: {
            sourceKind: "issue_thread_interaction",
            sourceId: scottQuestionId,
            transferredToUserId: DOTTA,
            transferredByUserId: SCOTT,
            largeBlob: "x".repeat(4000),
          },
          createdAt: new Date(Date.now() - 60_000),
        },
        {
          companyId,
          actorType: "user",
          actorId: DOTTA,
          action: "attention.transferred",
          entityType: "issue",
          entityId: scottQuestionIssueId,
          details: {
            sourceKind: "issue_thread_interaction",
            sourceId: scottQuestionId,
            transferredToUserId: SCOTT,
            transferredByUserId: DOTTA,
            largeBlob: "y".repeat(4000),
          },
          createdAt: new Date(Date.now() - 10_000),
        },
      ]);

      // b) Obligation pair for SCOTT: approval (lead) + in_review task (evidence).
      const scottReviewIssueId = await insertIssue({
        companyId,
        status: "in_review",
        createdByUserId: SCOTT,
        assigneeAgentId: workerId,
      });
      const [scottApproval] = await db.insert(approvals).values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        requestedByUserId: SCOTT,
        payload: { title: "Approve production deploy" },
      }).returning();
      await db.insert(issueApprovals).values({
        companyId,
        issueId: scottReviewIssueId,
        approvalId: scottApproval!.id,
      });

      // c) Human-owned blocker card for SCOTT blocked by a PRIVATE issue owned only by DOTTA.
      const blockedTransitionAt = new Date(Date.now() - 60_000);
      const [scottBlockedIssue] = await db.insert(issues).values({
        id: randomUUID(),
        companyId,
        identifier: "VMN-100",
        title: "Blocked public rollout",
        status: "blocked",
        priority: "high",
        visibility: "open",
        createdByUserId: SCOTT,
        unblockDescriptor: { owner: "board", action: "Confirm dependency waiver" },
        blockedTransitionAt,
      }).returning();
      const [privateBlockingIssue] = await db.insert(issues).values({
        id: randomUUID(),
        companyId,
        identifier: "VMN-SECRET",
        title: "Confidential Private Blocker",
        status: "in_progress",
        priority: "high",
        visibility: "private",
        createdByUserId: DOTTA,
        responsibleUserId: DOTTA,
      }).returning();
      await db.insert(issueRelations).values({
        companyId,
        issueId: privateBlockingIssue!.id,
        relatedIssueId: scottBlockedIssue!.id,
        type: "blocks",
      });

      // d) Personally snoozed card for SCOTT (counts in archived + waitingCount + nextSnoozeAt).
      const snoozedIssueId = await insertIssue({ companyId, createdByUserId: SCOTT, assigneeAgentId: workerId });
      const snoozedInteractionId = await insertInteraction({
        companyId,
        issueId: snoozedIssueId,
        workerId,
        addresseeUserId: SCOTT,
        kind: "ask_user_questions",
        payload: { version: 1, questions: [] },
      });
      const snoozeUntil = new Date("2099-02-01T00:00:00.000Z");
      await inboxDismissalService(db).snooze(
        companyId,
        SCOTT,
        `attention:interaction:${snoozedInteractionId}`,
        snoozeUntil,
        new Date(),
        null,
      );

      // 2. Off-view items (DOTTA's instigator-routed card, "unassigned", "company", retention-archived, triage-snoozed):
      // a) DOTTA's plan confirmation (routed to DOTTA via issue creator, so it is in collectedItems for SCOTT
      //    and matches "plans" seeded queue if off-view items were materialized).
      const dottaPlanIssueId = await insertIssue({ companyId, createdByUserId: DOTTA, assigneeAgentId: workerId });
      const dottaPlanInteractionId = await insertInteraction({
        companyId,
        issueId: dottaPlanIssueId,
        workerId,
        addresseeUserId: null,
        kind: "request_confirmation",
        payload: {
          version: 1,
          prompt: "Approve DOTTA plan?",
          target: { type: "issue_document", key: "plan" },
        } as never,
      });

      // b) Unassigned ("pool") confirmation on an issue with a PR work product (matches "prs" seeded queue if materialized).
      const poolIssueId = await insertIssue({ companyId, createdByAgentId: workerId, assigneeAgentId: workerId });
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: poolIssueId,
        type: "pull_request",
        provider: "github",
        title: "Pool PR",
        url: "https://github.com/example/repo/pull/42",
        status: "open",
      });
      const poolInteractionId = await insertInteraction({
        companyId,
        issueId: poolIssueId,
        workerId,
        addresseeUserId: null,
        kind: "request_confirmation",
        payload: { version: 1, prompt: "Merge pool PR?" },
      });

      // c) Company-scoped errored agent alert.
      const [erroredAgent] = await db.insert(agents).values({
        id: randomUUID(),
        companyId,
        name: "Broken Runner",
        role: "engineer",
        status: "error",
        errorReason: "Container exited",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      }).returning();

      // d) Retention-archived off-view card + triage-snoozed off-view card (must be excluded from viewCounts).
      const archivedOffViewId = await insertInteraction({
        companyId,
        issueId: dottaPlanIssueId,
        workerId,
        addresseeUserId: DOTTA,
        kind: "ask_user_questions",
        payload: { version: 1, questions: [] },
      });
      await db.insert(decisionRetention).values({
        companyId,
        sourceKind: "issue_thread_interaction",
        sourceId: archivedOffViewId,
        sourceActivityAt: new Date(),
        archivedAt: new Date(),
        archivedReason: "manual",
        archivedByType: "user",
        archivedByUserId: DOTTA,
        archiveVersion: 1,
      });
      const triageSnoozedOffViewId = await insertInteraction({
        companyId,
        issueId: poolIssueId,
        workerId,
        addresseeUserId: null,
        kind: "ask_user_questions",
        payload: { version: 1, questions: [] },
      });
      await db.insert(decisionTriage).values({
        companyId,
        sourceKind: "issue_thread_interaction",
        sourceId: triageSnoozedOffViewId,
        snoozedUntil: new Date("2099-03-01T00:00:00.000Z"),
        setByType: "user",
        setByUserId: DOTTA,
      });

      const scottActor = {
        type: "board" as const,
        source: "cloud_tenant" as const,
        userId: SCOTT,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };

      // Capture baseline summary counts via read-only summary() before any view=mine call.
      const summaryBefore = await attentionService(db).summary(companyId, {
        userId: SCOTT,
        actor: scottActor,
      });

      const logged: Array<{ query: string; params: unknown[] }> = [];
      const observedDb = drizzle(db.$client, {
        schema,
        logger: { logQuery(query, params) { logged.push({ query, params }); } },
      }) as typeof db;

      const readTiming = createAttentionReadTiming();
      const mineFeed = await attentionService(observedDb).list(companyId, {
        userId: SCOTT,
        actor: scottActor,
        view: "mine",
        all: true,
        allowUnscopedAll: true,
        timing: readTiming,
      });
      expect(readTiming.header()).toContain("attention_enrichment;dur=");
      expect(readTiming.header()).toContain("attention_presentation;dur=");

      // 1. Counts on view=mine match company-wide summary bit-for-bit:
      //    mine = 3 (scottQuestion + scottApproval obligation + scottBlockedIssue),
      //    unassigned = 1 (poolInteraction),
      //    company = 1 (erroredAgent),
      //    archived = 1 (snoozedInteraction),
      //    all = 6 (3 mine + 1 unassigned + 1 company + 1 dottaPlanInteraction; archivedOffView & triageSnoozedOffView excluded).
      expect(mineFeed.viewCounts).toEqual({
        mine: 3,
        unassigned: 1,
        company: 1,
        archived: 1,
        all: 6,
      });
      expect(mineFeed.viewCounts).toEqual(summaryBefore.viewCounts);
      expect(mineFeed.deskBadgeCount).toBe(3);
      expect(mineFeed.waitingCount).toBe(1);
      expect(mineFeed.nextSnoozeAt).toBe(snoozeUntil.toISOString());

      // 2. Items returned in view=mine preserve obligation lead + evidence, queue tags, retention state, and transferredByUserId.
      expect(mineFeed.items.map((item) => item.subject.id).sort()).toEqual([
        scottApproval!.id,
        scottBlockedIssue!.id,
        scottQuestionId,
        scottReviewIssueId,
      ].sort());
      const questionItem = mineFeed.items.find((item) => item.subject.id === scottQuestionId);
      expect(questionItem?.queues).toEqual([{ key: "questions", title: "Questions" }]);
      expect(questionItem?.audience).toMatchObject({
        kind: "user",
        userId: SCOTT,
        reason: "addressee",
        transferredByUserId: DOTTA,
      });
      expect(questionItem?.retentionVersion).toBe(1);

      const approvalLead = mineFeed.items.find((item) => item.subject.id === scottApproval!.id);
      const reviewEvidence = mineFeed.items.find((item) => item.subject.id === scottReviewIssueId);
      expect(approvalLead?.obligationLeadId).toBe(approvalLead?.id);
      expect(reviewEvidence?.obligationLeadId).toBe(approvalLead?.id);
      expect(reviewEvidence?.retentionVersion).toBe(1);

      // 3. Off-view items were NOT queue-materialized or retention-synced during view=mine!
      const queueMemberships = await db
        .select({
          key: decisionQueues.key,
          sourceKind: decisionQueueItems.sourceKind,
          sourceId: decisionQueueItems.sourceId,
        })
        .from(decisionQueueItems)
        .innerJoin(decisionQueues, eq(decisionQueueItems.queueId, decisionQueues.id))
        .where(eq(decisionQueueItems.companyId, companyId));
      expect(queueMemberships).toEqual([
        { key: "questions", sourceKind: "issue_thread_interaction", sourceId: scottQuestionId },
      ]);

      const retentionRows = await db
        .select({
          sourceKind: decisionRetention.sourceKind,
          sourceId: decisionRetention.sourceId,
        })
        .from(decisionRetention)
        .where(eq(decisionRetention.companyId, companyId));
      const syncedSourceIds = new Set(retentionRows.map((row) => row.sourceId));
      expect(syncedSourceIds.has(scottQuestionId)).toBe(true);
      expect(syncedSourceIds.has(scottApproval!.id)).toBe(true);
      expect(syncedSourceIds.has(scottReviewIssueId)).toBe(true);
      expect(syncedSourceIds.has(scottBlockedIssue!.id)).toBe(true);
      // Off-view items untouched:
      expect(syncedSourceIds.has(dottaPlanInteractionId)).toBe(false);
      expect(syncedSourceIds.has(poolInteractionId)).toBe(false);
      expect(syncedSourceIds.has(erroredAgent!.id)).toBe(false);
      expect(syncedSourceIds.has(triageSnoozedOffViewId)).toBe(false);

      // 4. blockingIssueMap enforces readCondition and never leaks private blocking issue title or identifier.
      const blockerItem = mineFeed.items.find((item) => item.subject.id === scottBlockedIssue!.id);
      expect(blockerItem?.detail).toMatchObject({
        kind: "blocker",
        blockingIssue: null,
      });
      const serialized = JSON.stringify(mineFeed);
      expect(serialized).not.toContain("VMN-SECRET");
      expect(serialized).not.toContain("Confidential Private Blocker");

      // And when DOTTA (owner of privateBlockingIssue) has read access, blockingIssueMap resolves it.
      const dottaActor = {
        type: "board" as const,
        source: "cloud_tenant" as const,
        userId: DOTTA,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      const allForDotta = await attentionService(db).list(companyId, {
        userId: DOTTA,
        actor: dottaActor,
        view: "all",
        all: true,
        allowUnscopedAll: true,
      });
      const blockerForDotta = allForDotta.items.find((item) => item.subject.id === scottBlockedIssue!.id);
      expect(blockerForDotta?.detail).toMatchObject({
        kind: "blocker",
        blockingIssue: {
          id: privateBlockingIssue!.id,
          identifier: "VMN-SECRET",
          title: "Confidential Private Blocker",
        },
      });

      // 5. Presentation queries: attachTransferredBy projects scalar details->>'sourceId' with DISTINCT ON,
      //    and no workspace_operations query runs when no workspace-backed guarded confirmation is on the page.
      const transferQuery = logged.find(
        (entry) => entry.query.includes('"activity_log"') && entry.query.includes("attention.transferred"),
      );
      expect(transferQuery).toBeDefined();
      expect(transferQuery!.query.toLowerCase()).toContain("distinct on");
      expect(transferQuery!.query).not.toContain('"activity_log"."details",');
      const workspaceOpsQueries = logged.filter((entry) => entry.query.includes('"workspace_operations"'));
      expect(workspaceOpsQueries).toHaveLength(0);
    } finally {
      if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
      else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    }
  });
});
