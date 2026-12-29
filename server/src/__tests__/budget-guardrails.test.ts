import { captureRunSpans } from "./helpers/capture-run-spans.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  approvals,
  browserUseRuns,
  browserUseSessions,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  budgetRunAttempts,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  projects,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import { AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";
import { aiConnectionRoutes } from "../routes/ai-connections.js";
import {
  assertCompanyAiBillingPolicyAllowsConnection,
  assertCompanyAiBillingPolicyAllowsRunEnv,
} from "../services/ai-billing-policy.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { budgetService, classifyRunAttemptTrigger } from "../services/budgets.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import {
  emergencyResumeCompany,
  emergencyStopCompany,
  getCompanyStopStatus,
} from "../services/company-emergency-stop.js";
import { resolveExecutionRunAdapterConfig } from "../services/heartbeat/run-preparation.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_BUDGET_GUARDRAILS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl
  ? { supported: true, reason: undefined }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createTestApp(
  db: ReturnType<typeof createDb>,
  actor: {
    userId: string;
    companyIds: string[];
    membershipRole?: "owner" | "admin" | "member" | "viewer";
    isInstanceAdmin?: boolean;
  },
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: actor.userId,
      companyIds: actor.companyIds,
      isInstanceAdmin: actor.isInstanceAdmin ?? false,
      source: "session",
      memberships: actor.companyIds.map((companyId) => ({
        companyId,
        membershipRole: actor.membershipRole ?? "owner",
        status: "active",
      })),
    };
    next();
  });
  app.use("/api/companies", companyRoutes(db));
  app.use("/api", aiConnectionRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("budget guardrails: attempted-run cap, emergency stop, and AI billing policy", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-budget-guardrails-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(budgetReservations);
    await db.delete(budgetRunAttempts);
    await db.delete(budgetIncidents);
    await db.delete(approvals);
    await db.delete(budgetPolicies);
    await db.delete(browserUseRuns);
    await db.delete(browserUseSessions);
    await db.delete(environmentLeases);
    await db.delete(environments);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(toolConnectionInstalls);
    await db.delete(connectionGrants);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companyMemberships);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(overrides?: { aiBillingPolicy?: "allow_paid" | "subscription_only" }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Guardrails Co",
      issuePrefix: `G${companyId.slice(0, 5).toUpperCase()}`,
      budgetMonthlyCents: 25000,
      aiBillingPolicy: overrides?.aiBillingPolicy ?? "allow_paid",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Guardrails Agent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
    });
    return { companyId, agentId };
  }

  describe("1. Attempted-run cap in budget_policies", () => {
    it("counts pre-lease attempts atomically across triggers, hard-stops at cap, survives restart, and rolls off after window", async () => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const budgets = budgetService(db);

      expect(classifyRunAttemptTrigger({ invocationSource: "on_demand" })).toBe("manual");
      expect(classifyRunAttemptTrigger({ invocationSource: "timer" })).toBe("scheduled");
      expect(classifyRunAttemptTrigger({ invocationSource: "assignment" })).toBe("delegated");
      expect(classifyRunAttemptTrigger({ invocationSource: "webhook" })).toBe("webhook");
      expect(classifyRunAttemptTrigger({ invocationSource: "on_demand", isRetry: true })).toBe("retried");

      const policy = await budgets.upsertPolicy(
        companyId,
        {
          scopeType: "company",
          scopeId: companyId,
          metric: "attempted_runs",
          windowKind: "rolling_72h",
          amount: 3,
          warnPercent: 66,
          hardStopEnabled: true,
        },
        "user-1",
      );
      expect(policy.metric).toBe("attempted_runs");
      expect(policy.windowKind).toBe("rolling_72h");
      expect(policy.amount).toBe(3);

      // Must NOT overwrite companies.budgetMonthlyCents
      const [companyRow] = await db.select({ budgetMonthlyCents: companies.budgetMonthlyCents }).from(companies).where(eq(companies.id, companyId));
      expect(companyRow.budgetMonthlyCents).toBe(25000);

      // Insert an old attempt outside the 72h rolling window — must NOT count
      const oldTime = new Date(Date.now() - 80 * 60 * 60 * 1000);
      await db.insert(budgetRunAttempts).values({
        companyId,
        agentId,
        triggerKind: "scheduled",
        outcome: "admitted",
        attemptedAt: oldTime,
      });

      const a1 = await budgets.recordRunAttempt(companyId, {
        agentId,
        triggerKind: "manual",
      });
      expect(a1.allowed).toBe(true);

      const a2 = await budgets.recordRunAttempt(companyId, {
        agentId,
        triggerKind: "scheduled",
      });
      expect(a2.allowed).toBe(true);

      // Pre-lease failure counts toward cap and reaches 3/3 -> hard stop & pause
      const run3Id = randomUUID();
      await db.insert(heartbeatRuns).values({ id: run3Id, companyId, agentId, status: "running" });
      const a3 = await budgets.recordRunAttempt(companyId, {
        agentId,
        heartbeatRunId: run3Id,
        triggerKind: "pre_lease_failed",
        outcome: "pre_lease_failed",
      });
      expect(a3.allowed).toBe(true);

      // The admitted attempt that filled the cap must NOT block itself during reserveRunBudget -> evaluateAdmission
      const selfAdmission = await budgets.evaluateAdmission(companyId, agentId, { runId: run3Id });
      expect(selfAdmission.block).toBeNull();

      // Simulate restart with fresh service instance
      const restartedBudgets = budgetService(db);
      const a4 = await restartedBudgets.recordRunAttempt(companyId, {
        agentId,
        triggerKind: "retried",
      });
      expect(a4.allowed).toBe(false);
      expect(a4.block?.reason).toContain("attempted-run cap");

      const overview = await restartedBudgets.overview(companyId);
      const summary = overview.policies.find((p) => p.metric === "attempted_runs")!;
      expect(summary.observedAmount).toBe(3);
      expect(summary.status).toBe("hard_stop");
      expect(summary.paused).toBe(true);
      expect(summary.attemptBreakdown).toEqual({
        manual: 1,
        scheduled: 1,
        delegated: 0,
        webhook: 0,
        retried: 0,
        preLeaseFailed: 1,
      });
      expect(summary.oldestAttemptExpiresAt).toBeInstanceOf(Date);
      expect(overview.activeIncidents).toHaveLength(1);
      expect(overview.activeIncidents[0].metric).toBe("attempted_runs");
      expect(overview.activeIncidents[0].thresholdType).toBe("hard");

      // Raise cap & resume via incident resolution
      await restartedBudgets.resolveIncident(
        companyId,
        overview.activeIncidents[0].id,
        { action: "raise_budget_and_resume", amount: 6 },
        "user-1",
      );

      const afterResume = await restartedBudgets.recordRunAttempt(companyId, {
        agentId,
        triggerKind: "webhook",
      });
      expect(afterResume.allowed).toBe(true);

      // Switching rolling window updates the canonical attempted_runs policy in place (no duplicate)
      const switched = await restartedBudgets.upsertPolicy(
        companyId,
        {
          scopeType: "company",
          scopeId: companyId,
          metric: "attempted_runs",
          windowKind: "rolling_24h",
          amount: 6,
        },
        "user-1",
      );
      expect(switched.windowKind).toBe("rolling_24h");
      const allRunCapPolicies = (await restartedBudgets.listPolicies(companyId)).filter(
        (p) => p.metric === "attempted_runs",
      );
      expect(allRunCapPolicies).toHaveLength(1);

      // Concurrent burst admission cannot exceed the remaining cap (cap=6, observed=4 -> only 2 more allowed)
      const burstResults = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          restartedBudgets.recordRunAttempt(companyId, {
            agentId,
            triggerKind: idx % 2 === 0 ? "scheduled" : "delegated",
          }),
        ),
      );
      expect(burstResults.filter((r) => r.allowed)).toHaveLength(2);
      expect(burstResults.filter((r) => !r.allowed)).toHaveLength(3);
    });

    it("permits an agent-scoped cap of 1 to reserve budget for attempt #1 while blocking attempt #2", async () => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const budgets = budgetService(db);

      await budgets.upsertPolicy(
        companyId,
        {
          scopeType: "agent",
          scopeId: agentId,
          metric: "attempted_runs",
          windowKind: "rolling_24h",
          amount: 1,
          hardStopEnabled: true,
        },
        "user-1",
      );

      const run1Id = randomUUID();
      await db.insert(heartbeatRuns).values({ id: run1Id, companyId, agentId, status: "running" });

      // Attempt #1 fills the cap of 1 and pauses the agent for subsequent work
      const attempt1 = await budgets.recordRunAttempt(companyId, {
        agentId,
        heartbeatRunId: run1Id,
        triggerKind: "manual",
      });
      expect(attempt1.allowed).toBe(true);

      // Attempt #1 must STILL pass reserveRunBudget without blocking itself
      const reservation = await reserveRunBudget(db, companyId, run1Id, null);
      expect(reservation.runId).toBe(run1Id);

      // Reconciling the scope after attempt #1 fills the cap must NOT cancel
      // the already-admitted in-flight run.
      await budgets.reconcileScope(companyId, "agent", agentId);
      const [run1AfterEval] = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run1Id));
      expect(run1AfterEval?.status).toBe("running");

      // Attempt #2 is blocked pre-lease
      const run2Id = randomUUID();
      await db.insert(heartbeatRuns).values({ id: run2Id, companyId, agentId, status: "queued" });
      const attempt2 = await budgets.recordRunAttempt(companyId, {
        agentId,
        heartbeatRunId: run2Id,
        triggerKind: "manual",
      });
      expect(attempt2.allowed).toBe(false);

      // Rolling windows are rejected on non-attempted_runs metrics
      await expect(
        budgets.upsertPolicy(
          companyId,
          {
            scopeType: "company",
            scopeId: companyId,
            metric: "billed_cents",
            windowKind: "rolling_24h",
            amount: 1000,
          },
          "user-1",
        ),
      ).rejects.toMatchObject({ status: 422 });

      // Companies without any attempted_runs policy do not accumulate pre-lease rows
      const capless = await seedCompanyAndAgent();
      await budgets.markRunAttemptPreLeaseFailed(capless.companyId, {
        agentId: capless.agentId,
        triggerKind: "manual",
      });
      const caplessRows = await db
        .select({ id: budgetRunAttempts.id })
        .from(budgetRunAttempts)
        .where(eq(budgetRunAttempts.companyId, capless.companyId));
      expect(caplessRows).toHaveLength(0);
    });
  });

  describe("2. Company Emergency STOP + Live Stop-Verification API", () => {
    it("stops runs, browser sessions, leases, persists across restarts, verifies proof, and enforces authz", async () => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const issueId = randomUUID();
      const connectionId = randomUUID();
      const grantId = randomUUID();
      const envId = randomUUID();
      const runQueuedId = randomUUID();
      const runRunningId = randomUUID();
      const runRetryId = randomUUID();
      const localLeaseId = randomUUID();
      const sandboxLeaseId = randomUUID();

      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Active work",
        status: "in_progress",
      });
      await db.insert(heartbeatRuns).values([
        { id: runQueuedId, companyId, agentId, status: "queued" },
        { id: runRunningId, companyId, agentId, status: "running" },
        { id: runRetryId, companyId, agentId, status: "scheduled_retry" },
      ]);
      const appId = randomUUID();
      await db.insert(toolApplications).values({
        id: appId,
        companyId,
        name: "Browser Use App",
        type: "rest_api",
      });
      await db.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId: appId,
        uid: `browser-use-${connectionId.slice(0, 8)}`,
        name: "Browser Use",
        connectionPurpose: "tool",
        transport: "rest_api",
        config: {},
      });
      await db.insert(connectionGrants).values({
        id: grantId,
        companyId,
        connectionId,
        kind: "organization",
        credentialSecretRefs: [],
      });
      await db.insert(browserUseSessions).values({
        companyId,
        issueId,
        agentId,
        connectionId,
        grantId,
        status: "running",
      });
      await db.insert(environments).values({
        id: envId,
        name: "Daytona Sandbox",
        driver: "sandbox",
      });
      await db.insert(environmentLeases).values([
        {
          id: localLeaseId,
          companyId,
          environmentId: envId,
          heartbeatRunId: runRunningId,
          status: "active",
          provider: "local",
          providerLeaseId: null,
        },
        {
          id: sandboxLeaseId,
          companyId,
          environmentId: envId,
          heartbeatRunId: runRunningId,
          status: "active",
          provider: "daytona",
          providerLeaseId: "daytona-sbx-123",
        },
      ]);

      // Viewer must be rejected with 403
      const viewerApp = createTestApp(db, {
        userId: "viewer-1",
        companyIds: [companyId],
        membershipRole: "viewer",
      });
      const viewerRes = await request(viewerApp)
        .post(`/api/companies/${companyId}/emergency-stop`)
        .send({ reason: "viewer attempt" });
      expect(viewerRes.status).toBe(403);

      // Owner triggers Emergency STOP
      const spans = captureRunSpans();
      const status = await emergencyStopCompany(db, companyId, {
        reason: "Pilot stop verification",
        actor: { actorType: "user", actorId: "owner-1" },
      });

      expect(spans().filter(span => span.name === "Process task run")).toHaveLength(3);
      expect(status.emergencyStopped).toBe(true);
      expect(status.admissionBlocked).toBe(true);
      expect(status.stopReason).toBe("Pilot stop verification");
      expect(status.stoppedAt).toBeInstanceOf(Date);
      expect(status.queuedRuns).toBe(0);
      expect(status.scheduledRetryRuns).toBe(0);
      expect(status.activeRuns).toBe(0);
      expect(status.activeBrowserSessions).toBe(0);
      // Local lease released immediately (1 termination receipt), Daytona sandbox marked pending_cleanup (1 live unconfirmed)
      expect(status.terminationReceipts).toBe(1);
      expect(status.liveProviderSandboxes).toBe(1);
      expect(status.unconfirmedLeases).toHaveLength(1);
      expect(status.unconfirmedLeases[0].providerLeaseId).toBe("daytona-sbx-123");
      expect(status.verifiedStopped).toBe(false);

      // Failed cleanup lease must NOT report verifiedStopped = true
      await db
        .update(environmentLeases)
        .set({
          status: "released",
          cleanupStatus: "failed",
          releasedAt: new Date(),
        })
        .where(eq(environmentLeases.id, sandboxLeaseId));
      const failedCleanupStatus = await getCompanyStopStatus(db, companyId);
      expect(failedCleanupStatus.verifiedStopped).toBe(false);
      expect(failedCleanupStatus.unconfirmedLeases).toHaveLength(1);

      // Simulate Daytona sandbox teardown confirmation receipt
      await db
        .update(environmentLeases)
        .set({
          status: "released",
          cleanupStatus: "success",
          releasedAt: new Date(),
          metadata: { remoteExecutionTermination: { state: "destroyed" } },
        })
        .where(eq(environmentLeases.id, sandboxLeaseId));

      // Verify GET /stop-status over HTTP returns verifiedStopped = true
      const ownerApp = createTestApp(db, {
        userId: "owner-1",
        companyIds: [companyId],
        membershipRole: "owner",
      });
      const proofRes = await request(ownerApp).get(`/api/companies/${companyId}/stop-status`);
      expect(proofRes.status).toBe(200);
      expect(proofRes.body.verifiedStopped).toBe(true);
      expect(proofRes.body.terminationReceipts).toBe(2);
      expect(proofRes.body.liveProviderSandboxes).toBe(0);

      // Admission gate blocks new work while stopped
      const block = await budgetService(db).getInvocationBlock(companyId, agentId);
      expect(block?.cause).toBe("company_paused");

      // Resume clears stop state
      const resumed = await emergencyResumeCompany(db, companyId, {
        reason: "Verification complete",
        actor: { actorType: "user", actorId: "owner-1" },
      });
      expect(resumed.emergencyStopped).toBe(false);
      expect(resumed.admissionBlocked).toBe(false);
      expect(resumed.stopReason).toBeNull();
      expect(resumed.stoppedAt).toBeNull();

      // Emergency resume must reject non-emergency pauses (e.g. budget pause or archived)
      await db
        .update(companies)
        .set({ status: "paused", pauseReason: "budget", pausedAt: new Date() })
        .where(eq(companies.id, companyId));
      await expect(
        emergencyResumeCompany(db, companyId, {
          reason: "Attempt to bypass budget pause",
          actor: { actorType: "user", actorId: "owner-1" },
        }),
      ).rejects.toMatchObject({ status: 422 });
    });

    it("bounds unconfirmedLeases while returning exact company-scoped counts when 500+ failed cleanup leases exist", async () => {
      const companyId = randomUUID();
      const otherCompanyId = randomUUID();
      const envId = randomUUID();
      const otherEnvId = randomUUID();

      await db.insert(companies).values([
        {
          id: companyId,
          name: "Heavy Lease Corp",
          issuePrefix: "HLC",
          status: "paused",
          pauseReason: "emergency_stop",
          stoppedAt: new Date("2026-12-01T00:00:00Z"),
        },
        {
          id: otherCompanyId,
          name: "Other Tenant Corp",
          issuePrefix: "OTC",
          status: "active",
        },
      ]);

      await db.insert(environments).values([
        {
          id: envId,
          name: "Daytona Pool",
          driver: "daytona",
          status: "ready",
        },
        {
          id: otherEnvId,
          name: "Other Daytona Pool",
          driver: "daytona",
          status: "ready",
        },
      ]);

      const baseMs = Date.parse("2026-12-01T00:00:00Z");
      const longFailureReason =
        "Daytona delete failed: 504 Gateway Timeout\n" +
        "at deleteSandbox (/app/server/src/services/environments.ts:412:15)\n" +
        "detail=".repeat(20);

      const failedLeases = Array.from({ length: 505 }, (_, index) => {
        const ts = new Date(baseMs + index * 1_000);
        return {
          id: randomUUID(),
          companyId,
          environmentId: envId,
          status: "released" as const,
          provider: "daytona",
          providerLeaseId: `daytona-failed-${String(index).padStart(4, "0")}`,
          cleanupStatus: "failed" as const,
          failureReason: `${longFailureReason}#${index}`,
          createdAt: ts,
          updatedAt: ts,
        };
      });

      const newestActiveLeaseId = randomUUID();
      const newestTs = new Date(baseMs + 600_000);
      await db.insert(environmentLeases).values([
        ...failedLeases,
        {
          id: newestActiveLeaseId,
          companyId,
          environmentId: envId,
          status: "pending_cleanup",
          provider: "daytona",
          providerLeaseId: "daytona-active-newest",
          cleanupStatus: "pending",
          failureReason: "company_emergency_stop",
          createdAt: newestTs,
          updatedAt: newestTs,
        },
        {
          id: randomUUID(),
          companyId: otherCompanyId,
          environmentId: otherEnvId,
          status: "released",
          provider: "daytona",
          providerLeaseId: "daytona-other-tenant",
          cleanupStatus: "failed",
          failureReason: "other tenant failure",
          createdAt: new Date(baseMs + 700_000),
          updatedAt: new Date(baseMs + 700_000),
        },
      ]);

      const status = await getCompanyStopStatus(db, companyId);
      expect(status.unconfirmedLeaseCount).toBe(506);
      expect(status.liveProviderSandboxes).toBe(506);
      expect(status.verifiedStopped).toBe(false);
      expect(status.unconfirmedLeases).toHaveLength(25);
      expect(status.unconfirmedLeases[0].leaseId).toBe(newestActiveLeaseId);
      expect(status.unconfirmedLeases[0].providerLeaseId).toBe("daytona-active-newest");
      expect(status.unconfirmedLeases[1].providerLeaseId).toBe("daytona-failed-0504");
      expect(status.unconfirmedLeases.some((lease) => lease.providerLeaseId === "daytona-other-tenant")).toBe(false);

      const ownerApp = createTestApp(db, {
        userId: "owner-1",
        companyIds: [companyId],
        membershipRole: "owner",
      });
      const res = await request(ownerApp).get(`/api/companies/${companyId}/stop-status`);
      expect(res.status).toBe(200);
      expect(res.body.unconfirmedLeaseCount).toBe(506);
      expect(res.body.liveProviderSandboxes).toBe(506);
      expect(res.body.unconfirmedLeases).toHaveLength(25);
      expect(Buffer.byteLength(JSON.stringify(res.body), "utf8")).toBeLessThan(16_384);
    });
  });

  describe("3. Company AI billing policy (subscription_only)", () => {
    it("fails closed at creation/binding, selection, and raw env run-preparation when subscription_only is enabled", async () => {
      const { companyId, agentId } = await seedCompanyAndAgent({ aiBillingPolicy: "subscription_only" });
      const userId = "user-billing-1";

      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        membershipRole: "owner",
        status: "active",
      });

      // 1. Policy helper blocks api_key and openrouter, allows subscription
      await expect(
        assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
          method: "api_key",
          provider: "openai",
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });

      await expect(
        assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
          method: "subscription",
          provider: "openrouter",
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });

      await expect(
        assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
          method: "subscription",
          provider: "openai",
        }),
      ).resolves.toBeUndefined();

      // Google Antigravity defaults usePaidCredits to true -> blocked unless explicitly false
      await expect(
        assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
          method: "subscription",
          provider: "google",
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
      await expect(
        assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
          method: "subscription",
          provider: "google",
          usePaidCredits: false,
        }),
      ).resolves.toBeUndefined();

      // Additional paid env vars (DeepSeek, Anthropic auth token) also fail closed
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { DEEPSEEK_API_KEY: "ds-live" }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { ANTHROPIC_AUTH_TOKEN: "tok-live" }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });

      // 2. HTTP route rejects API key creation BEFORE validating key externally
      const app = createTestApp(db, {
        userId,
        companyIds: [companyId],
        membershipRole: "owner",
        isInstanceAdmin: true,
      });
      const createApiKeyRes = await request(app)
        .post(`/api/companies/${companyId}/ai-connections`)
        .send({
          provider: "openai",
          method: "api_key",
          name: "Paid OpenAI Key",
          apiKey: "sk-test-1234567890",
          ownership: "shared",
          allAgents: true,
          agentIds: [],
        });
      expect(createApiKeyRes.status).toBe(422);
      expect(createApiKeyRes.body.details?.code ?? createApiKeyRes.body.code).toBe(
        AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE,
      );

      // 3. Pre-existing API key connection is rejected fail-closed at run-admission (aiConnectionService.select)
      const apiKeyAppId = randomUUID();
      const apiKeyConnId = randomUUID();
      const apiKeyGrantId = randomUUID();
      await db.insert(toolApplications).values({
        id: apiKeyAppId,
        companyId,
        name: "OpenAI App",
        type: "rest_api",
      });
      await db.insert(toolConnections).values({
        id: apiKeyConnId,
        companyId,
        applicationId: apiKeyAppId,
        uid: `legacy-api-key-${apiKeyConnId.slice(0, 8)}`,
        name: "Legacy API Key",
        connectionPurpose: "ai",
        transport: "runtime_auth",
        enabled: true,
        status: "active",
        healthStatus: "ok",
        config: { ai: { provider: "openai", method: "api_key" } },
      });
      await db.insert(connectionGrants).values({
        id: apiKeyGrantId,
        companyId,
        connectionId: apiKeyConnId,
        kind: "organization",
        status: "active",
        credentialSecretRefs: [],
      });
      await db.insert(toolConnectionInstalls).values({
        companyId,
        connectionId: apiKeyConnId,
        targetType: "company",
        targetId: companyId,
      });

      await expect(
        aiConnectionService(db).select({
          companyId,
          userId,
          agentId,
          adapterType: "codex_local",
          binding: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId: apiKeyConnId,
            grantId: apiKeyGrantId,
          },
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });

      // 4. Raw paid API key env var in run-preparation fails closed
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { OPENAI_API_KEY: "sk-live-secret" }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });

      await expect(
        resolveExecutionRunAdapterConfig({
          db,
          companyId,
          agentId,
          adapterType: "codex_local",
          executionRunConfig: { env: { OPENAI_API_KEY: { type: "plain", value: "sk-live-secret" } } },
          projectEnv: null,
          secretsSvc: {
            collectMissingRuntimeBindings: vi.fn(async () => []),
            collectMissingAdapterConfigRuntimeBindings: vi.fn(async () => []),
            resolveAdapterConfigForRuntime: vi.fn(async (_companyId, config) => ({
              config: {
                ...config,
                env: Object.fromEntries(
                  Object.entries((config.env ?? {}) as Record<string, unknown>).map(([k, v]) => [
                    k,
                    typeof v === "string" ? v : (v as { value?: string })?.value ?? "",
                  ]),
                ),
              },
              secretKeys: new Set<string>(),
              manifest: [],
            })),
            resolveEnvBindings: vi.fn(async (_companyId, env) => ({
              env: Object.fromEntries(
                Object.entries(env).map(([k, v]) => [k, typeof v === "string" ? v : (v as { value?: string })?.value ?? ""]),
              ),
              secretKeys: new Set<string>(),
              manifest: [],
            })),
          },
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });

      // Truthy cloud routing flags block; explicit falsy "0" does not block
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { CLAUDE_CODE_USE_BEDROCK: "0" }),
      ).resolves.toBeUndefined();
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { CLAUDE_CODE_USE_BEDROCK: "1" }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { CLAUDE_CODE_USE_FOUNDRY: "true" }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
      // Host ANTHROPIC_API_KEY blocks claude_local unless explicitly blanked
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(
          db,
          companyId,
          {},
          { hostEnv: { ANTHROPIC_API_KEY: "sk-ant-host" }, adapterType: "claude_local" },
        ),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
      });
      // Cursor, Kimi, Z.AI, and MiniMax API keys are blocked in run env
      for (const [key, value] of [
        ["CURSOR_API_KEY", "cur-live"],
        ["CURSOR_AUTH_TOKEN", "cur-tok"],
        ["KIMI_MODEL_API_KEY", "kimi-live"],
        ["KIMI_API_KEY", "kimi-live"],
        ["ZAI_API_KEY", "zai-live"],
        ["MINIMAX_API_KEY", "mm-live"],
      ] as const) {
        await expect(
          assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { [key]: value }),
        ).rejects.toMatchObject({
          status: 422,
          details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
        });
      }
      // Local host-env fallback covers all local adapters and paperclip_runner
      for (const [adapterType, key] of [
        ["cursor_local", "CURSOR_API_KEY"],
        ["grok_local", "XAI_API_KEY"],
        ["gemini_local", "GEMINI_API_KEY"],
        ["kimi_local", "KIMI_MODEL_API_KEY"],
        ["opencode_local", "OPENROUTER_API_KEY"],
        ["pi_local", "FIREWORKS_API_KEY"],
        ["pi_local", "TOGETHER_API_KEY"],
        ["pi_local", "ZAI_API_KEY"],
        ["pi_local", "MINIMAX_API_KEY"],
        ["pi_local", "CEREBRAS_API_KEY"],
        ["pi_local", "AWS_BEARER_TOKEN_BEDROCK"],
        ["paperclip_runner", "CURSOR_API_KEY"],
        ["paperclip_runner", "FIREWORKS_API_KEY"],
      ] as const) {
        await expect(
          assertCompanyAiBillingPolicyAllowsRunEnv(
            db,
            companyId,
            {},
            { hostEnv: { [key]: "host-secret" }, adapterType },
          ),
        ).rejects.toMatchObject({
          status: 422,
          details: { code: AI_BILLING_POLICY_SUBSCRIPTION_ONLY_ERROR_CODE },
        });
        await expect(
          assertCompanyAiBillingPolicyAllowsRunEnv(
            db,
            companyId,
            { [key]: "" },
            { hostEnv: { [key]: "host-secret" }, adapterType },
          ),
        ).resolves.toBeUndefined();
      }
      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(
          db,
          companyId,
          { ANTHROPIC_API_KEY: "" },
          { hostEnv: { ANTHROPIC_API_KEY: "sk-ant-host" }, adapterType: "claude_local" },
        ),
      ).resolves.toBeUndefined();
      // Remote execution targets (sandbox / ssh) do not inherit the server's hostEnv
      const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "sk-ant-server-host";
      try {
        await expect(
          resolveExecutionRunAdapterConfig({
            db,
            companyId,
            agentId,
            adapterType: "claude_local",
            environmentDriver: "sandbox",
            executionRunConfig: { env: {} },
            projectEnv: null,
            secretsSvc: {
              collectMissingRuntimeBindings: vi.fn(async () => []),
              collectMissingAdapterConfigRuntimeBindings: vi.fn(async () => []),
              resolveAdapterConfigForRuntime: vi.fn(async (_companyId, config) => ({
                config: { ...config, env: {} },
                secretKeys: new Set<string>(),
                manifest: [],
              })),
              resolveEnvBindings: vi.fn(async () => ({
                env: {},
                secretKeys: new Set<string>(),
                manifest: [],
              })),
            },
          }),
        ).resolves.toBeDefined();
      } finally {
        if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
      }

      // 5. Updating policy to allow_paid via PATCH /api/companies/:companyId persists and allows paid billing
      const patchRes = await request(app)
        .patch(`/api/companies/${companyId}`)
        .send({ aiBillingPolicy: "allow_paid" });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.aiBillingPolicy).toBe("allow_paid");

      await expect(
        assertCompanyAiBillingPolicyAllowsRunEnv(db, companyId, { OPENAI_API_KEY: "sk-live-secret" }),
      ).resolves.toBeUndefined();
    });
  });
});
