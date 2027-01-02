import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { registerSecretProposalExpiryWork } from "../services/secret-proposal-expiry-work.js";
import { deleteCompany } from "../services/company-deletion.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  companySecretBindings,
  companySecretProposals,
  companySecretProviderConfigs,
  companySecretVersions,
  companySecrets,
  createDb,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
  userSecretDeclarations,
  userSecretDefinitions,
} from "@paperclipai/db";
import { conflict } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { secretRoutes } from "../routes/secrets.js";
import type { StorageService } from "../storage/types.js";
import { awsSecretsManagerProvider } from "../secrets/aws-secrets-manager-provider.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { issueService } from "../services/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { agentService } from "../services/agents.js";
import { createSecretProposalsService } from "../services/secret-proposals.js";
import { secretService } from "../services/secrets.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const externalTestDatabase = resolveExternalTestDatabaseUrl("PAPERCLIP_SECRET_PROPOSAL_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalTestDatabase ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("secret proposal routes", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const secretsTmpDir = path.join(os.tmpdir(), `paperclip-secret-proposals-${randomUUID()}`);

  beforeAll(async () => {
    mkdirSync(secretsTmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsTmpDir, "master.key");
    if (externalTestDatabase) { db = createDb(externalTestDatabase, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 }); return; }
    const started = await startEmbeddedPostgresTestDatabase("secret-proposal-routes");
    stopDb = started.cleanup;
    db = createDb(started.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(companySecretProposals);
    await db.delete(issueThreadInteractions);
    await db.delete(companySecretBindings);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(userSecretDeclarations);
    await db.delete(userSecretDefinitions);
    await db.delete(companySecretProviderConfigs);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await stopDb?.();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(secretsTmpDir, { recursive: true, force: true });
  });

  async function seedRun(identifier = "SEC-1", companyId = randomUUID()) {
    const agentId = randomUUID();
    const heartbeatRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Secret proposals",
      issuePrefix: `P${companyId.slice(0, 7)}`.toUpperCase(),
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Proposer",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });
    await db.insert(heartbeatRuns).values({
      id: heartbeatRunId,
      companyId,
      agentId,
      status: "running",
      responsibleUserId: "user-1",
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Needs credential",
      identifier,
      status: "in_progress",
      responsibleUserId: "user-1",
      executionRunId: heartbeatRunId,
    });
    return { companyId, agentId, heartbeatRunId, issueId };
  }

  async function holdIssueRowLock(issueId: string) {
    let signalLocked!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const transaction = db.transaction(async (tx) => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
      signalLocked();
      await release;
    });
    await locked;
    return async () => {
      releaseLock();
      await transaction;
    };
  }

  async function waitForBlockedForUpdate(tableName: string) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const [waiting] = await db.execute<{ waiting: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity
          WHERE state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE ${`%${tableName}%`}
            AND query ILIKE '%for update%'
        ) AS waiting
      `);
      if (waiting?.waiting) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  async function lockProposalNowait(proposalId: string) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT id
        FROM company_secret_proposals
        WHERE id = ${proposalId}
        FOR UPDATE NOWAIT
      `);
    });
  }

  function createAgentApp(
    fixture: Awaited<ReturnType<typeof seedRun>>,
    source: "agent_jwt" | "agent_key" = "agent_jwt",
    keyScope: { kind: "standard" } | { kind: "task_bridge"; parentIssueId: string } = { kind: "standard" },
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId: fixture.agentId,
        companyId: fixture.companyId,
        runId: fixture.heartbeatRunId,
        source,
        keyScope,
      };
      next();
    });
    app.use("/api", secretRoutes(db));
    app.use(errorHandler);
    return app;
  }

  function createBoardApp(
    fixture: Awaited<ReturnType<typeof seedRun>>,
    options?: {
      admin?: boolean;
      heartbeat?: IssueAssignmentWakeupDeps;
      issues?: Pick<ReturnType<typeof issueService>, "getById" | "addComment">;
    },
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "board-user",
        companyIds: [fixture.companyId],
        source: options?.admin === false ? "session" : "local_implicit",
        memberships: options?.admin === false
          ? [{ companyId: fixture.companyId, status: "active", membershipRole: "member" }]
          : undefined,
      };
      next();
    });
    app.use("/api", secretRoutes(db, { heartbeat: options?.heartbeat, issues: options?.issues }));
    app.use(errorHandler);
    return app;
  }

  it("returns 422, not 500, when a proposal omits a required field", async () => {
    const fixture = await seedRun();

    const secretMissingJustification = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "secret", name: "dev/missing/justification", value: "a-32-character-or-longer-secret", description: "x" });
    expect(secretMissingJustification.status).toBe(422);

    const secretMissingName = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "secret", value: "a-32-character-or-longer-secret", justification: "Needed by the task" });
    expect(secretMissingName.status).toBe(422);

    const bindingMissingJustification = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "binding", sourceConfigPath: "env.SOURCE_TOKEN", configPath: "env.TARGET_TOKEN" });
    expect(bindingMissingJustification.status).toBe(422);

    const complete = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "secret", name: "dev/missing/ok", value: "a-32-character-or-longer-secret", justification: "Needed by the task" });
    expect(complete.status).toBe(201);
  });

  describe("expiry scheduling", () => {
    let coordinator: ReturnType<typeof createDeliveryWorkCoordinator> | undefined;
    let proposals: ReturnType<typeof createSecretProposalsService>;
    let fixture: Awaited<ReturnType<typeof seedRun>>;
    let draining: boolean;
    const errors: unknown[] = [];
    const expiryMs = 14 * 24 * 60 * 60_000;

    beforeEach(async () => {
      await Promise.all(Array.from({ length: 6 }, () => db.execute(sql`select pg_sleep(0.01)`)));
      fixture = await seedRun();
      proposals = createSecretProposalsService(db);
      draining = false;
      errors.length = 0;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
    });
    afterEach(async () => {
      await coordinator?.stop();
      coordinator = undefined;
      vi.useRealTimers();
      expect(errors).toEqual([]);
    });
    async function start() {
      coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => !draining,
        canReconcile: () => true, onError: error => errors.push(error) });
      await registerSecretProposalExpiryWork(coordinator, proposals, () => !draining).ready;
    }
    async function settle(ms = 60_000) {
      await vi.advanceTimersByTimeAsync(ms);
      if (!draining) await vi.waitFor(() => expect(idleWorkSnapshot().active === 0).toBe(true), { timeout: 5000 });
    }
    async function quiet() {
      await settle();
      expect(coordinator!.nextWakeAt()).toBeNull();
      const reads = vi.spyOn(db, "select");
      await settle(60 * 60_000);
      expect(reads).not.toHaveBeenCalled();
      reads.mockRestore();
    }
    const create = (service = proposals) => service.createSecret({ ...fixture, registerForRedaction: () => {} }, {
      name: "dev/scheduled/secret", value: "expiry-test-only", justification: "Test durable expiry",
    });
    const bind = (secretProposalId: string) => proposals.createBinding(fixture, {
      secretProposalId, configPath: "access.SCHEDULED", justification: "Test dependent expiry",
      bindingTargetPolicy: "self_and_reports",
    });

    async function createWithExpiry(expiresAt: Date) {
      return db.transaction(async tx => {
        const proposal = await create(createSecretProposalsService(tx as unknown as typeof db));
        const [updated] = await tx.update(companySecretProposals).set({ expiresAt })
          .where(eq(companySecretProposals.id, proposal.id)).returning();
        return updated;
      });
    }

    it("honors a saved five-second expiry without clamping it to recovery spacing", async () => {
      const delay = 5000;
      await start(); await quiet();
      const expiresAt = new Date(Date.now() + delay);
      const proposal = await createWithExpiry(expiresAt); await settle(1);
      expect(coordinator!.nextWakeAt()).toBe(expiresAt.getTime());
      await settle(delay / 2);
      expect(await proposals.getById(fixture.companyId, proposal.id)).toMatchObject({ status: "pending" });
      await settle(delay);
      expect(await proposals.getById(fixture.companyId, proposal.id)).toMatchObject({ status: "expired", valueCiphertext: null });
      await quiet();
    });

    it("moves to an earlier committed proposal deadline without losing the later one", async () => {
      await start(); await quiet();
      const later = await createWithExpiry(new Date(Date.now() + 120_000)); await settle(1);
      expect(coordinator!.nextWakeAt()).toBe(later.expiresAt.getTime());
      const earlier = await createWithExpiry(new Date(Date.now() + 5000)); await settle(1);
      expect(coordinator!.nextWakeAt()).toBe(earlier.expiresAt.getTime());
      await settle(6000);
      expect(await proposals.getById(fixture.companyId, earlier.id)).toMatchObject({ status: "expired", valueCiphertext: null });
      expect(await proposals.getById(fixture.companyId, later.id)).toMatchObject({ status: "pending" });
      expect(coordinator!.nextWakeAt()).toBe(later.expiresAt.getTime());
      await settle(120_000); await quiet();
    });

    it("keeps sequential tenant writes from scanning another company's proposals", async () => {
      const other = await seedRun("OTHER-1");
      const foreign = await proposals.createSecret({ ...other, registerForRedaction: () => {} }, {
        name: "dev/other/secret", value: "other-expiry-only", justification: "Another company's deadline",
      });
      await start(); await settle(1);
      const reads: Array<{ query: string; params: unknown[] }> = [];
      const debug = db.$client.options.debug;
      db.$client.options.debug = (_id, query, params) => {
        if (/^select/i.test(query) && query.includes('"company_secret_proposals"') &&
          (query.includes('min(') || query.includes('"expires_at" <='))) reads.push({ query, params: [...params] });
      };
      try {
        for (let i = 0; i < 3; i++) { await create(); await settle(1000); }
      } finally { db.$client.options.debug = debug; }
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        expect(read.query).toContain('"company_secret_proposals"."company_id" =');
        expect(read.params).toContain(fixture.companyId);
        expect(read.params).not.toContain(other.companyId);
      }
      expect(await proposals.getById(other.companyId, foreign.id)).toMatchObject({ status: "pending", valueCiphertext: foreign.valueCiphertext });
    });

    it("expires only the company whose saved deadline is due", async () => {
      const other = await seedRun("OTHER-1");
      const foreign = await proposals.createSecret({ ...other, registerForRedaction: () => {} }, {
        name: "dev/other/secret", value: "other-expiry-only", justification: "Another company's deadline",
      });
      const due = await createWithExpiry(new Date(Date.now() + 5000));
      await start(); await settle(1);
      const reads: Array<{ query: string; params: unknown[] }> = [];
      const debug = db.$client.options.debug;
      db.$client.options.debug = (_id, query, params) => {
        if (/^select/i.test(query) && query.includes('"company_secret_proposals"') &&
          (query.includes('min(') || query.includes('"expires_at" <='))) reads.push({ query, params: [...params] });
      };
      try { await settle(6000); } finally { db.$client.options.debug = debug; }
      expect(reads.some(read => read.query.includes('"expires_at" <='))).toBe(true);
      for (const read of reads) {
        expect(read.query).toContain('"company_secret_proposals"."company_id" =');
        expect(read.params).toContain(fixture.companyId);
        expect(read.params).not.toContain(other.companyId);
      }
      expect(await proposals.getById(fixture.companyId, due.id)).toMatchObject({ status: "expired", valueCiphertext: null });
      expect(await proposals.getById(other.companyId, foreign.id)).toMatchObject({ status: "pending", valueCiphertext: foreign.valueCiphertext });
      expect(coordinator!.nextWakeAt()).toBe(foreign.expiresAt.getTime());
    });

    it.each([0, 3000])("keeps a failed company on backoff while another company expires on time (offset %s)", async offset => {
      // Make the failing company first in the fair dispatch order.
      const other = await seedRun("OTHER-1", "ffffffff-ffff-ffff-ffff-ffffffffffff");
      const failing = await createWithExpiry(new Date(Date.now() + 5000));
      const healthy = await db.transaction(async tx => {
        const proposal = await createSecretProposalsService(tx as unknown as typeof db).createSecret(
          { ...other, registerForRedaction: () => {} },
          { name: "dev/other/secret", value: "other-expiry-only", justification: "Independent expiry" });
        const [saved] = await tx.update(companySecretProposals).set({ expiresAt: new Date(failing.expiresAt.getTime() + offset) })
          .where(eq(companySecretProposals.id, proposal.id)).returning();
        return saved;
      });
      const sweep = proposals.sweepExpiredForCompany;
      let unavailable = true;
      const attempts = vi.spyOn(proposals, "sweepExpiredForCompany").mockImplementation(async companyId => {
        if (unavailable && companyId === fixture.companyId) throw new Error("company expiry unavailable");
        return sweep(companyId);
      });
      await start(); await settle(10_000);
      expect(errors).toHaveLength(1); errors.length = 0;
      expect(await proposals.getById(other.companyId, healthy.id)).toMatchObject({ status: "expired", valueCiphertext: null });
      expect(await proposals.getById(fixture.companyId, failing.id)).toMatchObject({ status: "pending" });
      // A new write must refresh this company without erasing its failed sweep's backoff.
      await create(); await settle(1000);
      expect(attempts.mock.calls.filter(([id]) => id === fixture.companyId)).toHaveLength(1);
      unavailable = false; await settle(30_000);
      expect(await proposals.getById(fixture.companyId, failing.id)).toMatchObject({ status: "expired", valueCiphertext: null });
      await settle(expiryMs); await quiet();
    });

    it("removes the cached expiry when the company deletion owner commits", async () => {
      await create(); await start(); await settle(1);
      expect(coordinator!.nextWakeAt()).not.toBeNull();
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, fixture.heartbeatRunId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, fixture.issueId));
      // The deletion fixture has no live resources; its agent has already
      // finished termination before entering the company deletion transaction.
      await db.update(agents).set({ status: "terminated", lifecycleState: "terminated" })
        .where(eq(agents.id, fixture.agentId));
      expect(await deleteCompany(db, fixture.companyId)).toMatchObject({ id: fixture.companyId });
      await quiet();
      expect(await proposals.expiryDeadlines()).toEqual([]);
    });

    it("stays quiet until the real proposal deadline, scrubs ciphertext, and leaves terminal history quiet", async () => {
      await start(); await quiet();
      const secret = await create();
      const binding = await bind(secret.id);
      expect(secret.valueCiphertext).not.toBeNull();
      await settle();
      expect(coordinator!.nextWakeAt()).toBe(secret.expiresAt.getTime());
      const reads = vi.spyOn(db, "select");
      await settle(24 * 60 * 60_000);
      expect(reads).not.toHaveBeenCalled(); reads.mockRestore();
      await settle(expiryMs);
      expect(await proposals.getById(fixture.companyId, secret.id)).toMatchObject({
        status: "expired", valueCiphertext: null, ciphertextScrubbedAt: expect.any(Date),
      });
      expect(await proposals.getById(fixture.companyId, binding.id)).toMatchObject({ status: "rejected" });
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, binding.interactionId!)))
        .toEqual([expect.objectContaining({ status: "rejected" })]);
      await quiet();
    });

    it.each([false, true])("only observes the producer after outer settlement (rollback %s)", async rollback => {
      await start(); await quiet();
      let release!: () => void, written!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const staged = new Promise<void>(resolve => { written = resolve; });
      const rollbackError = new Error("rollback fixture");
      const writing = db.transaction(async tx => {
        await create(createSecretProposalsService(tx as unknown as typeof db));
        written(); await gate;
        if (rollback) throw rollbackError;
      }).catch(error => { if (error !== rollbackError) throw error; });
      await staged;
      try {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await proposals.nextExpiryAt()).toBeNull();
      } finally { release(); }
      await writing; await settle();
      expect(await proposals.nextExpiryAt()).toEqual(rollback ? null : expect.any(Number));
      if (rollback) await quiet();
      else expect(coordinator!.nextWakeAt()).toBe(await proposals.nextExpiryAt());
    });

    it("retains a proposal committed while an empty deadline read is finishing", async () => {
      let release!: () => void, reading!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { reading = resolve; });
      const readDeadline = proposals.expiryDeadlines;
      vi.spyOn(proposals, "expiryDeadlines").mockImplementationOnce(async () => {
        const stale = await readDeadline();
        reading(); await gate;
        return stale;
      });
      const starting = start();
      await entered;
      let secret!: Awaited<ReturnType<typeof create>>;
      try { secret = await create(); } finally { release(); }
      await starting; await settle();
      expect(coordinator!.nextWakeAt()).toBe(secret.expiresAt.getTime());
      await proposals.transition(fixture.companyId, secret.id, "withdrawn", { proposerAgentId: fixture.agentId });
      await quiet();
    });

    it("reconstructs a deadline after restart and disarms when the proposer withdraws", async () => {
      const secret = await create();
      await start(); await settle();
      expect(coordinator!.nextWakeAt()).toBe(secret.expiresAt.getTime());
      await proposals.transition(fixture.companyId, secret.id, "withdrawn", { proposerAgentId: fixture.agentId });
      await quiet();
      expect(await proposals.getById(fixture.companyId, secret.id)).toMatchObject({ valueCiphertext: null });
    });

    it.each(["startup", "first_write", "failed_pass"])("retains %s work through drain and still rejects expired approval on use", async mode => {
      if (mode === "startup") draining = true;
      await start();
      if (mode === "first_write") { await quiet(); draining = true; }
      const secret = await create();
      if (mode === "failed_pass") {
        vi.spyOn(proposals, "expiryDeadlines").mockRejectedValueOnce(new Error("database unavailable"));
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(errors).toHaveLength(1)); errors.length = 0;
        draining = true;
      }
      await settle();
      vi.setSystemTime(Date.now() + expiryMs);
      const reads = vi.spyOn(db, "select");
      await settle(2 * 60 * 60_000);
      expect(reads).not.toHaveBeenCalled(); reads.mockRestore();
      expect(await proposals.getById(fixture.companyId, secret.id)).toMatchObject({ status: "pending" });
      await expect(proposals.approve(fixture.companyId, secret.id, { resolvedByUserId: "board-user" }))
        .rejects.toThrow("Expired proposals cannot be approved");
      draining = false; await settle();
      expect(await proposals.getById(fixture.companyId, secret.id)).toMatchObject({ status: "expired", valueCiphertext: null });
      await quiet();
    });

    it.each(["rejected", "execution_failed"])("reschedules when the interaction owner resolves a binding: %s", async mode => {
      const secret = await create();
      await start();
      const approved = await proposals.approve(fixture.companyId, secret.id, { resolvedByUserId: "board-user" });
      await quiet();
      const remaining = await proposals.createBinding(fixture, { secretId: approved.createdSecretId,
        configPath: "access.SECOND", justification: "Independent binding", bindingTargetPolicy: "self_and_reports" });
      await settle();
      expect(coordinator!.nextWakeAt()).toBe(remaining.expiresAt.getTime());
      const interactions = issueThreadInteractionService(db);
      if (mode === "rejected") {
        await interactions.rejectInteraction({ id: fixture.issueId, companyId: fixture.companyId, status: "in_progress" },
          remaining.interactionId!, { reason: "No longer required" }, { userId: "board-user", source: "local_implicit" });
      } else {
        await db.update(issueThreadInteractions).set({ status: "accepted", result: { version: 1, outcome: "accepted" },
          resolvedByUserId: "board-user", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, remaining.interactionId!));
        await interactions.recordSecretProposalExecutionResult({ id: fixture.issueId, companyId: fixture.companyId },
          remaining.interactionId!, remaining.id, { status: "failed", errorCode: "permission_denied" });
      }
      expect(await proposals.getById(fixture.companyId, remaining.id)).toMatchObject({ status: "rejected" });
      await quiet();
    });
  });

  it("requires company admin access to reject secret proposals", async () => {
    const fixture = await seedRun();
    const proposed = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "secret", name: "dev/reject/token", value: "reject-secret", justification: "Needed" });

    const rejected = await request(createBoardApp(fixture, { admin: false }))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposed.body.id}/reject`)
      .send({ reason: "Not approved" });

    expect(rejected.status).toBe(403);
    expect(await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, proposed.body.id)))
      .toEqual([expect.objectContaining({ status: "pending", valueCiphertext: expect.any(Object) })]);
  });

  it("keeps committed approve and reject responses successful when resolution notifications fail", async () => {
    const fixture = await seedRun();
    await db.update(issues)
      .set({ assigneeAgentId: fixture.agentId })
      .where(eq(issues.id, fixture.issueId));
    const wakeup = vi.fn().mockRejectedValue(new Error("wakeup queue unavailable"));
    const persistedIssues = issueService(db);
    const addComment = vi.fn().mockRejectedValue(new Error("comment store unavailable"));
    const boardApp = createBoardApp(fixture, {
      heartbeat: { wakeup },
      issues: { getById: persistedIssues.getById, addComment },
    });

    const approvedProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/notification/approve",
        value: "approval-value",
        justification: "Needed by task",
      });
    const approved = await request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${approvedProposal.body.id}/approve`)
      .send({});

    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("approved");

    const rejectedProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/notification/reject",
        value: "rejection-value",
        justification: "Needed by task",
      });
    const rejected = await request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${rejectedProposal.body.id}/reject`)
      .send({ reason: "No longer needed" });

    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe("rejected");
    expect(addComment).toHaveBeenCalledTimes(2);
    expect(wakeup).toHaveBeenCalledTimes(2);
    expect(await db.select().from(companySecretProposals)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: approvedProposal.body.id, status: "approved", valueCiphertext: null }),
      expect.objectContaining({ id: rejectedProposal.body.id, status: "rejected", valueCiphertext: null }),
    ]));
    expect(await db.select().from(issueComments)).toHaveLength(0);
  });

  it("uses the selected provider vault when approving a secret proposal", async () => {
    const fixture = await seedRun();
    const vault = await secretService(db).createProviderConfig(fixture.companyId, {
      provider: "aws_secrets_manager",
      displayName: "AWS production",
      config: { region: "us-east-1", namespace: "prod-use1" },
    });
    const externalRef =
      "arn:aws:secretsmanager:us-east-1:123456789012:secret:paperclip/prod-use1/proposed-token";
    const createSecret = vi.spyOn(awsSecretsManagerProvider, "createSecret").mockResolvedValue({
      material: {
        scheme: "aws_secrets_manager_v1",
        secretId: externalRef,
        versionId: "aws-version-1",
        source: "managed",
      },
      valueSha256: "value-sha-1",
      fingerprintSha256: "fingerprint-sha-1",
      externalRef,
      providerVersionRef: "aws-version-1",
    });

    const proposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/provider/token",
        value: "provider-secret",
        justification: "Store this credential in the company vault",
      });
    const approved = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposal.body.id}/approve`)
      .send({ overrides: { providerConfigId: vault.id } });

    expect(approved.status).toBe(200);
    expect(createSecret).toHaveBeenCalledWith(expect.objectContaining({
      value: "provider-secret",
      providerConfig: expect.objectContaining({ id: vault.id, provider: "aws_secrets_manager" }),
    }));
    expect(await db.select().from(companySecrets)).toEqual([
      expect.objectContaining({
        provider: "aws_secrets_manager",
        providerConfigId: vault.id,
        status: "active",
      }),
    ]);
  });

  it("requires agent JWT and approves a secret before its binding with dual audits", async () => {
    const fixture = await seedRun();
    const denied = await request(createAgentApp(fixture, "agent_key"))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "secret", name: "dev/vendor/token", value: "top-secret", justification: "Needed by task" });
    expect(denied.status).toBe(403);
    const scopedDenied = await request(createAgentApp(
      fixture,
      "agent_jwt",
      { kind: "task_bridge", parentIssueId: fixture.issueId },
    )).post("/api/agents/me/secret-proposals").send({
      kind: "secret",
      name: "dev/vendor/token",
      value: "top-secret",
      justification: "Needed by task",
    });
    expect(scopedDenied.status).toBe(403);

    const secretResponse = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/vendor/token",
        key: "VENDOR_TOKEN",
        value: "top-secret",
        justification: "Needed by task",
      });
    expect(secretResponse.status).toBe(201);
    expect(JSON.stringify(secretResponse.body)).not.toContain("top-secret");
    expect(secretResponse.body).not.toHaveProperty("valueFingerprintSha256");
    const [registeredRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.heartbeatRunId));
    expect(JSON.stringify(registeredRun.contextSnapshot)).not.toContain("top-secret");
    expect(registeredRun.contextSnapshot).toMatchObject({
      paperclipSecretRedactions: [expect.objectContaining({ fingerprintSha256: expect.any(String), material: expect.any(Object) })],
    });

    const bindingResponse = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretResponse.body.id,
        configPath: "env.VENDOR_TOKEN",
        justification: "Inject for the task",
      });
    expect(bindingResponse.status).toBe(201);
    const interactions = await db.select().from(issueThreadInteractions);
    const confirmation = interactions.find(
      (row) => (row.payload as { secretProposal?: { proposalId?: string } }).secretProposal?.proposalId === bindingResponse.body.id,
    );
    expect(confirmation).toBeDefined();
    if (!confirmation) throw new Error("Expected binding confirmation interaction");
    expect(confirmation).toMatchObject({
      issueId: fixture.issueId,
      kind: "request_confirmation",
      status: "pending",
      sourceRunId: fixture.heartbeatRunId,
      createdByAgentId: fixture.agentId,
      addresseeAgentId: null,
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "governed_action",
      payload: expect.objectContaining({
        secretProposal: expect.objectContaining({
          proposalId: bindingResponse.body.id,
          sourceSecretLabel: "dev/vendor/token",
          configPath: "env.VENDOR_TOKEN",
          targetAgentId: fixture.agentId,
          targetAgentName: "Proposer",
          justification: "Inject for the task",
        }),
      }),
    });
    expect(JSON.stringify(confirmation.payload)).not.toContain("top-secret");
    expect(JSON.stringify(confirmation.payload)).not.toContain("fingerprint");
    expect(confirmation.payload).not.toHaveProperty("secretId");

    const agentApprovalDenied = await request(createAgentApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${secretResponse.body.id}/approve`)
      .send({});
    expect(agentApprovalDenied.status).toBe(403);
    expect(await db.select().from(companySecrets)).toHaveLength(0);

    const prerequisite = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingResponse.body.id}/approve`)
      .send({});
    expect(prerequisite.status).toBe(409);
    expect(await db.select().from(companySecrets)).toHaveLength(0);

    const approved = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingResponse.body.id}/approve`)
      .send({ cascade: true });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      status: "approved",
      appliedBindingConfigPath: "env.VENDOR_TOKEN",
      viewerCanApprove: false,
    });

    const proposalRows = await db.select().from(companySecretProposals);
    expect(proposalRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: secretResponse.body.id, status: "approved", valueCiphertext: null }),
      expect.objectContaining({ id: bindingResponse.body.id, status: "approved" }),
    ]));
    const [secret] = await db.select().from(companySecrets);
    expect(secret).toMatchObject({
      name: "dev/vendor/token",
      key: "vendor_token",
      createdByAgentId: fixture.agentId,
      createdByUserId: "board-user",
    });
    expect(await db.select().from(companySecretBindings)).toEqual([
      expect.objectContaining({ secretId: secret.id, targetId: fixture.agentId, configPath: "env.VENDOR_TOKEN" }),
    ]);
    const [agent] = await db.select().from(agents);
    expect(agent.adapterConfig).toMatchObject({
      env: { VENDOR_TOKEN: { type: "secret_ref", secretId: secret.id, version: "latest" } },
    });
    const actions = (await db.select().from(activityLog)).map((row) => row.action);
    expect(actions.filter((action) => action === "secret.proposal.approved")).toHaveLength(2);
    expect(actions).toEqual(expect.arrayContaining([
      "secret.proposal.created",
      "secret.created",
      "agent.updated",
      "secret.binding.created",
    ]));
    expect(await db.select().from(issueThreadInteractions)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: confirmation!.id,
        status: "accepted",
        result: expect.objectContaining({
          outcome: "accepted",
          secretProposal: expect.objectContaining({ status: "executed" }),
        }),
      }),
      expect.objectContaining({
        id: secretResponse.body.interactionId,
        status: "accepted",
        result: expect.objectContaining({
          outcome: "accepted",
          secretProposal: expect.objectContaining({ status: "executed" }),
        }),
      }),
    ]));
    expect(await db.select().from(issueComments)).toEqual([
      expect.objectContaining({
        issueId: fixture.issueId,
        authorUserId: "board-user",
        body: expect.stringContaining("GET /api/agents/me/secrets"),
      }),
    ]);
  });

  it("keeps an approved secret after binding fails and reuses it on retry", async () => {
    const fixture = await seedRun();
    const agentApp = createAgentApp(fixture);
    const boardApp = createBoardApp(fixture);
    const secret = await request(agentApp).post("/api/agents/me/secret-proposals").send({
      kind: "secret", name: "dev/retry/token", value: "retry-fixture", justification: "Needed by task",
    });
    const binding = await request(agentApp).post("/api/agents/me/secret-proposals").send({
      kind: "binding", secretProposalId: secret.body.id, configPath: "env.RETRY_TOKEN", justification: "Use saved secret",
    });
    expect(secret.status).toBe(201);
    expect(binding.status).toBe(201);
    await db.update(agents).set({ adapterConfig: { env: { RETRY_TOKEN: "existing-value" } } })
      .where(eq(agents.id, fixture.agentId));
    const approve = () => request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${binding.body.id}/approve`).send({ cascade: true });

    expect((await approve()).status).toBe(409);
    const [saved] = await db.select().from(companySecrets);
    expect(saved).toMatchObject({ name: "dev/retry/token", status: "active" });
    expect(await db.select().from(companySecretProposals)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: secret.body.id, status: "approved", createdSecretId: saved.id, valueCiphertext: null }),
      expect.objectContaining({ id: binding.body.id, status: "pending" }),
    ]));
    expect(await db.select().from(companySecretBindings)).toHaveLength(0);
    expect((await db.select().from(agents))[0].adapterConfig).toEqual({ env: { RETRY_TOKEN: "existing-value" } });
    expect((await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, binding.body.interactionId)))[0]?.status).toBe("pending");

    await db.update(agents).set({ adapterConfig: {} }).where(eq(agents.id, fixture.agentId));
    expect((await approve()).status).toBe(200);
    expect(await db.select().from(companySecrets)).toHaveLength(1);
    expect(await db.select().from(companySecretVersions)).toHaveLength(1);
    expect(await db.select().from(companySecretBindings)).toEqual([
      expect.objectContaining({ secretId: saved.id, targetId: fixture.agentId, configPath: "env.RETRY_TOKEN" }),
    ]);
    const history = await db.select().from(activityLog);
    expect(history.filter(row => row.action === "secret.created")).toHaveLength(1);
    expect(history.filter(row => row.action === "secret.proposal.approved")).toHaveLength(2);
  });

  it.each([
    ["an empty string", ""],
    ["an empty plain value", { type: "plain", value: "" }],
  ])("fills a target key left as %s instead of refusing the approved binding", async (_label, blank) => {
    const fixture = await seedRun();
    const agentApp = createAgentApp(fixture);
    const boardApp = createBoardApp(fixture);
    const secret = await request(agentApp).post("/api/agents/me/secret-proposals").send({
      kind: "secret", name: "dev/blank/token", value: "blank-fixture", justification: "Needed by task",
    });
    const binding = await request(agentApp).post("/api/agents/me/secret-proposals").send({
      kind: "binding", secretProposalId: secret.body.id, configPath: "env.BLANK_TOKEN", justification: "Use saved secret",
    });
    await db.update(agents).set({ adapterConfig: { env: { BLANK_TOKEN: blank, KEEP: "kept" } } })
      .where(eq(agents.id, fixture.agentId));

    const approved = await request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${binding.body.id}/approve`).send({ cascade: true });

    expect(approved.status).toBe(200);
    const [saved] = await db.select().from(companySecrets);
    const env = ((await db.select().from(agents))[0].adapterConfig as { env: Record<string, unknown> }).env;
    expect(env.BLANK_TOKEN).toMatchObject({ type: "secret_ref", secretId: saved.id, version: "latest" });
    expect(JSON.stringify(env.KEEP)).toContain("kept");
    expect(await db.select().from(companySecretBindings)).toEqual([
      expect.objectContaining({ secretId: saved.id, targetId: fixture.agentId, configPath: "env.BLANK_TOKEN" }),
    ]);
  });

  it("approves a binding without cascade after its secret proposal was approved separately", async () => {
    const fixture = await seedRun();
    const agentApp = createAgentApp(fixture);
    const boardApp = createBoardApp(fixture);
    const secretProposal = await request(agentApp)
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/sequential/token",
        value: "sequential-secret",
        justification: "Approve this first",
      });
    expect(secretProposal.status).toBe(201);

    const bindingProposal = await request(agentApp)
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        configPath: "env.SEQUENTIAL_TOKEN",
        justification: "Bind after separate approval",
      });
    expect(bindingProposal.status).toBe(201);

    const approvedSecret = await request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${secretProposal.body.id}/approve`)
      .send({});
    expect(approvedSecret.status).toBe(200);
    expect(approvedSecret.body).toMatchObject({ status: "approved", createdSecretId: expect.any(String) });

    const approvedBinding = await request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingProposal.body.id}/approve`)
      .send({});
    expect(approvedBinding.status).toBe(200);
    expect(approvedBinding.body).toMatchObject({
      status: "approved",
      appliedBindingConfigPath: "env.SEQUENTIAL_TOKEN",
    });
    expect(await db.select().from(companySecrets)).toHaveLength(1);
    expect(await db.select().from(companySecretBindings)).toEqual([
      expect.objectContaining({
        secretId: approvedSecret.body.createdSecretId,
        targetId: fixture.agentId,
        configPath: "env.SEQUENTIAL_TOKEN",
      }),
    ]);
  });

  it.each(["rejected", "approved", "pending"] as const)("deletes a secret whose %s binding proposal referenced it", async (outcome) => {
    const fixture = await seedRun();
    const secret = await secretService(db).create(fixture.companyId, {
      name: "dev/deploy/publishing",
      key: "DEPLOY_PUBLISHING",
      provider: "local_encrypted",
      value: "publishing-secret",
    });
    const proposals = createSecretProposalsService(db);
    const proposal = await proposals.createBinding({ companyId: fixture.companyId, heartbeatRunId: fixture.heartbeatRunId }, {
      secretId: secret.id,
      configPath: "env.PUBLISHING_API_KEY",
      justification: "Publish the site",
      bindingTargetPolicy: "self_and_reports",
    });
    if (outcome === "rejected") await proposals.transition(fixture.companyId, proposal.id, "rejected", { resolvedByUserId: "board-user" });
    if (outcome === "approved") {
      await proposals.approve(fixture.companyId, proposal.id, { resolvedByUserId: "board-user" });
      await db.delete(companySecretBindings).where(eq(companySecretBindings.secretId, secret.id));
    }

    // The proposal's secret reference used ON DELETE SET NULL, which the binding
    // shape check rejects, so deleting the secret failed with a 500.
    await db.update(issues).set({ assigneeAgentId: fixture.agentId }).where(eq(issues.id, fixture.issueId));
    const wakeup = vi.fn().mockResolvedValue(null);
    const persistedIssues = issueService(db);
    const addComment = vi.fn().mockResolvedValue(undefined);
    const deleted = await request(createBoardApp(fixture, {
      heartbeat: { wakeup },
      issues: { getById: persistedIssues.getById, addComment },
    })).delete(`/api/secrets/${secret.id}`);
    expect(deleted.status).toBe(200);
    // Only a pending proposal is rejected by the delete; it gets the normal rejection signal.
    expect(addComment).toHaveBeenCalledTimes(outcome === "pending" ? 1 : 0);
    if (outcome === "pending") {
      expect(addComment.mock.calls[0]?.[1]).toContain("Status: **rejected**");
      expect(addComment.mock.calls[0]?.[1]).toContain("The referenced secret was deleted.");
    }
    expect(wakeup).toHaveBeenCalledTimes(outcome === "pending" ? 1 : 0);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id))).toEqual([]);
    expect(await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, proposal.id))).toEqual([]);
    // A pending review card closes as rejected instead of pointing at a deleted proposal.
    const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, proposal.interactionId!));
    expect(card?.status).toBe(outcome === "approved" ? "accepted" : "rejected");
  });

  it("refuses a new binding proposal for a secret that a delete already marked deleted", async () => {
    const fixture = await seedRun();
    const secret = await secretService(db).create(fixture.companyId, {
      name: "dev/deploy/deleting",
      key: "DEPLOY_DELETING",
      provider: "local_encrypted",
      value: "deleting-secret",
    });
    let proposalDuringDelete: unknown;
    await secretService(db).remove(secret.id, {
      beforeDelete: async () => {
        proposalDuringDelete = await createSecretProposalsService(db).createBinding(
          { companyId: fixture.companyId, heartbeatRunId: fixture.heartbeatRunId },
          { secretId: secret.id, configPath: "env.LATE_KEY", justification: "Late request", bindingTargetPolicy: "self_and_reports" },
        ).catch((error: unknown) => error);
      },
    });
    expect(proposalDuringDelete).toMatchObject({ status: 404 });
    expect(await db.select().from(companySecretProposals)).toEqual([]);
  });

  it("proposes and approves a binding by resolving the proposer's own sourceConfigPath", async () => {
    const fixture = await seedRun();
    const sourceSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/source-path/token",
      key: "SOURCE_PATH_TOKEN",
      provider: "local_encrypted",
      value: "source-path-secret",
    });
    await secretService(db).createBinding({
      companyId: fixture.companyId,
      secretId: sourceSecret.id,
      targetType: "agent",
      targetId: fixture.agentId,
      configPath: "access.existing_source",
    });

    const proposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        sourceConfigPath: "access.existing_source",
        configPath: "access.new_alias",
        justification: "Reuse the credential under the task-specific alias",
      });

    expect(proposal.status).toBe(201);
    expect(proposal.body).toMatchObject({
      kind: "binding",
      secretId: sourceSecret.id,
      configPath: "access.new_alias",
      target: { id: fixture.agentId },
    });
    expect(await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, proposal.body.id)))
      .toEqual([expect.objectContaining({ secretId: sourceSecret.id, targetId: fixture.agentId })]);

    const approved = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposal.body.id}/approve`)
      .send({});

    expect(approved.status).toBe(200);
    expect(await db.select().from(companySecretBindings)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        secretId: sourceSecret.id,
        targetId: fixture.agentId,
        configPath: "access.new_alias",
      }),
    ]));
  });

  it("rejects binding proposals that provide both secretId and sourceConfigPath", async () => {
    const fixture = await seedRun();
    const sourceSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/mutual-exclusion/token",
      key: "MUTUAL_EXCLUSION_TOKEN",
      provider: "local_encrypted",
      value: "mutual-exclusion-secret",
    });
    await secretService(db).createBinding({
      companyId: fixture.companyId,
      secretId: sourceSecret.id,
      targetType: "agent",
      targetId: fixture.agentId,
      configPath: "access.mutual_exclusion_source",
    });

    const response = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: sourceSecret.id,
        sourceConfigPath: "access.mutual_exclusion_source",
        configPath: "access.new_alias",
        justification: "This request is intentionally ambiguous",
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/exactly one of secretId, sourceConfigPath, or secretProposalId/);
    expect(await db.select().from(companySecretProposals)).toHaveLength(0);
  });

  it("accepts a user-scoped source secret only through the proposer's existing binding", async () => {
    const fixture = await seedRun();
    const secrets = secretService(db);
    const definition = await secrets.createUserSecretDefinition(fixture.companyId, {
      key: "personal_source_token",
      name: "Personal source token",
      provider: "local_encrypted",
    });
    const userSecret = await secrets.createCurrentUserSecretValue(fixture.companyId, "user-1", {
      definitionId: definition.id,
      value: "personal-source-secret",
    });
    await agentService(db).update(fixture.agentId, {
      adapterConfig: {
        "access.personal_source": {
          type: "user_secret_ref",
          key: definition.key,
          version: "latest",
          required: true,
          allowMissingOverride: false,
        },
      },
    });

    const proposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        sourceConfigPath: "access.personal_source",
        configPath: "access.personal_alias",
        justification: "Reuse the already-bound user credential",
      });

    expect(proposal.status).toBe(201);
    expect(proposal.body).toMatchObject({ secretId: userSecret.id, target: { id: fixture.agentId } });

    const approved = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposal.body.id}/approve`)
      .send({});

    expect(approved.status).toBe(200);
    const updatedAgent = await agentService(db).getById(fixture.agentId);
    expect(updatedAgent?.adapterConfig).toMatchObject({
      "access.personal_alias": {
        type: "user_secret_ref",
        key: definition.key,
        version: "latest",
        required: true,
        allowMissingOverride: false,
      },
    });
    expect(await db.select().from(userSecretDeclarations).where(eq(userSecretDeclarations.targetId, fixture.agentId)))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({
          userSecretDefinitionId: definition.id,
          configPath: "access.personal_source",
        }),
        expect.objectContaining({
          userSecretDefinitionId: definition.id,
          configPath: "access.personal_alias",
        }),
      ]));
  });

  it("preserves user-secret declaration semantics when rebinding a source secret to a report", async () => {
    const fixture = await seedRun();
    const reportAgentId = randomUUID();
    await db.insert(agents).values({
      id: reportAgentId,
      companyId: fixture.companyId,
      name: "Report",
      role: "engineer",
      reportsTo: fixture.agentId,
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });
    const secrets = secretService(db);
    const definition = await secrets.createUserSecretDefinition(fixture.companyId, {
      key: "personal_report_source_token",
      name: "Personal report source token",
      provider: "local_encrypted",
    });
    const userSecret = await secrets.createCurrentUserSecretValue(fixture.companyId, "user-1", {
      definitionId: definition.id,
      value: "personal-report-source-secret",
    });
    await secrets.createCurrentUserSecretValue(fixture.companyId, "user-2", {
      definitionId: definition.id,
      value: "second-user-report-secret",
    });
    await agentService(db).update(fixture.agentId, {
      adapterConfig: {
        "access.personal_report_source": {
          type: "user_secret_ref",
          key: definition.key,
          version: "latest",
          required: true,
          allowMissingOverride: false,
        },
      },
    });

    const proposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        sourceConfigPath: "access.personal_report_source",
        targetAgentId: reportAgentId,
        configPath: "access.personal_alias",
        justification: "Attempt to pass a personal credential to a report",
      });

    expect(proposal.status).toBe(201);
    expect(proposal.body).toMatchObject({ secretId: userSecret.id, target: { id: reportAgentId } });

    const approved = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposal.body.id}/approve`)
      .send({});

    expect(approved.status).toBe(200);
    const report = await agentService(db).getById(reportAgentId);
    expect(report?.adapterConfig).toMatchObject({
      "access.personal_alias": {
        type: "user_secret_ref",
        key: definition.key,
        version: "latest",
        required: true,
        allowMissingOverride: false,
      },
    });
    expect(await db.select().from(userSecretDeclarations).where(and(
      eq(userSecretDeclarations.targetId, reportAgentId),
      eq(userSecretDeclarations.configPath, "access.personal_alias"),
    ))).toEqual([expect.objectContaining({ userSecretDefinitionId: definition.id })]);
    await expect(secrets.resolveUserSecretValue(
      fixture.companyId,
      {
        definitionKey: definition.key,
        responsibleUserId: "user-1",
      },
      {
        consumerType: "agent",
        consumerId: reportAgentId,
        configPath: "access.personal_alias",
      },
    )).resolves.toMatchObject({ value: "personal-report-source-secret" });
    await expect(secrets.resolveUserSecretValue(
      fixture.companyId,
      {
        definitionKey: definition.key,
        responsibleUserId: "user-2",
      },
      {
        consumerType: "agent",
        consumerId: reportAgentId,
        configPath: "access.personal_alias",
      },
    )).resolves.toMatchObject({ value: "second-user-report-secret" });
  });

  it("returns 404 when sourceConfigPath is missing or belongs to another agent", async () => {
    const fixture = await seedRun();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: fixture.companyId,
      name: "Other agent",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });
    const otherSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/other-agent/token",
      key: "OTHER_AGENT_TOKEN",
      provider: "local_encrypted",
      value: "other-agent-secret",
    });
    await secretService(db).createBinding({
      companyId: fixture.companyId,
      secretId: otherSecret.id,
      targetType: "agent",
      targetId: otherAgentId,
      configPath: "access.other_agent_only",
    });
    const agentApp = createAgentApp(fixture);

    const missing = await request(agentApp)
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        sourceConfigPath: "access.does_not_exist",
        configPath: "access.new_alias",
        justification: "Try an unresolved source",
      });
    const crossAgent = await request(agentApp)
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        sourceConfigPath: "access.other_agent_only",
        configPath: "access.new_alias",
        justification: "Try another agent's source",
      });

    expect(missing.status).toBe(404);
    expect(crossAgent.status).toBe(404);
    expect(missing.body.error).toBe("Source secret binding not found");
    expect(crossAgent.body.error).toBe("Source secret binding not found");
    expect(await db.select().from(companySecretProposals)).toHaveLength(0);
  });

  it("serializes proposal quotas and exposes bounded list pagination", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/quota/source",
      key: "QUOTA_SOURCE",
      provider: "local_encrypted",
      value: "quota-source-secret",
    });
    await secretService(db).createBinding({
      companyId: fixture.companyId,
      secretId: liveSecret.id,
      targetType: "agent",
      targetId: fixture.agentId,
      configPath: "access.quota_source",
    });
    const agentApp = createAgentApp(fixture);

    const responses = await Promise.all(Array.from({ length: 21 }, (_, index) =>
      request(agentApp)
        .post("/api/agents/me/secret-proposals")
        .send({
          kind: "binding",
          sourceConfigPath: "access.quota_source",
          configPath: `env.QUOTA_${index}`,
          justification: "Exercise the concurrent proposal cap",
        })));
    expect(responses.filter((response) => response.status === 201)).toHaveLength(20);
    expect(responses.filter((response) => response.status === 422)).toHaveLength(1);
    expect(await db.select().from(companySecretProposals)).toHaveLength(20);
    expect(await db.select().from(activityLog)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "secret.proposal.denied" }),
    ]));

    const firstPage = await request(agentApp).get("/api/agents/me/secret-proposals?limit=7&offset=0");
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.proposals).toHaveLength(7);
    expect(firstPage.body.nextOffset).toBe(7);
    expect(firstPage.headers["x-next-offset"]).toBe("7");

    const lastBoardPage = await request(createBoardApp(fixture))
      .get(`/api/companies/${fixture.companyId}/secret-proposals?status=pending&limit=7&offset=14`);
    expect(lastBoardPage.status).toBe(200);
    expect(lastBoardPage.body).toHaveLength(6);
    expect(lastBoardPage.headers["x-next-offset"]).toBeUndefined();
  });

  it("lists decided proposals by decision time when asked, and rejects an unknown order", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/order/source",
      key: "ORDER_SOURCE",
      provider: "local_encrypted",
      value: "order-source-secret",
    });
    await secretService(db).createBinding({
      companyId: fixture.companyId,
      secretId: liveSecret.id,
      targetType: "agent",
      targetId: fixture.agentId,
      configPath: "access.order_source",
    });
    const agentApp = createAgentApp(fixture);
    const created: string[] = [];
    for (const index of [0, 1, 2]) {
      const response = await request(agentApp)
        .post("/api/agents/me/secret-proposals")
        .send({
          kind: "binding",
          sourceConfigPath: "access.order_source",
          configPath: `env.ORDER_${index}`,
          justification: "Exercise decision-time ordering",
        });
      expect(response.status).toBe(201);
      created.push(response.body.id);
    }
    // Decide them in the opposite order to their creation: the oldest request is decided last.
    const decidedAt = [3, 2, 1].map((minutes) => new Date(Date.UTC(2026, 0, 1, 12, minutes)));
    for (const [index, id] of created.entries()) {
      await db.update(companySecretProposals)
        .set({ status: "rejected", resolvedAt: decidedAt[index], createdAt: new Date(Date.UTC(2026, 0, 1, 10, index)) })
        .where(eq(companySecretProposals.id, id));
    }
    const boardApp = createBoardApp(fixture);
    const base = `/api/companies/${fixture.companyId}/secret-proposals?status=rejected`;

    const byDecision = await request(boardApp).get(`${base}&order=resolved`);
    expect(byDecision.status).toBe(200);
    expect(byDecision.body.map((row: { id: string }) => row.id)).toEqual(created);

    const byCreation = await request(boardApp).get(base);
    expect(byCreation.body.map((row: { id: string }) => row.id)).toEqual([...created].reverse());

    const topDecision = await request(boardApp).get(`${base}&order=resolved&limit=1`);
    expect(topDecision.body.map((row: { id: string }) => row.id)).toEqual([created[0]]);

    expect((await request(boardApp).get(`${base}&order=newest`)).status).toBe(422);
  });

  it("bounds each expiry sweep batch", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/sweep/source",
      key: "SWEEP_SOURCE",
      provider: "local_encrypted",
      value: "sweep-source-secret",
    });
    const agentApp = createAgentApp(fixture);
    for (let index = 0; index < 3; index += 1) {
      const response = await request(agentApp)
        .post("/api/agents/me/secret-proposals")
        .send({
          kind: "binding",
          secretId: liveSecret.id,
          configPath: `env.SWEEP_${index}`,
          justification: "Exercise bounded expiry cleanup",
        });
      expect(response.status).toBe(201);
    }
    await db.update(companySecretProposals).set({ expiresAt: new Date(Date.now() - 1_000) });

    const proposals = createSecretProposalsService(db);
    let injectedCollision = false;
    await expect(proposals.sweepExpired(new Date(), 2, async (companyId, proposalId) => {
      if (!injectedCollision) {
        injectedCollision = true;
        throw conflict("Proposal is no longer pending");
      }
      return proposals.transition(companyId, proposalId, "expired", { reason: "Pending proposal expired" });
    })).resolves.toBe(1);
    expect((await db.select().from(companySecretProposals)).filter((proposal) => proposal.status === "pending"))
      .toHaveLength(2);
    await expect(proposals.sweepExpired(new Date(), 2)).resolves.toBe(2);
  });

  it("mirrors binding proposal rejection, withdrawal, and expiry onto linked cards", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/lifecycle/source",
      key: "LIFECYCLE_SOURCE",
      provider: "local_encrypted",
      value: "lifecycle-secret",
    });
    const agentApp = createAgentApp(fixture);
    const boardApp = createBoardApp(fixture);
    const createBinding = async (configPath: string) => request(agentApp)
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: liveSecret.id,
        configPath,
        justification: "Exercise mirrored lifecycle",
      });

    const rejected = await createBinding("access.REJECTED_ALIAS");
    expect(rejected.status).toBe(201);
    expect((await request(boardApp)
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${rejected.body.id}/reject`)
      .send({ reason: "Use a narrower alias" })).status).toBe(200);

    const withdrawn = await createBinding("access.WITHDRAWN_ALIAS");
    expect(withdrawn.status).toBe(201);
    expect((await request(agentApp)
      .delete(`/api/agents/me/secret-proposals/${withdrawn.body.id}`)).status).toBe(200);

    const expired = await createBinding("access.EXPIRED_ALIAS");
    expect(expired.status).toBe(201);
    await db.update(companySecretProposals)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(companySecretProposals.id, expired.body.id));
    await expect(createSecretProposalsService(db).sweepExpired()).resolves.toBe(1);

    const proposalRows = await db.select().from(companySecretProposals);
    const cards = await db.select().from(issueThreadInteractions);
    const cardByProposalId = new Map(cards.map((card) => {
      const payload = card.payload as { secretProposal?: { proposalId?: string } };
      return [payload.secretProposal?.proposalId, card];
    }));
    expect(proposalRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: rejected.body.id, status: "rejected" }),
      expect.objectContaining({ id: withdrawn.body.id, status: "withdrawn" }),
      expect.objectContaining({ id: expired.body.id, status: "expired" }),
    ]));
    expect(cardByProposalId.get(rejected.body.id)).toMatchObject({ status: "rejected" });
    expect(cardByProposalId.get(withdrawn.body.id)).toMatchObject({ status: "cancelled" });
    expect(cardByProposalId.get(expired.body.id)).toMatchObject({ status: "expired" });
  });

  it("mirrors card rejection onto the linked binding proposal", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/card-lifecycle/source",
      key: "CARD_LIFECYCLE_SOURCE",
      provider: "local_encrypted",
      value: "card-lifecycle-secret",
    });
    const proposed = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: liveSecret.id,
        configPath: "access.CARD_REJECTED_ALIAS",
        justification: "Exercise reverse lifecycle mirroring",
      });
    expect(proposed.status).toBe(201);

    const [card] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, proposed.body.interactionId));
    expect(card).toMatchObject({ status: "pending" });
    await issueThreadInteractionService(db).rejectInteraction(
      { id: fixture.issueId, companyId: fixture.companyId, status: "in_progress" },
      card!.id,
      { reason: "Use the canonical binding name" },
      { userId: "board-user", source: "local_implicit" },
    );

    expect(await db.select().from(companySecretProposals)
      .where(eq(companySecretProposals.id, proposed.body.id)))
      .toEqual([expect.objectContaining({
        status: "rejected",
        resolutionReason: "Use the canonical binding name",
      })]);
  });

  it("settles an accepted card execution failure on both the card and proposal", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/card-failure/source",
      key: "CARD_FAILURE_SOURCE",
      provider: "local_encrypted",
      value: "card-failure-secret",
    });
    const proposed = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: liveSecret.id,
        configPath: "access.CARD_FAILED_ALIAS",
        justification: "Exercise atomic execution failure settlement",
      });
    expect(proposed.status).toBe(201);
    await db.update(issueThreadInteractions)
      .set({
        status: "accepted",
        result: { version: 1, outcome: "accepted" },
        resolvedByUserId: "board-user",
        resolvedAt: new Date(),
      })
      .where(eq(issueThreadInteractions.id, proposed.body.interactionId));

    const card = await issueThreadInteractionService(db).recordSecretProposalExecutionResult(
      { id: fixture.issueId, companyId: fixture.companyId },
      proposed.body.interactionId,
      proposed.body.id,
      { status: "failed", errorCode: "permission_denied" },
    );

    expect(card).toMatchObject({
      status: "accepted",
      result: {
        outcome: "accepted",
        secretProposal: { status: "failed", errorCode: "permission_denied" },
      },
    });
    expect(await db.select().from(companySecretProposals)
      .where(eq(companySecretProposals.id, proposed.body.id)))
      .toEqual([expect.objectContaining({
        status: "rejected",
        resolvedByUserId: "board-user",
        resolutionReason: "Interaction acceptance failed: permission_denied",
      })]);
  });

  it("cascade-rejects dependent binding proposals and interactions when secret interaction execution fails", async () => {
    const fixture = await seedRun();
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/card-failed-secret/key",
        key: "CARD_FAILED_SECRET_KEY",
        value: "secret-value-for-cascade-test",
        justification: "Exercise cascade rejection on secret execution failure",
      });
    expect(secretProposal.status).toBe(201);
    const bindingProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        configPath: "access.CARD_FAILED_SECRET_KEY",
        justification: "Bind the proposed secret",
      });
    expect(bindingProposal.status).toBe(201);
    expect(bindingProposal.body.interactionId).toBeTruthy();

    await db.update(issueThreadInteractions)
      .set({
        status: "accepted",
        result: { version: 1, outcome: "accepted" },
        resolvedByUserId: "board-user",
        resolvedAt: new Date(),
      })
      .where(eq(issueThreadInteractions.id, secretProposal.body.interactionId));

    const card = await issueThreadInteractionService(db).recordSecretProposalExecutionResult(
      { id: fixture.issueId, companyId: fixture.companyId },
      secretProposal.body.interactionId,
      secretProposal.body.id,
      { status: "failed", errorCode: "secret_name_conflict" },
    );

    expect(card).toMatchObject({
      status: "accepted",
      result: {
        outcome: "accepted",
        secretProposal: { status: "failed", errorCode: "secret_name_conflict" },
      },
    });
    expect(await db.select().from(companySecretProposals)
      .where(eq(companySecretProposals.id, bindingProposal.body.id)))
      .toEqual([expect.objectContaining({
        status: "rejected",
        resolvedByUserId: "board-user",
        resolutionReason: `Dependent secret proposal ${secretProposal.body.id} was rejected`,
      })]);
    expect(await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, bindingProposal.body.interactionId)))
      .toEqual([expect.objectContaining({
        status: "rejected",
      })]);
  });

  it("waits on the issue before locking a linked proposal during card rejection", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/card-lock-order/source",
      key: "CARD_LOCK_ORDER_SOURCE",
      provider: "local_encrypted",
      value: "card-lock-order-secret",
    });
    const proposed = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: liveSecret.id,
        configPath: "access.CARD_LOCK_ORDER_ALIAS",
        justification: "Verify the proposal-to-issue lock order",
      });
    expect(proposed.status).toBe(201);

    const releaseIssueLock = await holdIssueRowLock(fixture.issueId);

    const rejection = issueThreadInteractionService(db).rejectInteraction(
      { id: fixture.issueId, companyId: fixture.companyId, status: "in_progress" },
      proposed.body.interactionId,
      { reason: "Reject after the lock-order check" },
      { userId: "board-user", source: "local_implicit" },
    );

    try {
      expect(await waitForBlockedForUpdate("issues")).toBe(true);

      // Terminal issue transitions already hold the issue before expiring a
      // proposal. Rejection must wait there without taking the proposal first.
      await expect(lockProposalNowait(proposed.body.id)).resolves.toBeUndefined();
    } finally {
      await releaseIssueLock();
    }

    await expect(rejection).resolves.toMatchObject({ status: "rejected" });
  });

  it("waits on the issue before locking a proposal execution result", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/execution-lock-order/source",
      key: "EXECUTION_LOCK_ORDER_SOURCE",
      provider: "local_encrypted",
      value: "execution-lock-order-secret",
    });
    const proposed = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: liveSecret.id,
        configPath: "access.EXECUTION_LOCK_ORDER_ALIAS",
        justification: "Verify execution result lock ordering",
      });
    expect(proposed.status).toBe(201);
    await db.update(issueThreadInteractions)
      .set({
        status: "accepted",
        result: { version: 1, outcome: "accepted" },
        resolvedByUserId: "board-user",
        resolvedAt: new Date(),
      })
      .where(eq(issueThreadInteractions.id, proposed.body.interactionId));

    const releaseIssueLock = await holdIssueRowLock(fixture.issueId);

    const recording = issueThreadInteractionService(db).recordSecretProposalExecutionResult(
      { id: fixture.issueId, companyId: fixture.companyId },
      proposed.body.interactionId,
      proposed.body.id,
      { status: "failed", errorCode: "permission_denied" },
    );

    try {
      expect(await waitForBlockedForUpdate("issues")).toBe(true);
      await expect(lockProposalNowait(proposed.body.id)).resolves.toBeUndefined();
    } finally {
      await releaseIssueLock();
    }

    await expect(recording).resolves.toMatchObject({
      status: "accepted",
      result: { secretProposal: { status: "failed", errorCode: "permission_denied" } },
    });
  });

  it("keeps proposal and card consistent when approval races card rejection", async () => {
    const fixture = await seedRun();
    const liveSecret = await secretService(db).create(fixture.companyId, {
      name: "dev/card-race/source",
      key: "CARD_RACE_SOURCE",
      provider: "local_encrypted",
      value: "card-race-secret",
    });
    const proposed = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretId: liveSecret.id,
        configPath: "access.CARD_RACE_ALIAS",
        justification: "Exercise proposal and card lock ordering",
      });
    expect(proposed.status).toBe(201);

    const [approval, rejection] = await Promise.allSettled([
      request(createBoardApp(fixture))
        .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposed.body.id}/approve`)
        .send({}),
      issueThreadInteractionService(db).rejectInteraction(
        { id: fixture.issueId, companyId: fixture.companyId, status: "in_progress" },
        proposed.body.interactionId,
        { reason: "Reject the racing request" },
        { userId: "board-user", source: "local_implicit" },
      ),
    ]);
    expect(approval.status).toBe("fulfilled");
    if (approval.status !== "fulfilled") throw approval.reason;
    expect([200, 409]).toContain(approval.value.status);
    expect(rejection.status).toBe(approval.value.status === 200 ? "rejected" : "fulfilled");

    const [proposal] = await db.select().from(companySecretProposals)
      .where(eq(companySecretProposals.id, proposed.body.id));
    const [card] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, proposed.body.interactionId));
    if (proposal!.status === "approved") {
      expect(card).toMatchObject({
        status: "accepted",
        result: { secretProposal: { status: "executed" } },
      });
    } else {
      expect(proposal).toMatchObject({ status: "rejected" });
      expect(card).toMatchObject({
        status: "rejected",
        result: { secretProposal: { status: "rejected" } },
      });
    }
  });

  it("denies direct and cascade approval after a proposal expires", async () => {
    const fixture = await seedRun();
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/expired/token",
        value: "expired-secret",
        justification: "Needed before the retention window elapsed",
      });
    const bindingProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        configPath: "env.EXPIRED_TOKEN",
        justification: "Inject the proposed secret",
      });
    await db.update(companySecretProposals)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(companySecretProposals.id, secretProposal.body.id));

    const directApproval = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${secretProposal.body.id}/approve`)
      .send({});
    expect(directApproval.status).toBe(409);

    const cascadeApproval = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingProposal.body.id}/approve`)
      .send({ cascade: true });
    expect(cascadeApproval.status).toBe(409);
    expect(await db.select().from(companySecrets)).toHaveLength(0);
  });

  it("rechecks expiry after acquiring the proposal approval lock", async () => {
    const fixture = await seedRun();
    const proposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/expiry-race/token",
        value: "expiry-race-secret",
        justification: "Exercise the approval boundary",
      });
    let approvalPromise = null as Promise<{ status: number; body: Record<string, unknown> }> | null;

    await db.transaction(async (tx) => {
      await tx.select().from(companySecretProposals)
        .where(eq(companySecretProposals.id, proposal.body.id))
        .for("update");
      approvalPromise = request(createBoardApp(fixture))
        .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposal.body.id}/approve`)
        .send({})
        .then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await tx.update(companySecretProposals)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(companySecretProposals.id, proposal.body.id));
    });

    const approval = await approvalPromise;
    expect(approval?.status).toBe(409);
    expect(await db.select().from(companySecrets)).toHaveLength(0);
    expect(await db.select().from(companySecretProposals)).toEqual([
      expect.objectContaining({ id: proposal.body.id, status: "pending" }),
    ]);
  });

  it("returns 409 without mutation when the current org graph no longer permits the stored binding target", async () => {
    const fixture = await seedRun();
    const targetAgentId = randomUUID();
    await db.insert(agents).values({
      id: targetAgentId,
      companyId: fixture.companyId,
      name: "Report",
      role: "engineer",
      reportsTo: fixture.agentId,
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({ kind: "secret", name: "dev/reorg/token", value: "reorg-secret", justification: "Needed by report" });
    const bindingProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        targetAgentId,
        configPath: "access.REORG_TOKEN",
        justification: "Give the report API access",
      });
    expect(bindingProposal.status).toBe(201);

    await db.update(agents).set({ reportsTo: null }).where(eq(agents.id, targetAgentId));
    const response = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingProposal.body.id}/approve`)
      .send({ cascade: true });
    expect(response.status).toBe(409);
    expect(await db.select().from(companySecrets)).toHaveLength(0);
    expect((await db.select().from(companySecretProposals)).every((proposal) => proposal.status === "pending")).toBe(true);
  });


  it("rejects bindings that reference terminal secret proposals", async () => {
    const fixture = await seedRun();
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/withdrawn/token",
        value: "withdrawn-secret",
        justification: "No longer needed",
      });
    expect(secretProposal.status).toBe(201);

    const withdrawn = await request(createAgentApp(fixture))
      .delete(`/api/agents/me/secret-proposals/${secretProposal.body.id}`);
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.status).toBe("withdrawn");

    const bindingProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        configPath: "env.WITHDRAWN_TOKEN",
        justification: "Reference a terminal dependency",
      });
    expect(bindingProposal.status).toBe(422);
    expect(bindingProposal.body.error).toContain("no longer pending");
    expect(await db.select().from(companySecretProposals)).toEqual([
      expect.objectContaining({ id: secretProposal.body.id, status: "withdrawn" }),
    ]);
  });

  it("serializes binding creation with concurrent dependency rejection", async () => {
    const fixture = await seedRun();
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/concurrent-reject/token",
        value: "concurrent-reject-secret",
        justification: "Create a binding while review is pending",
      });
    expect(secretProposal.status).toBe(201);

    const advisoryLockKey = 147460186;
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION paperclip_test_pause_binding_proposal()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        IF NEW.kind = 'binding' THEN
          PERFORM pg_advisory_xact_lock(${advisoryLockKey});
          PERFORM pg_sleep(1);
        END IF;
        RETURN NEW;
      END
      $function$;
      CREATE TRIGGER paperclip_test_pause_binding_proposal
      BEFORE INSERT ON company_secret_proposals
      FOR EACH ROW EXECUTE FUNCTION paperclip_test_pause_binding_proposal();
    `));

    try {
      const bindingPromise = request(createAgentApp(fixture))
        .post("/api/agents/me/secret-proposals")
        .send({
          kind: "binding",
          secretProposalId: secretProposal.body.id,
          configPath: "env.CONCURRENT_REJECT_TOKEN",
          justification: "Exercise dependency serialization",
        })
        .then((response) => response);

      let bindingPaused = false;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const lockAvailable = await db.transaction(async (tx) => {
          const [result] = await tx.execute<{ acquired: boolean }>(
            sql`SELECT pg_try_advisory_lock(${advisoryLockKey}) AS acquired`,
          );
          if (result?.acquired) {
            await tx.execute(sql`SELECT pg_advisory_unlock(${advisoryLockKey})`);
          }
          return result?.acquired ?? false;
        });
        if (!lockAvailable) {
          bindingPaused = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(bindingPaused).toBe(true);

      let rejectionFinished = false;
      const rejectionPromise = request(createBoardApp(fixture))
        .post(`/api/companies/${fixture.companyId}/secret-proposals/${secretProposal.body.id}/reject`)
        .send({ reason: "Reject during binding creation" })
        .then((response) => {
          rejectionFinished = true;
          return response;
        });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(rejectionFinished).toBe(false);

      const binding = await bindingPromise;
      const rejection = await rejectionPromise;
      expect(binding.status).toBe(201);
      expect(rejection.status).toBe(200);
    } finally {
      await db.execute(sql.raw(`
        DROP TRIGGER IF EXISTS paperclip_test_pause_binding_proposal ON company_secret_proposals;
        DROP FUNCTION IF EXISTS paperclip_test_pause_binding_proposal();
      `));
    }

    expect(await db.select().from(companySecretProposals)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: secretProposal.body.id, status: "rejected" }),
      expect.objectContaining({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        status: "rejected",
        resolutionReason: `Dependent secret proposal ${secretProposal.body.id} was rejected`,
      }),
    ]));
    expect(await db.select().from(issueThreadInteractions)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ id: secretProposal.body.interactionId, status: "rejected" }),
    ]));
  });

  it("cascade-rejects pending binding proposals when their secret proposal is withdrawn", async () => {
    const fixture = await seedRun();
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/cascade/token",
        value: "cascade-secret",
        justification: "Temporary access",
      });
    const bindingProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        configPath: "env.CASCADE_TOKEN",
        justification: "Use the temporary secret",
      });
    expect(bindingProposal.status).toBe(201);

    const withdrawn = await request(createAgentApp(fixture))
      .delete(`/api/agents/me/secret-proposals/${secretProposal.body.id}`);
    expect(withdrawn.status).toBe(200);

    expect(await db.select().from(companySecretProposals)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: secretProposal.body.id, status: "withdrawn" }),
      expect.objectContaining({
        id: bindingProposal.body.id,
        status: "rejected",
        resolutionReason: `Dependent secret proposal ${secretProposal.body.id} was withdrawn`,
      }),
    ]));
  });

  it("rechecks the org graph after secret approval commits", async () => {
    const fixture = await seedRun();
    const targetAgentId = randomUUID();
    await db.insert(agents).values({
      id: targetAgentId,
      companyId: fixture.companyId,
      name: "Concurrent report",
      role: "engineer",
      reportsTo: fixture.agentId,
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });
    const secretProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "dev/concurrent-reorg/token",
        value: "concurrent-reorg-secret",
        justification: "Needed by report",
      });
    const bindingProposal = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: secretProposal.body.id,
        targetAgentId,
        configPath: "access.CONCURRENT_REORG_TOKEN",
        justification: "Give the report API access",
      });
    expect(bindingProposal.status).toBe(201);

    const advisoryLockKey = 147460185;
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION paperclip_test_pause_secret_approval()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        PERFORM pg_advisory_xact_lock(${advisoryLockKey});
        PERFORM pg_sleep(1);
        RETURN NEW;
      END
      $function$;
      CREATE TRIGGER paperclip_test_pause_secret_approval
      BEFORE INSERT ON company_secrets
      FOR EACH ROW EXECUTE FUNCTION paperclip_test_pause_secret_approval();
    `));

    try {
      const approvalPromise = request(createBoardApp(fixture))
        .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingProposal.body.id}/approve`)
        .send({ cascade: true })
        .then((response) => response);

      let approvalPaused = false;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const lockAvailable = await db.transaction(async (tx) => {
          const [result] = await tx.execute<{ acquired: boolean }>(
            sql`SELECT pg_try_advisory_lock(${advisoryLockKey}) AS acquired`,
          );
          if (result?.acquired) {
            await tx.execute(sql`SELECT pg_advisory_unlock(${advisoryLockKey})`);
          }
          return result?.acquired ?? false;
        });
        if (!lockAvailable) {
          approvalPaused = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(approvalPaused).toBe(true);

      let reorgFinished = false;
      const reorgPromise = db.update(agents)
        .set({ reportsTo: null })
        .where(eq(agents.id, targetAgentId))
        .then(() => {
          reorgFinished = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(reorgFinished).toBe(false);

      const approval = await approvalPromise;
      await reorgPromise;
      expect(approval.status).toBe(409);
      expect(approval.body.error).toContain("chain-of-command policy");
    } finally {
      await db.execute(sql.raw(`
        DROP TRIGGER IF EXISTS paperclip_test_pause_secret_approval ON company_secrets;
        DROP FUNCTION IF EXISTS paperclip_test_pause_secret_approval();
      `));
    }

    expect(await db.select().from(companySecretBindings)).toHaveLength(0);
    expect(await db.select().from(companySecrets)).toHaveLength(1);
    expect(await db.select().from(companySecretProposals)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: secretProposal.body.id, status: "approved", valueCiphertext: null }),
      expect.objectContaining({ id: bindingProposal.body.id, status: "pending" }),
    ]));
    expect(await db.select({ reportsTo: agents.reportsTo }).from(agents).where(eq(agents.id, targetAgentId)))
      .toEqual([{ reportsTo: null }]);
  });

  it("creates an inline interaction for secret proposals and filters board proposals by originIssueId", async () => {
    const fixture = await seedRun();
    const [otherIssue] = await db.insert(issues).values({
      companyId: fixture.companyId,
      title: "Other task",
      identifier: "PAP-99999",
    }).returning();

    const secretResponse = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "XAI_API_KEY",
        description: "xAI key for research",
        value: "xai-super-secret-value",
        justification: "Needed for Grok search in this chat",
      });
    expect(secretResponse.status).toBe(201);
    expect(secretResponse.body.interactionId).toEqual(expect.any(String));

    const [interaction] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, secretResponse.body.interactionId));
    expect(interaction).toMatchObject({
      issueId: fixture.issueId,
      kind: "request_confirmation",
      status: "pending",
      title: "Approve suggested secret",
      payload: expect.objectContaining({
        secretProposal: expect.objectContaining({
          proposalId: secretResponse.body.id,
          proposalKind: "secret",
          sourceSecretLabel: "XAI_API_KEY",
          proposedKey: "xai_api_key",
          proposedDescription: "xAI key for research",
          justification: "Needed for Grok search in this chat",
        }),
      }),
    });
    expect(JSON.stringify(interaction.payload)).not.toContain("xai-super-secret-value");
    expect(JSON.stringify(interaction.payload)).not.toContain("fingerprint");

    const matchingList = await request(createBoardApp(fixture))
      .get(`/api/companies/${fixture.companyId}/secret-proposals?status=pending&originIssueId=${fixture.issueId}`);
    expect(matchingList.status).toBe(200);
    expect(matchingList.body).toHaveLength(1);
    expect(matchingList.body[0]).toMatchObject({
      id: secretResponse.body.id,
      kind: "secret",
      proposedName: "XAI_API_KEY",
      viewerCanApprove: true,
    });

    const otherList = await request(createBoardApp(fixture))
      .get(`/api/companies/${fixture.companyId}/secret-proposals?status=pending&originIssueId=${otherIssue.id}`);
    expect(otherList.status).toBe(200);
    expect(otherList.body).toEqual([]);

    const badFilter = await request(createBoardApp(fixture))
      .get(`/api/companies/${fixture.companyId}/secret-proposals?originIssueId=not-a-uuid`);
    expect(badFilter.status).toBe(422);

    const overlongDescription = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "OVERLONG_SECRET",
        description: "x".repeat(2001),
        value: "secret-val",
        justification: "Testing metadata length limits",
      });
    expect(overlongDescription.status).toBe(422);
  });

  it("enforces secret-proposal authorization on interaction accept, reject, withdraw, skip, and issue cancellation", async () => {
    const fixture = await seedRun("SEC-AUTH");
    const otherAgentId = randomUUID();
    const otherRunId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: fixture.companyId,
      name: "Other Assignee",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId: fixture.companyId,
      agentId: otherAgentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: { issueId: fixture.issueId },
    });

    const createIssueInteractionApp = (actor: Express.Request["actor"]) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = actor;
        next();
      });
      app.use("/api", issueRoutes(db, {} as StorageService));
      app.use(errorHandler);
      return app;
    };

    const proposeSecret = async (name: string) => {
      const res = await request(createAgentApp(fixture))
        .post("/api/agents/me/secret-proposals")
        .send({
          kind: "secret",
          name,
          value: "top-secret-interaction-auth-value",
          justification: "Test route-level authorization on linked interaction",
        });
      expect(res.status).toBe(201);
      expect(res.body.interactionId).toBeTruthy();
      return res.body as { id: string; interactionId: string };
    };

    const nonAdminBoardActor: Express.Request["actor"] = {
      type: "board",
      userId: "non-admin-user",
      companyIds: [fixture.companyId],
      source: "session",
      memberships: [{ companyId: fixture.companyId, status: "active", membershipRole: "member" }],
    };
    const adminBoardActor: Express.Request["actor"] = {
      type: "board",
      userId: "admin-user",
      companyIds: [fixture.companyId],
      source: "local_implicit",
    };

    // Reassign issue to otherAgentId with active executionRunId/checkoutRunId so otherAgentId is the active assignee (but NOT the proposer)
    await db.update(issues)
      .set({ assigneeAgentId: otherAgentId, executionRunId: otherRunId, checkoutRunId: otherRunId })
      .where(eq(issues.id, fixture.issueId));

    const first = await proposeSecret("INTERACTION_AUTH_SECRET_1");
    const nonAdminApp = createIssueInteractionApp(nonAdminBoardActor);
    const adminApp = createIssueInteractionApp(adminBoardActor);

    // Non-admin board member must be denied on accept, reject, withdraw, and skip
    expect(
      (await request(nonAdminApp).post(`/api/issues/${fixture.issueId}/interactions/${first.interactionId}/accept`).send({})).status,
    ).toBe(403);
    expect(
      (await request(nonAdminApp).post(`/api/issues/${fixture.issueId}/interactions/${first.interactionId}/reject`).send({ reason: "no" })).status,
    ).toBe(403);
    expect(
      (await request(nonAdminApp).post(`/api/issues/${fixture.issueId}/interactions/${first.interactionId}/withdraw`).send({ reason: "no" })).status,
    ).toBe(403);
    expect(
      (await request(nonAdminApp).post(`/api/issues/${fixture.issueId}/interactions/${first.interactionId}/skip`).send({ reason: "no" })).status,
    ).toBe(403);

    // Non-proposer assignee agent must be denied on withdraw
    const nonProposerAgentApp = createIssueInteractionApp({
      type: "agent",
      agentId: otherAgentId,
      companyId: fixture.companyId,
      runId: otherRunId,
      source: "agent_jwt",
      keyScope: { kind: "standard" },
    });
    expect(
      (await request(nonProposerAgentApp).post(`/api/issues/${fixture.issueId}/interactions/${first.interactionId}/withdraw`).send({ reason: "steal" })).status,
    ).toBe(403);

    // Proposal and interaction must remain pending after all unauthorized attempts
    const [stillPending] = await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, first.id));
    expect(stillPending?.status).toBe("pending");
    const [stillPendingInteraction] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, first.interactionId));
    expect(stillPendingInteraction?.status).toBe("pending");

    // Admin can accept the secret-kind interaction
    const acceptRes = await request(adminApp)
      .post(`/api/issues/${fixture.issueId}/interactions/${first.interactionId}/accept`)
      .send({});
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe("accepted");
    const [approvedProposal] = await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, first.id));
    expect(approvedProposal?.status).toBe("approved");

    // Admin can reject a secret-kind interaction
    const second = await proposeSecret("INTERACTION_AUTH_SECRET_2");
    const rejectRes = await request(adminApp)
      .post(`/api/issues/${fixture.issueId}/interactions/${second.interactionId}/reject`)
      .send({ reason: "Not needed" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.status).toBe("rejected");
    const [rejectedProposal] = await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, second.id));
    expect(rejectedProposal?.status).toBe("rejected");

    // Admin can skip a secret-kind interaction
    const third = await proposeSecret("INTERACTION_AUTH_SECRET_3");
    const skipRes = await request(adminApp)
      .post(`/api/issues/${fixture.issueId}/interactions/${third.interactionId}/skip`)
      .send({ reason: "Skipped by admin" });
    expect(skipRes.status).toBe(200);
    expect(skipRes.body.status).toBe("cancelled");
    const [skippedProposal] = await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, third.id));
    expect(skippedProposal?.status).toBe("withdrawn");

    // Proposing agent can withdraw its own secret-kind interaction
    await db.update(issues)
      .set({ assigneeAgentId: fixture.agentId, executionRunId: fixture.heartbeatRunId, checkoutRunId: fixture.heartbeatRunId })
      .where(eq(issues.id, fixture.issueId));
    const fourth = await proposeSecret("INTERACTION_AUTH_SECRET_4");
    const proposerAgentApp = createIssueInteractionApp({
      type: "agent",
      agentId: fixture.agentId,
      companyId: fixture.companyId,
      runId: fixture.heartbeatRunId,
      source: "agent_jwt",
      keyScope: { kind: "standard" },
    });
    const withdrawRes = await request(proposerAgentApp)
      .post(`/api/issues/${fixture.issueId}/interactions/${fourth.interactionId}/withdraw`)
      .send({ reason: "Proposer withdrew" });
    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.body.status).toBe("cancelled");
    const [withdrawnProposal] = await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, fourth.id));
    expect(withdrawnProposal?.status).toBe("withdrawn");

    const pending = await proposeSecret("INTERACTION_AUTH_ON_CLOSE");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.companyId, fixture.companyId));
    await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(eq(issues.id, fixture.issueId));
    await request(adminApp).patch(`/api/issues/${fixture.issueId}`).send({ status: "cancelled" }).expect(200);
    const [proposal] = await db.select().from(companySecretProposals).where(eq(companySecretProposals.id, pending.id));
    const [interaction] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, pending.interactionId));
    expect(proposal).toMatchObject({ status: "expired", valueCiphertext: null });
    expect(interaction).toMatchObject({ status: "expired", resolvedByUserId: adminBoardActor.userId });
  });

  it("enforces secret-proposal authorization at the interaction service layer for userId-only callers on secret and binding proposals", async () => {
    const fixture = await seedRun("SVC-AUTH");
    const interactionSvc = issueThreadInteractionService(db);
    const nonAdminUserId = `non-admin-svc-${randomUUID()}`;
    const adminUserId = `admin-svc-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      {
        companyId: fixture.companyId,
        principalType: "user",
        principalId: nonAdminUserId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: fixture.companyId,
        principalType: "user",
        principalId: adminUserId,
        status: "active",
        membershipRole: "admin",
      },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: adminUserId,
      permissionKey: "agents:configure",
    });

    const issueRef = {
      id: fixture.issueId,
      companyId: fixture.companyId,
      projectId: null,
      goalId: null,
      status: "in_progress",
    };

    // 1. Secret-kind proposal: non-admin userId-only caller (e.g. plugin-host-services / attention close) is denied
    const secretPropRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "SERVICE_LAYER_SECRET_AUTH",
        value: "secret-val-123",
        justification: "Verify service-layer secret-proposal authorization",
      });
    expect(secretPropRes.status).toBe(201);
    const secretProp = secretPropRes.body as { id: string; interactionId: string };

    await expect(
      interactionSvc.acceptInteraction(issueRef, secretProp.interactionId, {}, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      interactionSvc.rejectInteraction(issueRef, secretProp.interactionId, { reason: "no" }, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      interactionSvc.withdrawInteraction(issueRef, secretProp.interactionId, { reason: "no" }, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      interactionSvc.skipInteraction(issueRef, secretProp.interactionId, { reason: "no" }, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });

    const [secretStillPending] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, secretProp.id));
    expect(secretStillPending?.status).toBe("pending");

    // Admin userId-only caller succeeds on reject
    const rejectedSecret = await interactionSvc.rejectInteraction(
      issueRef,
      secretProp.interactionId,
      { reason: "Admin rejected via service" },
      { userId: adminUserId },
    );
    expect(rejectedSecret.status).toBe("rejected");
    const [secretAfterAdminReject] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, secretProp.id));
    expect(secretAfterAdminReject?.status).toBe("rejected");

    // 2. Binding-kind proposal: non-admin member without agent_config:update grant is denied across all 4 methods
    const bindingParentRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "SERVICE_LAYER_BINDING_PARENT",
        value: "secret-val-456",
        justification: "Parent secret for binding authorization test",
      });
    expect(bindingParentRes.status).toBe(201);
    const bindingPropRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: bindingParentRes.body.id,
        configPath: "env.SERVICE_LAYER_BINDING_AUTH",
        justification: "Verify service-layer binding-proposal authorization",
      });
    expect(bindingPropRes.status).toBe(201);
    const bindingProp = bindingPropRes.body as { id: string; interactionId: string };

    await expect(
      interactionSvc.acceptInteraction(issueRef, bindingProp.interactionId, {}, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      interactionSvc.rejectInteraction(issueRef, bindingProp.interactionId, { reason: "no" }, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      interactionSvc.withdrawInteraction(issueRef, bindingProp.interactionId, { reason: "no" }, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      interactionSvc.skipInteraction(issueRef, bindingProp.interactionId, { reason: "no" }, { userId: nonAdminUserId }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin userId-only caller succeeds on withdraw
    const withdrawnBinding = await interactionSvc.withdrawInteraction(
      issueRef,
      bindingProp.interactionId,
      { reason: "Admin withdrew via service" },
      { userId: adminUserId },
    );
    expect(withdrawnBinding.status).toBe("cancelled");
    const [bindingAfterAdminWithdraw] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, bindingProp.id));
    expect(bindingAfterAdminWithdraw?.status).toBe("withdrawn");

    // 3. Terminal issue close/cancel and comment undo must not expire a pending
    // secret-kind proposal or cascade-reject dependent bindings for non-admin actors.
    const terminalSecretRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "TERMINAL_EXPIRE_AUTH_SECRET",
        value: "secret-val-789",
        justification: "Verify terminal/undo expiration requires secret admin",
      });
    expect(terminalSecretRes.status).toBe(201);
    const terminalSecret = terminalSecretRes.body as { id: string; interactionId: string };

    const dependentBindingRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId: terminalSecret.id,
        configPath: "env.TERMINAL_EXPIRE_AUTH_BINDING",
        justification: "Dependent binding must not cascade-reject on non-admin close/undo",
      });
    expect(dependentBindingRes.status).toBe(201);
    const dependentBinding = dependentBindingRes.body as { id: string; interactionId: string };

    const nonAdminClosed = await interactionSvc.expirePendingInteractionsForTerminalIssue(
      { id: fixture.issueId, companyId: fixture.companyId, status: "cancelled" },
      { userId: nonAdminUserId },
    );
    expect(nonAdminClosed).toEqual([]);

    const nonAdminUndone = await interactionSvc.expirePendingInteractionsForUndoneMessage(
      { id: fixture.issueId, companyId: fixture.companyId },
      [terminalSecret.interactionId, dependentBinding.interactionId],
      { userId: nonAdminUserId },
    );
    expect(nonAdminUndone).toEqual([]);

    const [secretStillPendingAfterNonAdmin] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, terminalSecret.id));
    const [bindingStillPendingAfterNonAdmin] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, dependentBinding.id));
    expect(secretStillPendingAfterNonAdmin?.status).toBe("pending");
    expect(bindingStillPendingAfterNonAdmin?.status).toBe("pending");

    // Admin actor closing/cancelling the issue expires the secret proposal and cascade-rejects its dependent binding.
    const adminClosed = await interactionSvc.expirePendingInteractionsForTerminalIssue(
      { id: fixture.issueId, companyId: fixture.companyId, status: "cancelled" },
      { userId: adminUserId },
    );
    expect(adminClosed.map((row) => row.id)).toContain(terminalSecret.interactionId);

    const [secretAfterAdminClose] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, terminalSecret.id));
    const [bindingAfterAdminClose] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, dependentBinding.id));
    expect(secretAfterAdminClose?.status).toBe("expired");
    expect(bindingAfterAdminClose?.status).toBe("rejected");
  });

  it("enforces self-only validation and derives default env var name on secret proposals", async () => {
    const fixture = await seedRun("SEC-SELF-VAL");
    const reportAgentId = randomUUID();
    await db.insert(agents).values({
      id: reportAgentId,
      companyId: fixture.companyId,
      name: "Downward Report",
      role: "engineer",
      reportsTo: fixture.agentId,
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });

    // Reject specifying another agent via targetAgentId (even a downward report)
    const otherTargetRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/vendor/api-token",
        value: "secret-other-target",
        justification: "Attempt to grant to another agent",
        grantSelfAccess: true,
        envVarName: "VENDOR_API_TOKEN",
        targetAgentId: reportAgentId,
      });
    expect(otherTargetRes.status).toBe(403);

    // Reject specifying multiple agents via targetAgentIds / agentIds / grantAgentIds
    for (const extraField of [
      { targetAgentIds: [fixture.agentId, reportAgentId] },
      { agentIds: [reportAgentId] },
      { grantAgentIds: [reportAgentId] },
    ]) {
      const multiTargetRes = await request(createAgentApp(fixture))
        .post("/api/agents/me/secret-proposals")
        .send({
          kind: "secret",
          name: "integrations/vendor/api-token",
          value: "secret-multi-target",
          justification: "Attempt to grant to multiple agents",
          grantSelfAccess: true,
          ...extraField,
        });
      expect(multiTargetRes.status).toBe(403);
    }

    // Reject invalid envVarName and conflicting grantSelfAccess: false
    const badEnvRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/vendor/api-token",
        value: "secret-bad-env",
        justification: "Bad env var name",
        envVarName: "123_INVALID",
      });
    expect(badEnvRes.status).toBe(422);

    const conflictFlagRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/vendor/api-token",
        value: "secret-conflict-flag",
        justification: "Conflicting flags",
        grantSelfAccess: false,
        envVarName: "VENDOR_API_TOKEN",
      });
    expect(conflictFlagRes.status).toBe(422);

    // Default env var name derivation from secret leaf name when grantSelfAccess: true
    const defaultEnvRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/vendor/api-token",
        value: "secret-default-env",
        justification: "Need default env var name",
        grantSelfAccess: true,
      });
    expect(defaultEnvRes.status).toBe(201);
    expect(defaultEnvRes.body.selfEnvVarName).toBe("API_TOKEN");

    // Explicit targetAgentId matching self is allowed
    const explicitSelfRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/vendor/custom-key",
        value: "secret-explicit-self",
        justification: "Need custom env var name",
        envVarName: "CUSTOM_VENDOR_KEY",
        targetAgentId: fixture.agentId,
      });
    expect(explicitSelfRes.status).toBe(201);
    expect(explicitSelfRes.body.selfEnvVarName).toBe("CUSTOM_VENDOR_KEY");
  });

  it("creates the secret and binds the proposing agent env var in one single approval", async () => {
    const fixture = await seedRun("SEC-SELF-EXEC");
    const createRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/xai/api-key",
        description: "xAI API key for research",
        value: "xai-live-secret-value-123",
        justification: "Needed to run Grok research queries",
        grantSelfAccess: true,
        envVarName: "XAI_API_KEY",
      });
    expect(createRes.status).toBe(201);
    const createdProposal = createRes.body as {
      id: string;
      interactionId: string;
      selfEnvVarName: string;
    };
    expect(createdProposal.selfEnvVarName).toBe("XAI_API_KEY");

    // Verify linked interaction payload surfaces selfEnvVarName and combined copy
    const [interaction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, createdProposal.interactionId));
    expect(interaction).toBeTruthy();
    const interactionPayload = interaction!.payload as unknown as Record<string, unknown>;
    expect(interactionPayload.acceptLabel).toBe("Approve & grant");
    expect((interactionPayload.secretProposal as Record<string, unknown>).selfEnvVarName).toBe("XAI_API_KEY");

    // Approve via the single proposal approve endpoint
    const approveRes = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${createdProposal.id}/approve`)
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe("approved");
    expect(approveRes.body.createdSecretId).toBeTruthy();
    expect(approveRes.body.appliedBindingConfigPath).toBe("env.XAI_API_KEY");
    expect(approveRes.body.selfEnvVarName).toBe("XAI_API_KEY");

    const createdSecretId = approveRes.body.createdSecretId as string;

    // Secret exists in company_secrets
    const [savedSecret] = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.id, createdSecretId));
    expect(savedSecret?.name).toBe("integrations/xai/api-key");

    // Proposing agent's adapterConfig.env.XAI_API_KEY is bound to the new secret
    const [updatedAgent] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.agentId));
    const adapterEnv = ((updatedAgent?.adapterConfig as Record<string, unknown>)?.env ?? {}) as Record<
      string,
      unknown
    >;
    expect(adapterEnv.XAI_API_KEY).toMatchObject({
      type: "secret_ref",
      secretId: createdSecretId,
      version: "latest",
    });

    // company_secret_bindings row is synced for the proposing agent
    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(
        and(
          eq(companySecretBindings.companyId, fixture.companyId),
          eq(companySecretBindings.targetType, "agent"),
          eq(companySecretBindings.targetId, fixture.agentId),
          eq(companySecretBindings.secretId, createdSecretId),
        ),
      );
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.configPath).toBe("env.XAI_API_KEY");

    // Ciphertext scrubbed & interaction marked executed
    const [dbProposal] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, createdProposal.id));
    expect(dbProposal?.valueCiphertext).toBeNull();
    expect(dbProposal?.appliedBindingConfigPath).toBe("env.XAI_API_KEY");

    const [updatedInteraction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, createdProposal.interactionId));
    expect(updatedInteraction?.status).toBe("accepted");
    expect(
      (updatedInteraction?.result as unknown as Record<string, Record<string, unknown>>)?.secretProposal?.status,
    ).toBe("executed");
  });

  it("rolls back secret creation when self-access env var conflicts with an existing binding", async () => {
    const fixture = await seedRun("SEC-SELF-CONFLICT");
    await db
      .update(agents)
      .set({
        adapterConfig: {
          env: {
            EXISTING_KEY: { type: "plain", value: "already-configured" },
          },
        },
      })
      .where(eq(agents.id, fixture.agentId));

    const createRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/conflict/existing-key",
        value: "new-secret-value-456",
        justification: "Try to overwrite existing env var",
        grantSelfAccess: true,
        envVarName: "EXISTING_KEY",
      });
    expect(createRes.status).toBe(201);
    const proposalId = createRes.body.id as string;

    const approveRes = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposalId}/approve`)
      .send({});
    expect(approveRes.status).toBe(409);

    // Neither the secret nor the proposal approval should have persisted
    const secretsAfter = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.companyId, fixture.companyId));
    expect(secretsAfter).toHaveLength(0);

    const [proposalAfter] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, proposalId));
    expect(proposalAfter?.status).toBe("pending");
  });

  it("requires direct approval before approving a dependent binding when the prerequisite secret requests self-access", async () => {
    const fixture = await seedRun("SEC-SELF-CASCADE");
    const reportAgentId = randomUUID();
    await db.insert(agents).values({
      id: reportAgentId,
      companyId: fixture.companyId,
      name: "Cascade Report",
      role: "engineer",
      reportsTo: fixture.agentId,
      adapterType: "codex_local",
      adapterConfig: {},
      permissions: {},
      status: "idle",
    });

    const secretRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/cascade/api-key",
        value: "cascade-secret-val-789",
        justification: "Need secret for self and report",
        grantSelfAccess: true,
        envVarName: "CASCADE_SELF_KEY",
      });
    expect(secretRes.status).toBe(201);
    const secretProposalId = secretRes.body.id as string;

    const bindingRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "binding",
        secretProposalId,
        targetAgentId: reportAgentId,
        configPath: "env.CASCADE_REPORT_KEY",
        justification: "Report also needs the secret",
      });
    expect(bindingRes.status).toBe(201);
    const bindingProposalId = bindingRes.body.id as string;

    // Cascade approval must refuse to silently grant undisclosed self-access
    const cascadeRes = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingProposalId}/approve`)
      .send({ cascade: true });
    expect(cascadeRes.status).toBe(409);
    expect(cascadeRes.body.error).toContain("self-access");

    const secretsAfterCascadeAttempt = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.companyId, fixture.companyId));
    expect(secretsAfterCascadeAttempt).toHaveLength(0);

    // Approving the prerequisite secret proposal directly grants self-access explicitly
    const directSecretApproveRes = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${secretProposalId}/approve`)
      .send({});
    expect(directSecretApproveRes.status).toBe(200);
    expect(directSecretApproveRes.body.appliedBindingConfigPath).toBe("env.CASCADE_SELF_KEY");

    // Now approving the dependent binding succeeds and binds the report
    const bindingApproveRes = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${bindingProposalId}/approve`)
      .send({});
    expect(bindingApproveRes.status).toBe(200);
    expect(bindingApproveRes.body.status).toBe("approved");

    const [approvedSecretProposal] = await db
      .select()
      .from(companySecretProposals)
      .where(eq(companySecretProposals.id, secretProposalId));
    expect(approvedSecretProposal?.status).toBe("approved");
    expect(approvedSecretProposal?.createdSecretId).toBeTruthy();
    expect(approvedSecretProposal?.appliedBindingConfigPath).toBe("env.CASCADE_SELF_KEY");

    const [proposerAfter] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.agentId));
    const proposerEnv = ((proposerAfter?.adapterConfig as Record<string, unknown>)?.env ?? {}) as Record<string, unknown>;
    expect(proposerEnv.CASCADE_SELF_KEY).toMatchObject({
      type: "secret_ref",
      secretId: approvedSecretProposal!.createdSecretId,
      version: "latest",
    });

    const [reportAfter] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, reportAgentId));
    const reportEnv = ((reportAfter?.adapterConfig as Record<string, unknown>)?.env ?? {}) as Record<string, unknown>;
    expect(reportEnv.CASCADE_REPORT_KEY).toMatchObject({
      type: "secret_ref",
      secretId: approvedSecretProposal!.createdSecretId,
      version: "latest",
    });
  });

  it("does not include a new config path in rejection comments for self-access secret proposals", async () => {
    const fixture = await seedRun("SEC-SELF-REJECT");
    const secretRes = await request(createAgentApp(fixture))
      .post("/api/agents/me/secret-proposals")
      .send({
        kind: "secret",
        name: "integrations/reject/api-key",
        value: "reject-secret-val-123",
        justification: "Need secret",
        grantSelfAccess: true,
        envVarName: "REJECTED_SELF_KEY",
      });
    expect(secretRes.status).toBe(201);
    const proposalId = secretRes.body.id as string;

    const rejectRes = await request(createBoardApp(fixture))
      .post(`/api/companies/${fixture.companyId}/secret-proposals/${proposalId}/reject`)
      .send({ reason: "Not needed" });
    expect(rejectRes.status).toBe(200);

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.issueId));
    const resolutionComment = comments.find((c) => c.body.includes("Secret proposal resolution"));
    expect(resolutionComment?.body).toContain("Status: **rejected**");
    expect(resolutionComment?.body).not.toContain("New config path");
    expect(resolutionComment?.body).not.toContain("REJECTED_SELF_KEY");
  });
});
