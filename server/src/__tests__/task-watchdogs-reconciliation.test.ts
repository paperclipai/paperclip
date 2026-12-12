import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  companies,
  createDb, applyPendingMigrations,
  documents,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  issueWatchdogs,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { taskWatchdogService } from "../services/task-watchdogs.ts";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WATCHDOG_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres task watchdog reconciliation tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("task watchdog reconciliation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-task-watchdogs-reconciliation-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(issueThreadInteractions);
    await db.delete(issueWorkProducts);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueWatchdogs);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Watchdog Co",
      issuePrefix: `WD${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
      issueCounter: 0,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name: "Watchdog Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return id;
  }

  let nextFixtureIssueNumber = 10_000;
  async function seedIssue(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    const issueNumber = ++nextFixtureIssueNumber;
    await db.insert(issues).values({
      id,
      companyId,
      title: "Watched issue",
      status: overrides.status ?? "done",
      priority: "medium",
      identifier: `WDOG-${issueNumber}`,
      issueNumber,
      parentId: overrides.parentId,
      createdAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    return id;
  }

  async function seedWatchdog(companyId: string, issueId: string, agentId: string) {
    const [row] = await db.insert(issueWatchdogs).values({
      companyId,
      issueId,
      watchdogAgentId: agentId,
      instructions: "Verify stopped work.",
      status: "active",
    }).returning();
    return row;
  }

  function createService() {
    const wakes: Array<{ agentId: string; opts: Record<string, unknown> | undefined }> = [];
    const service = taskWatchdogService(db, {
      enqueueWakeup: async (agentId, opts) => {
        wakes.push({ agentId, opts });
        return { id: randomUUID() };
      },
    });
    return { service, wakes };
  }

  it("reopens a done user-assigned watchdog for a new stop fingerprint", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const sourceId = await seedIssue(companyId, { status: "done" });
    const childId = await seedIssue(companyId, { parentId: sourceId, status: "done" });
    await seedWatchdog(companyId, sourceId, agentId);
    const { service, wakes } = createService();
    await service.reconcileTaskWatchdogs({ companyId });
    const [first] = await db.select().from(issueWatchdogs).where(eq(issueWatchdogs.issueId, sourceId));
    await db.update(issues).set({
      status: "done", assigneeAgentId: null, assigneeUserId: "watchdog-reviewer",
    }).where(eq(issues.id, first!.watchdogIssueId!));
    await service.reconcileTaskWatchdogs({ companyId });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, childId));

    expect(await service.reconcileTaskWatchdogs({ companyId })).toMatchObject({ triggered: 1 });
    const [reopened] = await db.select().from(issues).where(eq(issues.id, first!.watchdogIssueId!));
    expect(reopened).toMatchObject({ status: "todo", assigneeAgentId: agentId, assigneeUserId: null });
    expect(reopened!.originFingerprint).not.toBe(first!.lastObservedFingerprint);
    expect(wakes).toHaveLength(2);
  });

  it("does not reopen a review when the subtree returns to a stop reviewed earlier", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const sourceId = await seedIssue(companyId, { status: "done" });
    const childId = await seedIssue(companyId, { parentId: sourceId, status: "done" });
    await seedWatchdog(companyId, sourceId, agentId);
    const { service, wakes } = createService();
    const finishReview = async () => {
      const [row] = await db.select().from(issueWatchdogs).where(eq(issueWatchdogs.issueId, sourceId));
      await db.update(issues).set({
        status: "done", assigneeAgentId: null, assigneeUserId: "watchdog-reviewer",
      }).where(eq(issues.id, row!.watchdogIssueId!));
      await service.reconcileTaskWatchdogs({ companyId });
    };

    expect(await service.reconcileTaskWatchdogs({ companyId })).toMatchObject({ triggered: 1 });
    await finishReview();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, childId));
    expect(await service.reconcileTaskWatchdogs({ companyId })).toMatchObject({ triggered: 1 });
    await finishReview();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, childId));

    expect(await service.reconcileTaskWatchdogs({ companyId })).toMatchObject({ triggered: 0, alreadyReviewed: 1 });
    expect(wakes).toHaveLength(2);
    const [row] = await db.select().from(issueWatchdogs).where(eq(issueWatchdogs.issueId, sourceId));
    expect(row!.lastReviewedStopSnapshot).toMatchObject({ version: 3 });
    expect((row!.lastReviewedStopSnapshot as { entries: unknown[] }).entries).toHaveLength(2);
  });

  it("keeps a review another reconciliation saved after this one loaded the watchdog", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const sourceId = await seedIssue(companyId, { status: "done" });
    await seedIssue(companyId, { parentId: sourceId, status: "done" });
    await seedWatchdog(companyId, sourceId, agentId);
    expect(await createService().service.reconcileTaskWatchdogs({ companyId })).toMatchObject({ triggered: 1 });
    const [observed] = await db.select().from(issueWatchdogs).where(eq(issueWatchdogs.issueId, sourceId));
    await db.update(issues).set({
      status: "done", assigneeAgentId: null, assigneeUserId: "watchdog-reviewer",
    }).where(eq(issues.id, observed!.watchdogIssueId!));

    const otherFingerprint = `task_watchdog_stop:${"a".repeat(64)}`;
    let otherSave: Promise<unknown> | null = null;
    const saveOtherReview = () => otherSave ??= db.update(issueWatchdogs).set({
      lastReviewedFingerprint: otherFingerprint,
      lastReviewedStopSnapshot: {
        version: 3,
        entries: [{ fingerprint: otherFingerprint, snapshot: null, reviewedAt: new Date().toISOString() }],
      },
    }).where(eq(issueWatchdogs.id, observed!.id)).then(() => undefined);
    const overlappingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof db.transaction>) => {
            await saveOtherReview();
            return target.transaction(...args);
          };
        }
        if (prop === "update") {
          return (table: Parameters<typeof db.update>[0]) => {
            const builder = target.update(table);
            if (table !== issueWatchdogs) return builder;
            return {
              set: (values: Parameters<typeof builder.set>[0]) => {
                const query = builder.set(values);
                const execute = query.execute.bind(query);
                query.execute = (async (...args: Parameters<typeof execute>) => {
                  await saveOtherReview();
                  return execute(...args);
                }) as typeof query.execute;
                return query;
              },
            };
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const service = taskWatchdogService(overlappingDb, { enqueueWakeup: async () => ({ id: randomUUID() }) });

    expect(await service.reconcileTaskWatchdogs({ companyId })).toMatchObject({ triggered: 0, alreadyReviewed: 1 });
    expect(otherSave).not.toBeNull();
    const [row] = await db.select().from(issueWatchdogs).where(eq(issueWatchdogs.issueId, sourceId));
    expect((row!.lastReviewedStopSnapshot as { entries: Array<{ fingerprint: string }> }).entries
      .map((entry) => entry.fingerprint)).toEqual([otherFingerprint, observed!.lastObservedFingerprint]);
  });

  it.each(["batch", "ancestors"] as const)("isolates a failed watchdog and retries it on the next %s reconciliation", async (mode) => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const foreignAgentId = await seedAgent(otherCompanyId);
    const sourceId = await seedIssue(companyId, { status: "done" });
    const childId = await seedIssue(companyId, { parentId: sourceId, status: "done" });
    const broken = await seedWatchdog(companyId, childId, foreignAgentId);
    await seedWatchdog(companyId, sourceId, agentId);
    const { service, wakes } = createService();
    const reconcile = () => mode === "batch"
      ? service.reconcileTaskWatchdogs({ companyId })
      : service.reconcileForIssueAndAncestors(companyId, childId);

    expect(await reconcile()).toMatchObject({ checked: 2, triggered: 1, failed: 1 });
    expect(wakes).toHaveLength(1);
    const [failed] = await db.select().from(issueWatchdogs).where(eq(issueWatchdogs.id, broken!.id));
    expect(failed).toMatchObject({ status: "active", triggerCount: 0, lastReviewedFingerprint: null });

    await db.update(issueWatchdogs).set({ watchdogAgentId: agentId }).where(eq(issueWatchdogs.id, broken!.id));
    expect(await reconcile()).toMatchObject({ checked: 2, triggered: 1, failed: 0 });
    expect(wakes).toHaveLength(2);
    expect(wakes.every((wake) => wake.agentId === agentId)).toBe(true);
  });
});
