import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  applyPendingMigrations,
  authUsers,
  budgetPolicies,
  companies,
  companyMemberships,
  companySecretBindings,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  projects,
  runIdentityContexts,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { resolveInstructionActor } from "../services/agent-instruction-authorization.js";
import { secretService } from "../services/secrets.js";
import { loadActiveHardStopBudgetPoliciesForReservation } from "../services/budgets.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("round32-acquire-and-auth-perf");
const embeddedSupport = externalDatabaseUrl ? null : await getEmbeddedPostgresTestSupport();
const describeDb = externalDatabaseUrl || embeddedSupport?.supported ? describe : describe.skip;

describeDb("Round 32 acquire, auth, and budget-policy query reductions", () => {
  let db: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
      return;
    }
    const started = await startEmbeddedPostgresTestDatabase("paperclip-r32-perf-");
    stopDb = started.cleanup;
    await applyPendingMigrations(started.connectionString);
    db = createDb(started.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (stopDb) await stopDb();
  });

  async function seedActorFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const runId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "R32 Test Co",
      issuePrefix: `R${companyId.slice(0, 5).toUpperCase()}`,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Test User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "active",
      lifecycleState: "ready",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      responsibleUserId: userId,
      createdAt: now,
      updatedAt: now,
    });
    return { companyId, agentId, userId, runId };
  }

  it("resolves run-backed instruction actor in 1 SQL query and preserves fail-closed errors", async () => {
    const f = await seedActorFixture();

    const { result: bound, queries } = await captureClientQueries(db, () =>
      resolveInstructionActor(db, {
        type: "agent",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      }),
    );
    expect(bound).toMatchObject({
      type: "agent",
      companyId: f.companyId,
      agentId: f.agentId,
      runId: f.runId,
      onBehalfOfUserId: f.userId,
    });
    expect(queries).toHaveLength(1);

    // Mismatched onBehalfOfUserId fails closed.
    await expect(
      resolveInstructionActor(db, {
        type: "agent",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
        onBehalfOfUserId: "other-user",
      }),
    ).rejects.toMatchObject({ details: { code: "INSTRUCTION_IDENTITY_INVALID" } });

    // Accepted activeIdentityContextId resolves the context's responsible user in 1 query.
    const ctxUserId = `ctx-user-${randomUUID()}`;
    const ctxId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({
      id: ctxUserId,
      name: "Context User",
      email: `${ctxUserId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: f.companyId,
      principalType: "user",
      principalId: ctxUserId,
      status: "active",
      membershipRole: "member",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(runIdentityContexts).values({
      id: ctxId,
      companyId: f.companyId,
      runId: f.runId,
      revision: 1,
      responsibleUserId: ctxUserId,
      cause: "handoff",
      correlationId: randomUUID(),
      status: "accepted",
      createdAt: now,
    });
    await db
      .update(heartbeatRuns)
      .set({ activeIdentityContextId: ctxId })
      .where(eq(heartbeatRuns.id, f.runId));

    const { result: ctxBound, queries: ctxQueries } = await captureClientQueries(db, () =>
      resolveInstructionActor(db, {
        type: "agent",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      }),
    );
    expect(ctxBound.onBehalfOfUserId).toBe(ctxUserId);
    expect(ctxQueries).toHaveLength(1);

    // Inactive membership fails closed with RESPONSIBLE_USER_UNAVAILABLE.
    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, ctxUserId));
    await expect(
      resolveInstructionActor(db, {
        type: "agent",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      }),
    ).rejects.toMatchObject({ details: { code: "RESPONSIBLE_USER_UNAVAILABLE" } });

    // Non-accepted identity context fails closed with INSTRUCTION_IDENTITY_INVALID.
    await db
      .update(runIdentityContexts)
      .set({ status: "revoked" })
      .where(eq(runIdentityContexts.id, ctxId));
    await expect(
      resolveInstructionActor(db, {
        type: "agent",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      }),
    ).rejects.toMatchObject({ details: { code: "INSTRUCTION_IDENTITY_INVALID" } });
  });

  it("resolves bound secrets with prefetched bindings and preserves error precedence", async () => {
    const f = await seedActorFixture();
    const secrets = secretService(db);
    const environmentId = randomUUID();
    const created = await secrets.create(f.companyId, {
      name: `env-key-${randomUUID().slice(0, 8)}`,
      provider: "local_encrypted",
      value: "super-secret-sandbox-token",
    });

    // Unbound secret fails closed with binding_missing.
    await expect(
      secrets.resolveSecretValue(f.companyId, created.id, "latest", {
        consumerType: "environment",
        consumerId: environmentId,
        configPath: "apiKey",
      }),
    ).rejects.toMatchObject({ details: { code: "binding_missing" } });

    // Bind the secret and verify resolution succeeds.
    await db.insert(companySecretBindings).values({
      companyId: f.companyId,
      secretId: created.id,
      targetType: "environment",
      targetId: environmentId,
      configPath: "apiKey",
    });
    const resolved = await secrets.resolveSecretValue(f.companyId, created.id, "latest", {
      consumerType: "environment",
      consumerId: environmentId,
      configPath: "apiKey",
    });
    expect(resolved).toBe("super-secret-sandbox-token");

    // Cross-company read fails closed with company mismatch (not binding_missing).
    await expect(
      secrets.resolveSecretValue(randomUUID(), created.id, "latest", {
        consumerType: "environment",
        consumerId: environmentId,
        configPath: "apiKey",
      }),
    ).rejects.toThrow("Secret must belong to same company");
  });

  it("loads company, agent, and reservation-scoped project hard-stop budget policies in one query", async () => {
    const f = await seedActorFixture();
    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    const issueId = randomUUID();
    const now = new Date();
    await db.insert(projects).values([
      { id: projectId, companyId: f.companyId, name: "Matched Project", status: "in_progress", createdAt: now, updatedAt: now },
      { id: otherProjectId, companyId: f.companyId, name: "Other Project", status: "in_progress", createdAt: now, updatedAt: now },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId: f.companyId,
      projectId,
      title: "Budget Policy Parity",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: f.agentId,
      issueNumber: 1,
      identifier: `R32-1`,
      createdAt: now,
      updatedAt: now,
    });
    const reservation = await reserveRunBudget(db, f.companyId, f.runId, projectId, {}, undefined, f.agentId);
    const reservationId = reservation.id;
    await db.insert(budgetPolicies).values([
      { companyId: f.companyId, scopeType: "company", scopeId: f.companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, hardStopEnabled: true, isActive: true, createdAt: now, updatedAt: now },
      { companyId: f.companyId, scopeType: "agent", scopeId: f.agentId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5_000, hardStopEnabled: true, isActive: true, createdAt: now, updatedAt: now },
      { companyId: f.companyId, scopeType: "project", scopeId: projectId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 2_000, hardStopEnabled: true, isActive: true, createdAt: now, updatedAt: now },
      { companyId: f.companyId, scopeType: "project", scopeId: otherProjectId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 1_000, hardStopEnabled: true, isActive: true, createdAt: now, updatedAt: now },
    ]);

    const { result: policies, queries } = await captureClientQueries(db, () =>
      loadActiveHardStopBudgetPoliciesForReservation(db, {
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
        reservationId,
      }),
    );
    expect(queries).toHaveLength(1);
    expect(policies.map((p) => `${p.scopeType}:${p.scopeId}`).sort()).toEqual(
      [`agent:${f.agentId}`, `company:${f.companyId}`, `project:${projectId}`].sort(),
    );
  });
});
