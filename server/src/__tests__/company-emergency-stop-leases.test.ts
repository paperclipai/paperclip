import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  emergencyResumeCompany,
  emergencyStopCompany,
  getCompanyStopStatus,
} from "../services/company-emergency-stop.js";
import {
  ENVIRONMENT_CLEANUP_RETRY_MS,
  nextEnvironmentCleanupAt,
} from "../services/environment-cleanup-state.js";
import { environmentService } from "../services/environments.js";
import { heartbeatService, type HeartbeatEnvironmentRuntime } from "../services/heartbeat.js";
import {
  hasRemoteTerminationReceipt,
  remoteTerminationReceipt,
} from "../services/remote-execution-termination.js";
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

describeEmbeddedPostgres("company emergency stop lease settlement and cleanup scheduling", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-emergency-stop-leases-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(environmentLeases);
    await db.delete(environments);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedActiveRemoteRun(provider = "ssh", providerLeaseId = "ssh://dev@dev.example:22/home/dev/work") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    const runId = randomUUID();
    const leaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Emergency Stop Lease Co",
      issuePrefix: `E${companyId.slice(0, 7).toUpperCase()}`,
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Remote Worker",
      role: "engineer",
      adapterType: "claude_local",
      status: "running",
      lifecycleState: "ready",
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Remote Host ${environmentId}`,
      driver: provider === "ssh" ? "ssh" : "sandbox",
      status: "active",
      config: provider === "ssh"
        ? { host: "dev.example", port: 22, username: "dev", remoteWorkspacePath: "/home/dev/work" }
        : { provider },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      startedAt: new Date(),
    });
    const [lease] = await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      environmentId,
      heartbeatRunId: runId,
      status: "active",
      leasePolicy: "ephemeral",
      provider,
      providerLeaseId,
    }).returning();

    return { companyId, agentId, environmentId, runId, leaseId, lease: lease! };
  }

  async function readLease(leaseId: string) {
    const [row] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    return row!;
  }

  it("preserves a bound termination receipt when cancelRun settles the lease during Emergency STOP", async () => {
    const seeded = await seedActiveRemoteRun();

    const status = await emergencyStopCompany(
      db,
      seeded.companyId,
      {
        reason: "Operator stop",
        actor: { actorType: "user", actorId: "owner-1" },
      },
      {
        cancelRun: async (runId, reason) => {
          await db
            .update(heartbeatRuns)
            .set({
              status: "cancelled",
              error: reason ?? "Cancelled",
              errorCode: "company_emergency_stop",
              finishedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(heartbeatRuns.id, runId));
          const receipt = remoteTerminationReceipt(seeded.lease, {
            providerLeaseId: seeded.lease.providerLeaseId,
            state: "stopped",
          });
          await environmentService(db).releaseLease(seeded.leaseId, "released", {
            cleanupStatus: "success",
            remoteExecutionTermination: receipt,
          });
        },
      },
    );

    const saved = await readLease(seeded.leaseId);
    expect(saved.status).toBe("released");
    expect(saved.cleanupStatus).toBe("success");
    expect(hasRemoteTerminationReceipt(saved)).toBe(true);
    expect(status.unconfirmedLeaseCount).toBe(0);
    expect(status.liveProviderSandboxes).toBe(0);
    expect(status.terminationReceipts).toBe(1);
    expect(status.verifiedStopped).toBe(true);
  });

  it("refuses to move an already-released lease back into pending_cleanup when expectedStatuses is active or retained", async () => {
    const seeded = await seedActiveRemoteRun();
    const receipt = remoteTerminationReceipt(seeded.lease, {
      providerLeaseId: seeded.lease.providerLeaseId,
      state: "stopped",
    });
    await environmentService(db).releaseLease(seeded.leaseId, "released", {
      cleanupStatus: "success",
      remoteExecutionTermination: receipt,
    });

    const overwritten = await environmentService(db).releaseLease(seeded.leaseId, "pending_cleanup", {
      expectedStatuses: ["active", "retained"],
      failureReason: "company_emergency_stop",
      cleanupStatus: "pending",
    });
    expect(overwritten).toBeNull();

    const saved = await readLease(seeded.leaseId);
    expect(saved.status).toBe("released");
    expect(saved.cleanupStatus).toBe("success");
    expect(hasRemoteTerminationReceipt(saved)).toBe(true);
  });

  it("runs the first pending_cleanup teardown attempt immediately after Emergency STOP and applies backoff only after a failure", async () => {
    const first = await seedActiveRemoteRun("ssh", "ssh://dev@dev.example:22/home/dev/first");

    const initialStatus = await emergencyStopCompany(db, first.companyId, {
      reason: "Immediate sweep check",
      actor: { actorType: "user", actorId: "owner-1" },
    });
    expect(initialStatus.verifiedStopped).toBe(false);
    expect(initialStatus.unconfirmedLeaseCount).toBe(1);
    expect((await readLease(first.leaseId)).status).toBe("pending_cleanup");

    const dueNow = await nextEnvironmentCleanupAt(db, ENVIRONMENT_CLEANUP_RETRY_MS);
    expect(dueNow).not.toBeNull();
    expect(dueNow!).toBeLessThanOrEqual(Date.now());

    const teardown = vi.fn(async ({ lease }: { lease: { providerLeaseId: string | null } }) => ({
      providerLeaseId: lease.providerLeaseId,
      state: "stopped",
    }));
    const heartbeat = heartbeatService(db, {
      environmentRuntime: { retryPendingSandboxTeardown: teardown } as unknown as HeartbeatEnvironmentRuntime,
    });

    const swept = await heartbeat.sweepPendingCleanupLeases({ backoffMs: ENVIRONMENT_CLEANUP_RETRY_MS });
    expect(swept.destroyed).toBe(1);
    expect(teardown).toHaveBeenCalledOnce();

    const settled = await readLease(first.leaseId);
    expect(settled.status).toBe("expired");
    expect(settled.cleanupStatus).toBe("success");
    expect(hasRemoteTerminationReceipt(settled)).toBe(true);

    const finalStatus = await getCompanyStopStatus(db, first.companyId);
    expect(finalStatus.unconfirmedLeaseCount).toBe(0);
    expect(finalStatus.liveProviderSandboxes).toBe(0);
    expect(finalStatus.terminationReceipts).toBe(1);
    expect(finalStatus.verifiedStopped).toBe(true);

    const second = await seedActiveRemoteRun("ssh", "ssh://dev@dev.example:22/home/dev/second");
    await emergencyStopCompany(db, second.companyId, {
      reason: "Backoff check",
      actor: { actorType: "user", actorId: "owner-1" },
    });

    const failingTeardown = vi.fn(async () => {
      throw new Error("SSH host unreachable");
    });
    const failingHeartbeat = heartbeatService(db, {
      environmentRuntime: { retryPendingSandboxTeardown: failingTeardown } as unknown as HeartbeatEnvironmentRuntime,
    });

    await failingHeartbeat.sweepPendingCleanupLeases({ backoffMs: ENVIRONMENT_CLEANUP_RETRY_MS });
    expect(failingTeardown).toHaveBeenCalledOnce();

    const nextDue = await nextEnvironmentCleanupAt(db, ENVIRONMENT_CLEANUP_RETRY_MS);
    expect(nextDue).not.toBeNull();
    expect(nextDue!).toBeGreaterThan(Date.now() + ENVIRONMENT_CLEANUP_RETRY_MS - 30_000);

    await failingHeartbeat.sweepPendingCleanupLeases({ backoffMs: ENVIRONMENT_CLEANUP_RETRY_MS });
    expect(failingTeardown).toHaveBeenCalledOnce();
  });

  it("does not release a new lease created after Emergency Resume while an earlier stop cancelRun is still finishing", async () => {
    const seeded = await seedActiveRemoteRun("ssh", "ssh://dev@dev.example:22/home/dev/before-resume");
    const resumedRunId = randomUUID();
    const resumedLeaseId = randomUUID();

    await emergencyStopCompany(
      db,
      seeded.companyId,
      {
        reason: "Stop before concurrent resume",
        actor: { actorType: "user", actorId: "owner-1" },
      },
      {
        cancelRun: async (runId, reason) => {
          await db
            .update(heartbeatRuns)
            .set({
              status: "cancelled",
              error: reason ?? "Cancelled",
              errorCode: "company_emergency_stop",
              finishedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(heartbeatRuns.id, runId));
          const receipt = remoteTerminationReceipt(seeded.lease, {
            providerLeaseId: seeded.lease.providerLeaseId,
            state: "stopped",
          });
          await environmentService(db).releaseLease(seeded.leaseId, "released", {
            cleanupStatus: "success",
            remoteExecutionTermination: receipt,
          });
          await emergencyResumeCompany(db, seeded.companyId, {
            reason: "Concurrent operator resume",
            actor: { actorType: "user", actorId: "owner-2" },
          });
          await db.insert(heartbeatRuns).values({
            id: resumedRunId,
            companyId: seeded.companyId,
            agentId: seeded.agentId,
            status: "running",
            invocationSource: "on_demand",
            startedAt: new Date(),
          });
          await db.insert(environmentLeases).values({
            id: resumedLeaseId,
            companyId: seeded.companyId,
            environmentId: seeded.environmentId,
            heartbeatRunId: resumedRunId,
            status: "active",
            leasePolicy: "ephemeral",
            provider: "ssh",
            providerLeaseId: "ssh://dev@dev.example:22/home/dev/after-resume",
          });
        },
      },
    );

    const originalLease = await readLease(seeded.leaseId);
    expect(originalLease.status).toBe("released");
    expect(hasRemoteTerminationReceipt(originalLease)).toBe(true);

    const postResumeLease = await readLease(resumedLeaseId);
    expect(postResumeLease.status).toBe("active");
    expect(postResumeLease.cleanupStatus).toBeNull();
  });
});
