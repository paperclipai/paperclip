import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  companySecretBindings,
  companySecrets,
  companySecretVersions,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issueInboxArchives,
  issues,
  projects,
  routineRuns,
  routines,
  routineTriggers,
  routineWebhookTestReceipts,
  secretAccessEvents,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { routineService } from "../services/routines.ts";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ROUTINES_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const originalSecretsProviderEnv = process.env.PAPERCLIP_SECRETS_PROVIDER;
const originalPaperclipApiUrlEnv = process.env.PAPERCLIP_API_URL;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres webhook fire bookkeeping tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function dispatchedRun<T extends object>(result: T): Extract<T, { id: string }> {
  if (!("id" in result)) throw new Error(`Expected a routine run, got ${JSON.stringify(result)}`);
  return result as Extract<T, { id: string }>;
}

describeEmbeddedPostgres("webhook fire bookkeeping", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    process.env.PAPERCLIP_API_URL = "http://localhost:3100";
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-fire-bookkeeping-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (originalSecretsProviderEnv === undefined) {
      delete process.env.PAPERCLIP_SECRETS_PROVIDER;
    } else {
      process.env.PAPERCLIP_SECRETS_PROVIDER = originalSecretsProviderEnv;
    }
    await db.delete(activityLog);
    await db.delete(issueInboxArchives);
    await db.delete(secretAccessEvents);
    await db.delete(companySecretBindings);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(routineRuns);
    await db.delete(routineWebhookTestReceipts);
    await db.delete(routineTriggers);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(routines);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (originalPaperclipApiUrlEnv === undefined) {
      delete process.env.PAPERCLIP_API_URL;
    } else {
      process.env.PAPERCLIP_API_URL = originalPaperclipApiUrlEnv;
    }
  });

  async function seedFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: randomUUID(),
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Routines",
      status: "in_progress",
    });

    const svc = routineService(db, {
      heartbeat: {
        wakeup: async (wakeupAgentId, wakeupOpts) => {
          const issueId =
            (typeof wakeupOpts.payload?.issueId === "string" && wakeupOpts.payload.issueId) ||
            (typeof wakeupOpts.contextSnapshot?.issueId === "string" && wakeupOpts.contextSnapshot.issueId) ||
            null;
          if (!issueId) return null;
          const issue = await db
            .select({ responsibleUserId: issues.responsibleUserId })
            .from(issues)
            .where(eq(issues.id, issueId))
            .then((rows) => rows[0] ?? null);
          const queuedRunId = randomUUID();
          await db.insert(heartbeatRuns).values({
            id: queuedRunId,
            companyId,
            agentId: wakeupAgentId,
            invocationSource: wakeupOpts.source ?? "assignment",
            triggerDetail: wakeupOpts.triggerDetail ?? null,
            status: "queued",
            responsibleUserId: issue?.responsibleUserId ?? null,
            contextSnapshot: { ...(wakeupOpts.contextSnapshot ?? {}), issueId },
          });
          await db
            .update(issues)
            .set({ executionRunId: queuedRunId, executionLockedAt: new Date() })
            .where(eq(issues.id, issueId));
          return { id: queuedRunId };
        },
      },
    });
    const routine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "webhook bookkeeping",
        description: "Record webhook fires durably",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      {},
    );
    return { companyId, agentId, routine, svc };
  }

  async function createBearerTrigger(f: Awaited<ReturnType<typeof seedFixture>>, opts?: { setupPending?: boolean }) {
    return f.svc.createTrigger(
      f.routine.id,
      {
        kind: "webhook",
        enabled: true,
        signingMode: "bearer",
        replayWindowSec: 300,
        setupPending: opts?.setupPending === true,
      },
      { requester: null },
    );
  }

  it("records exactly one run row and trigger bookkeeping for an accepted fire", async () => {
    const f = await seedFixture();
    const configured = await createBearerTrigger(f);
    const run = dispatchedRun(await f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: `Bearer ${configured.secretMaterial!.webhookSecret}`,
      payload: { event: "build.failed" },
    }));
    expect(run.source).toBe("webhook");
    expect(run.triggerId).toBe(configured.trigger.id);
    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBeNull();
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, f.routine.id));
    expect(runs).toHaveLength(1);
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, configured.trigger.id));
    expect(trigger!.lastFiredAt).not.toBeNull();
    const [routine] = await db.select().from(routines).where(eq(routines.id, f.routine.id));
    expect(routine!.lastTriggeredAt).not.toBeNull();
    const receipts = await db.select().from(activityLog).where(eq(activityLog.action, "routine.webhook_received"));
    expect(receipts).toHaveLength(1);
  });

  it("coalesced fires keep one run row per delivery with the coalesce target recorded", async () => {
    const f = await seedFixture();
    const configured = await createBearerTrigger(f);
    const first = dispatchedRun(await f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: `Bearer ${configured.secretMaterial!.webhookSecret}`,
      payload: { event: "build.failed" },
    }));
    expect(first.status).toBe("issue_created");
    const second = dispatchedRun(await f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: `Bearer ${configured.secretMaterial!.webhookSecret}`,
      payload: { event: "build.failed" },
    }));
    expect(second.status).toBe("coalesced");
    expect(second.coalescedIntoRunId).toBe(first.id);
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, f.routine.id));
    expect(runs).toHaveLength(2);
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, configured.trigger.id));
    expect(trigger!.lastFiredAt).not.toBeNull();
  });

  it("replays with the same delivery key return the original run without a second row", async () => {
    const f = await seedFixture();
    const configured = await createBearerTrigger(f);
    const idempotencyKey = `delivery-${randomUUID()}`;
    const first = dispatchedRun(await f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: `Bearer ${configured.secretMaterial!.webhookSecret}`,
      idempotencyKey,
      payload: { event: "build.failed" },
    }));
    const replay = dispatchedRun(await f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: `Bearer ${configured.secretMaterial!.webhookSecret}`,
      idempotencyKey,
      payload: { event: "build.failed" },
    }));
    expect(replay.id).toBe(first.id);
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, f.routine.id));
    expect(runs).toHaveLength(1);
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, configured.trigger.id));
    expect(trigger!.lastFiredAt).not.toBeNull();
  });

  it("rejected fires record no run row and leave trigger bookkeeping untouched", async () => {
    const f = await seedFixture();
    const configured = await createBearerTrigger(f);
    await expect(f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: "Bearer wrong-secret",
      payload: { event: "build.failed" },
    })).rejects.toMatchObject({ status: 401 });
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, f.routine.id));
    expect(runs).toHaveLength(0);
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, configured.trigger.id));
    expect(trigger!.lastFiredAt).toBeNull();
    const receipts = await db.select().from(activityLog).where(eq(activityLog.action, "routine.webhook_rejected"));
    expect(receipts).toHaveLength(1);
  });

  it("setup-pending test fires record no run row", async () => {
    const f = await seedFixture();
    const configured = await createBearerTrigger(f, { setupPending: true });
    const result = await f.svc.firePublicTrigger(configured.trigger.publicId!, {
      authorizationHeader: `Bearer ${configured.secretMaterial!.webhookSecret}`,
      payload: { event: "build.failed" },
    });
    expect("id" in result).toBe(false);
    expect(result).toMatchObject({ status: "test_received", test: true });
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, f.routine.id));
    expect(runs).toHaveLength(0);
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, configured.trigger.id));
    expect(trigger!.lastFiredAt).toBeNull();
  });
});
