import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  decisionRetention,
  decisionTriage,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  inboxDismissals,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import { RESPONSIBILITY_DASHBOARD_ORIGIN_KIND } from "@paperclipai/shared";
import { attentionService } from "../services/attention.js";
import type { AuthorizationActor } from "../services/authorization.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();

const FIXED_NOW_MS = Date.parse("2026-06-15T12:00:00.000Z");

function makeBoardActor(userId: string): AuthorizationActor {
  return {
    type: "board",
    userId,
    source: "session",
    isInstanceAdmin: true,
    companyIds: [],
  };
}

function questionPayload(id: string, prompt: string) {
  return {
    version: 1 as const,
    questions: [
      {
        id,
        prompt,
        selectionMode: "single" as const,
        options: [{ id: "yes", label: "Yes" }],
      },
    ],
  };
}

describe.skipIf(!support.supported)("attentionService.taskQuestions fast-path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let viewerUserId: string;
  let otherUserId: string;
  let creatorAgentId: string;
  let invokableAgentId: string;
  let actor: AuthorizationActor;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("attention-tq-fastpath-");
    db = createDb(database.connectionString, { maxConnections: 4 });
    companyId = randomUUID();
    viewerUserId = randomUUID();
    otherUserId = randomUUID();
    creatorAgentId = randomUUID();
    invokableAgentId = randomUUID();
    actor = makeBoardActor(viewerUserId);

    await db.insert(companies).values({
      id: companyId,
      name: "Task Questions Fastpath Test Co",
      issuePrefix: "TQ",
    });
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: viewerUserId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: otherUserId,
        membershipRole: "member",
        status: "active",
      },
    ]);
    await db.insert(agents).values([
      {
        id: creatorAgentId,
        companyId,
        name: "Question Asker",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
      {
        id: invokableAgentId,
        companyId,
        name: "Addressee Bot",
        role: "engineer",
        status: "idle",
        adapterType: "process",
      },
    ]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("short-circuits empty issueIds with zero queries", async () => {
    const svc = attentionService(db, { now: () => FIXED_NOW_MS });
    const { result, queries } = await captureClientQueries(db, () =>
      svc.taskQuestions(companyId, [], {
        actor,
        userId: viewerUserId,
        precomputedReadCondition: sql<boolean>`true`,
      }),
    );

    expect(result).toEqual([]);
    expect(queries).toHaveLength(0);
  });

  it("short-circuits to [] after a single interaction query when no request is open", async () => {
    const emptyIssueId = randomUUID();
    const settledIssueId = randomUUID();
    const dashboardIssueId = randomUUID();

    await db.insert(issues).values([
      {
        id: emptyIssueId,
        companyId,
        title: "Clean task",
        identifier: "TQ-1",
        status: "in_progress",
        createdByUserId: viewerUserId,
      },
      {
        id: settledIssueId,
        companyId,
        title: "Settled confirmation task",
        identifier: "TQ-2",
        status: "in_progress",
        createdByUserId: viewerUserId,
      },
      {
        id: dashboardIssueId,
        companyId,
        title: "Dashboard task",
        identifier: "TQ-3",
        status: "in_progress",
        originKind: RESPONSIBILITY_DASHBOARD_ORIGIN_KIND,
        createdByUserId: viewerUserId,
      },
    ]);
    await db.insert(issueThreadInteractions).values([
      {
        id: randomUUID(),
        companyId,
        issueId: settledIssueId,
        kind: "request_confirmation",
        status: "accepted",
        title: "Confirm change",
        payload: { version: 1 as const, prompt: "Confirm change?" },
        createdByAgentId: creatorAgentId,
      },
      {
        id: randomUUID(),
        companyId,
        issueId: dashboardIssueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Dashboard question",
        payload: questionPayload("q1", "Ignore?"),
        createdByAgentId: creatorAgentId,
      },
    ]);

    const svc = attentionService(db, { now: () => FIXED_NOW_MS });
    const { result, queries } = await captureClientQueries(db, () =>
      svc.taskQuestions(companyId, [emptyIssueId, settledIssueId, dashboardIssueId], {
        actor,
        userId: viewerUserId,
        precomputedReadCondition: sql<boolean>`true`,
      }),
    );

    expect(result).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.query).toContain("issue_thread_interactions");
    expect(queries.some((q) => /"companies"|"inbox_dismissals"|"decision_queues"|"decision_triage"|"decision_retention"|"approvals"|"heartbeat_runs"|"issue_relations"/.test(q.query))).toBe(false);
  });

  it("returns a pending confirmation like a question", async () => {
    const issueId = randomUUID(), interactionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Confirmation task", identifier: "TQ-4",
      status: "in_progress", createdByUserId: viewerUserId });
    await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId, kind: "request_confirmation",
      status: "pending", title: "Confirm change", payload: { version: 1 as const, prompt: "Confirm change?" }, createdByAgentId: creatorAgentId });
    const result = await attentionService(db, { now: () => FIXED_NOW_MS }).taskQuestions(companyId, [issueId], {
      actor, userId: viewerUserId, precomputedReadCondition: sql<boolean>`true` });
    expect(result).toHaveLength(1);
    expect(JSON.stringify(result)).toContain(interactionId);
  });

  it("matches attentionService.list output shape while skipping unrelated lanes and enforcing ACL", async () => {
    const allowedIssueId = randomUUID();
    const deniedIssueId = randomUUID();
    const allowedInteractionId = randomUUID();
    const deniedInteractionId = randomUUID();
    const createdAt = new Date(FIXED_NOW_MS - 60_000);

    await db.insert(issues).values([
      {
        id: allowedIssueId,
        companyId,
        title: "Allowed question task",
        identifier: "TQ-10",
        status: "in_progress",
        createdByUserId: viewerUserId,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: deniedIssueId,
        companyId,
        title: "Denied question task",
        identifier: "TQ-11",
        status: "in_progress",
        createdByUserId: otherUserId,
        createdAt,
        updatedAt: createdAt,
      },
    ]);
    await db.insert(issueThreadInteractions).values([
      {
        id: allowedInteractionId,
        companyId,
        issueId: allowedIssueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Which rollout strategy?",
        payload: questionPayload("rollout", "Choose a rollout strategy"),
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: deniedInteractionId,
        companyId,
        issueId: deniedIssueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Secret question",
        payload: questionPayload("secret", "Should stay hidden"),
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
    ]);

    const svc = attentionService(db, { now: () => FIXED_NOW_MS });
    const scopedReadCondition = sql<boolean>`${issues.id} = ${allowedIssueId}`;

    const { result: fastItems, queries } = await captureClientQueries(db, () =>
      svc.taskQuestions(companyId, [allowedIssueId, deniedIssueId], {
        actor,
        userId: viewerUserId,
        precomputedReadCondition: scopedReadCondition,
      }),
    );

    const fullFeed = await svc.list(companyId, {
      actor,
      userId: viewerUserId,
      precomputedReadCondition: scopedReadCondition,
      all: true,
      allowUnscopedAll: true,
    });
    const fullQuestionItems = fullFeed.items
      .filter((item) => item.sourceKind === "issue_thread_interaction" && item.subject.id === allowedInteractionId)
      .map((item, idx) => ({ ...item, rank: idx + 1 }));

    expect(fastItems).toHaveLength(1);
    expect(fastItems[0]!.subject.id).toBe(allowedInteractionId);
    expect(fastItems[0]!.resolverAudience?.createdByAgentName).toBe("Question Asker");
    expect(fastItems[0]!.originAgentName).toBe("Question Asker");
    expect(fastItems).toEqual(fullQuestionItems);

    const sqlText = queries.map((q) => q.query).join("\n");
    expect(sqlText).not.toMatch(/\bfrom\s+"approvals"\b/i);
    expect(sqlText).not.toMatch(/\bfrom\s+"join_requests"\b/i);
    expect(sqlText).not.toMatch(/\bfrom\s+"budget_incidents"\b/i);
    expect(sqlText).not.toMatch(/\bfrom\s+"issue_recovery_actions"\b/i);
    expect(sqlText).not.toMatch(/\bfrom\s+"heartbeat_runs"\b/i);
    expect(sqlText).not.toMatch(/\bfrom\s+"decisions"\b/i);
    expect(sqlText).not.toMatch(/\bfrom\s+"issue_relations"\b/i);

    const audienceContextQueries = queries.filter((q) => /audience_parent_1/i.test(q.query));
    expect(audienceContextQueries).toHaveLength(1);
    expect(JSON.stringify(audienceContextQueries[0]!.params)).not.toContain(deniedIssueId);
    expect(JSON.stringify(audienceContextQueries[0]!.params)).toContain(allowedIssueId);
  });

  it("enforces dismissals, explicit addresseeUserId, invokable addresseeAgentId, and snooze/archive filtering", async () => {
    const issueId = randomUUID();
    const dismissedInteractionId = randomUUID();
    const otherUserInteractionId = randomUUID();
    const agentAddressedInteractionId = randomUUID();
    const snoozedInteractionId = randomUUID();
    const archivedInteractionId = randomUUID();
    const createdAt = new Date(FIXED_NOW_MS - 120_000);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Filtering test task",
      identifier: "TQ-20",
      status: "in_progress",
      createdByUserId: viewerUserId,
      createdAt,
      updatedAt: createdAt,
    });
    await db.insert(issueThreadInteractions).values([
      {
        id: dismissedInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Dismissed question",
        payload: questionPayload("q1", "Already dismissed"),
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: otherUserInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Other user question",
        payload: questionPayload("q2", "For someone else"),
        addresseeUserId: otherUserId,
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: agentAddressedInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Agent addressed question",
        payload: questionPayload("q3", "For agent"),
        addresseeAgentId: invokableAgentId,
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: snoozedInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Snoozed question",
        payload: questionPayload("q4", "Snoozed"),
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: archivedInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Archived question",
        payload: questionPayload("q5", "Archived"),
        createdByAgentId: creatorAgentId,
        createdAt,
        updatedAt: createdAt,
      },
    ]);

    const svc = attentionService(db, { now: () => FIXED_NOW_MS });
    const beforeDismiss = await svc.taskQuestions(companyId, [issueId], {
      actor,
      userId: viewerUserId,
      precomputedReadCondition: sql<boolean>`true`,
    });
    const dismissedItem = beforeDismiss.find((item) => item.subject.id === dismissedInteractionId);
    expect(dismissedItem).toBeDefined();
    expect(beforeDismiss.some((item) => item.subject.id === otherUserInteractionId)).toBe(false);
    expect(beforeDismiss.some((item) => item.subject.id === agentAddressedInteractionId)).toBe(false);

    await db.insert(inboxDismissals).values({
      companyId,
      userId: viewerUserId,
      itemKey: dismissedItem!.dismissalKey,
      kind: "dismiss",
      dismissedAt: new Date(FIXED_NOW_MS - 30_000),
      fingerprint: dismissedItem!.changeFingerprint,
    });
    await db.insert(decisionTriage).values({
      companyId,
      sourceKind: "issue_thread_interaction",
      sourceId: snoozedInteractionId,
      snoozedUntil: new Date(FIXED_NOW_MS + 3_600_000),
      setByType: "user",
      setByUserId: viewerUserId,
    });
    await db.insert(decisionRetention).values({
      companyId,
      sourceKind: "issue_thread_interaction",
      sourceId: archivedInteractionId,
      sourceActivityAt: createdAt,
      archivedAt: new Date(FIXED_NOW_MS - 10_000),
    }).onConflictDoUpdate({
      target: [decisionRetention.companyId, decisionRetention.sourceKind, decisionRetention.sourceId],
      set: { archivedAt: new Date(FIXED_NOW_MS - 10_000) },
    });

    const { result: afterFiltering, queries } = await captureClientQueries(db, () =>
      svc.taskQuestions(companyId, [issueId], {
        actor,
        userId: viewerUserId,
        precomputedReadCondition: sql<boolean>`true`,
      }),
    );

    expect(afterFiltering).toEqual([]);
    const sqlText = queries.map((q) => q.query).join("\n");
    expect(sqlText).not.toMatch(/\bfrom\s+"decision_training_examples"\b/i);
    expect(sqlText).not.toMatch(/\binsert\s+into\s+"decision_queues"\b/i);
    expect(sqlText).not.toMatch(/\binsert\s+into\s+"decision_queue_items"\b/i);
    expect(sqlText).not.toMatch(/\binsert\s+into\s+"decision_triage_events"\b/i);
    expect(sqlText).not.toMatch(/\binsert\s+into\s+"decision_retention"\b/i);
    expect(sqlText).not.toMatch(/\binsert\s+into\s+"activity_log"\b/i);
  });

  it("matches attentionService.list parity for stale escalation, not_creator policy, and mixed visible/hidden items", async () => {
    const issueId = randomUUID();
    const staleInteractionId = randomUUID();
    const hiddenArchivedInteractionId = randomUUID();
    const staleCreatedAt = new Date(FIXED_NOW_MS - 45 * 86_400_000);
    const recentCreatedAt = new Date(FIXED_NOW_MS - 30_000);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Mixed stale parity task",
      identifier: "TQ-30",
      status: "in_progress",
      createdByUserId: otherUserId,
      createdAt: staleCreatedAt,
      updatedAt: recentCreatedAt,
    });
    await db.insert(issueThreadInteractions).values([
      {
        id: staleInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "pause",
        title: "Stale escalated question",
        payload: questionPayload("stale-q", "Needs escalation"),
        addresseeUserId: otherUserId,
        createdByAgentId: creatorAgentId,
        requestedResolverPolicy: "not_creator",
        effectiveResolverPolicy: "not_creator",
        effectiveResolverPolicySource: "company_cap",
        resolverPolicyProvenance: "explicit",
        createdAt: staleCreatedAt,
        updatedAt: staleCreatedAt,
      },
      {
        id: hiddenArchivedInteractionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Archived sibling question",
        payload: questionPayload("hidden-q", "Archived sibling"),
        createdByAgentId: creatorAgentId,
        createdAt: recentCreatedAt,
        updatedAt: recentCreatedAt,
      },
    ]);
    await db.insert(decisionRetention).values({
      companyId,
      sourceKind: "issue_thread_interaction",
      sourceId: hiddenArchivedInteractionId,
      sourceActivityAt: recentCreatedAt,
      archivedAt: new Date(FIXED_NOW_MS - 5_000),
    });

    const svc = attentionService(db, { now: () => FIXED_NOW_MS });
    const scopedReadCondition = sql<boolean>`${issues.id} = ${issueId}`;
    const fastItems = await svc.taskQuestions(companyId, [issueId], {
      actor,
      userId: viewerUserId,
      precomputedReadCondition: scopedReadCondition,
    });
    const fullFeed = await svc.list(companyId, {
      actor,
      userId: viewerUserId,
      precomputedReadCondition: scopedReadCondition,
      all: true,
      allowUnscopedAll: true,
    });
    const fullQuestionItems = fullFeed.items
      .filter((item) => item.sourceKind === "issue_thread_interaction" && item.relatedIssue?.id === issueId)
      .map((item, idx) => ({ ...item, rank: idx + 1 }));

    expect(fastItems).toHaveLength(1);
    expect(fastItems[0]!.subject.id).toBe(staleInteractionId);
    expect(fastItems[0]!.stale).toEqual({ reason: "aged" });
    expect(fastItems[0]!.audience.kind).toBe("company");
    expect(fastItems[0]!.resolverAudience?.effectiveResolverPolicy).toBe("not_creator");
    expect(fastItems[0]!.resolverAudience?.createdByAgentName).toBe("Question Asker");
    expect(fastItems).toEqual(fullQuestionItems);
  });

  it("drops a question that is archived concurrently between summary enrichment and syncItems", async () => {
    const issueId = randomUUID();
    const racingInteractionId = randomUUID();
    const createdAt = new Date(FIXED_NOW_MS - 45_000);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Concurrent archive parity task",
      identifier: "TQ-40",
      status: "in_progress",
      createdByUserId: viewerUserId,
      createdAt,
      updatedAt: createdAt,
    });
    await db.insert(issueThreadInteractions).values({
      id: racingInteractionId,
      companyId,
      issueId,
      kind: "ask_user_questions",
      status: "pending",
      title: "Racing archived question",
      payload: questionPayload("race-q", "Will archive mid-read"),
      createdByAgentId: creatorAgentId,
      createdAt,
      updatedAt: createdAt,
    });

    const client = db.$client as unknown as { unsafe: (...args: unknown[]) => unknown };
    const rawUnsafe = client.unsafe;
    const origUnsafe = rawUnsafe.bind(client);
    let injectedArchive = false;
    client.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
      const pending = origUnsafe(query, params, opts) as { values?: () => Promise<unknown> };
      if (
        !injectedArchive
        && typeof query === "string"
        && /from\s+"decision_retention"/i.test(query)
        && /"archived_at"\s+is\s+not\s+null/i.test(query)
        && typeof pending.values === "function"
      ) {
        injectedArchive = true;
        const origValues = pending.values.bind(pending);
        pending.values = async () => {
          const rows = await origValues();
          await origUnsafe(
            `insert into "decision_retention" ("company_id", "source_kind", "source_id", "source_activity_at", "archived_at") values ($1, $2, $3, $4, $5)`,
            [
              companyId,
              "issue_thread_interaction",
              racingInteractionId,
              createdAt.toISOString(),
              new Date(FIXED_NOW_MS - 1_000).toISOString(),
            ],
          );
          return rows;
        };
      }
      return pending;
    };

    try {
      const svc = attentionService(db, { now: () => FIXED_NOW_MS });
      const items = await svc.taskQuestions(companyId, [issueId], {
        actor,
        userId: viewerUserId,
        precomputedReadCondition: sql<boolean>`${issues.id} = ${issueId}`,
      });
      expect(injectedArchive).toBe(true);
      expect(items).toEqual([]);
    } finally {
      client.unsafe = rawUnsafe;
    }
  });
});
