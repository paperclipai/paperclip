import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agentInstructionWorkingCopies, agents, agentWakeupRequests, companies, companySecretProposals,
  adapterAuthSessions, environments, environmentLeases,
  heartbeatRuns, issues, issueWatchdogs,
  routines, toolApplications, toolConnections,
} from "@paperclipai/db";
import { beginIdleTrackedWork } from "../services/task-admission.js";
import {
  createIdleSleepDurableWorkHarness,
  getIdleSleepPostgresSupport,
  none,
  now,
  present,
  unknown,
} from "./helpers/idle-sleep-safety-harness.js";

const support = await getIdleSleepPostgresSupport();
if (!support.supported) console.warn(`Skipping idle sleep Postgres tests: ${support.reason}`);
(support.supported ? describe : describe.skip)("idle sleep durable work: connections and leases", () => {
  const harness = createIdleSleepDurableWorkHarness("idle-sleep-safety-conn-");
  const { read, seed } = harness;

  it("keeps saved agent files awake until deferred cleanup completes", async () => {
    const { companyId, agentId, runId } = await seed();
    await harness.db.insert(agentInstructionWorkingCopies).values({
      runId, companyId, agentId, responsibleUserId: "test-user", entryFile: "AGENTS.md",
      baseHash: "test-hash", localRoot: "/tmp/idle-copy", executionRoot: "/tmp/idle-copy",
      location: "local", state: "saved", processStoppedAt: new Date(now),
      receipt: { schema: "paperclip.agent-files.v1", cleanupPending: true },
    });
    expect(await read()).toEqual(present);
    await harness.db.update(agentInstructionWorkingCopies).set({ receipt: { schema: "paperclip.agent-files.v1" } })
      .where(eq(agentInstructionWorkingCopies.runId, runId));
    expect(await read()).toEqual(none);
  });

  it("authorizes an empty database and completed history under a quiet owned hold", async () => {
    expect(await read()).toEqual(none);
    const { companyId } = await seed();
    await harness.db.insert(issues).values({ companyId, title: "Finished work", status: "done" });
    await harness.db.insert(routines).values({ companyId, title: "Paused schedule", status: "paused" });
    await harness.db.insert(environmentLeases).values({ companyId, status: "released" });
    expect(await read()).toEqual(none);
  });

  it("blocks a saved watchdog on a completed issue before its first review starts", async () => {
    const { companyId, agentId } = await seed();
    const [issue] = await harness.db.insert(issues).values({ companyId, title: "Finished work", status: "done" }).returning();
    expect(await read()).toEqual(none);
    const [watchdog] = await harness.db.insert(issueWatchdogs).values({
      companyId, issueId: issue!.id, watchdogAgentId: agentId, status: "active",
    }).returning();
    expect(watchdog!.watchdogIssueId).toBeNull();
    expect(watchdog!.lastTriggeredAt).toBeNull();
    expect(await read()).toEqual(present);
    await harness.db.update(issueWatchdogs).set({ status: "disabled" }).where(eq(issueWatchdogs.id, watchdog!.id));
    expect(await read()).toEqual(none);
  });

  it.each([
    ["queued run", { status: "queued" }],
    ["orphan running run", { status: "running" }],
    ["future retry", { scheduledRetryAt: new Date(now + 86_400_000) }],
    ["unsettled accounting", { costAccountingPending: true }],
  ] as const)("blocks %s even when process counters are zero", async (_name, change) => {
    const { runId } = await seed();
    await harness.db.update(heartbeatRuns).set(change).where(eq(heartbeatRuns.id, runId));
    expect(await read()).toEqual(present);
  });

  it("reports an enabled heartbeat timer and permits sleep after it is disabled", async () => {
    const { agentId } = await seed();
    await harness.db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: true, intervalSec: 86_400 } } }).where(eq(agents.id, agentId));
    expect(await read()).toEqual(present);
    await harness.db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: false, intervalSec: 86_400 } } }).where(eq(agents.id, agentId));
    expect(await read()).toEqual(none);
  });

  it("blocks a durable deferred wake", async () => {
    const { companyId, agentId } = await seed();
    await harness.db.insert(agentWakeupRequests).values({ companyId, agentId, source: "assignment", status: "deferred_issue_execution" });
    expect(await read()).toEqual(present);
  });

  it("allows consumed coalesced wakes only after their linked run finishes", async () => {
    const { companyId, agentId, runId } = await seed();
    await harness.db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    await harness.db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "assignment", status: "coalesced", runId, finishedAt: new Date(now),
    });
    expect(await read()).toEqual(present);
    await harness.db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(now) })
      .where(eq(heartbeatRuns.id, runId));
    expect(await read()).toEqual(none);
  });

  it.each(["unfinished", "missing_run", "wrong_company", "wrong_agent", "unfinished_run", "retry", "accounting"])(
    "keeps a coalesced wake awake with %s evidence", async kind => {
      const { companyId, agentId, runId } = await seed();
      await harness.db.update(heartbeatRuns).set({ finishedAt: new Date(now) }).where(eq(heartbeatRuns.id, runId));
      let linkedRunId = runId;
      if (kind === "missing_run") linkedRunId = randomUUID();
      if (kind === "wrong_company") {
        linkedRunId = (await seed()).runId;
        await harness.db.update(heartbeatRuns).set({ finishedAt: new Date(now) }).where(eq(heartbeatRuns.id, linkedRunId));
      }
      if (kind === "wrong_agent") {
        const otherAgentId = randomUUID();
        await harness.db.insert(agents).values({ id: otherAgentId, companyId, name: "Other agent", role: "engineer", status: "idle", adapterType: "process" });
        await harness.db.update(heartbeatRuns).set({ agentId: otherAgentId }).where(eq(heartbeatRuns.id, runId));
      }
      if (kind === "unfinished_run") await harness.db.update(heartbeatRuns).set({ finishedAt: null }).where(eq(heartbeatRuns.id, runId));
      if (kind === "retry") await harness.db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(now + 1000) }).where(eq(heartbeatRuns.id, runId));
      if (kind === "accounting") await harness.db.update(heartbeatRuns).set({ costAccountingPending: true }).where(eq(heartbeatRuns.id, runId));
      await harness.db.insert(agentWakeupRequests).values({
        companyId, agentId, source: "assignment", status: "coalesced", runId: linkedRunId,
        finishedAt: kind === "unfinished" ? null : new Date(now),
      });
      expect(await read()).toEqual(present);
    },
  );

  it("blocks an active routine without waiting for its next due time", async () => {
    const { companyId } = await seed();
    await harness.db.insert(routines).values({ companyId, title: "Tomorrow", status: "active" });
    expect(await read()).toEqual(present);
  });

  it("blocks a remote resource pending cleanup", async () => {
    const { companyId } = await seed();
    await harness.db.insert(environmentLeases).values({ companyId, status: "pending_cleanup" });
    expect(await read()).toEqual(present);
  });

  async function seedAiConnection() {
    const seeded = await seed();
    const [application] = await harness.db.insert(toolApplications).values({
      companyId: seeded.companyId, name: "AI fixture", type: "rest_api",
    }).returning();
    const [connection] = await harness.db.insert(toolConnections).values({
      companyId: seeded.companyId, applicationId: application!.id,
      name: "Saved AI login", uid: randomUUID(), connectionPurpose: "ai",
      transport: "runtime_auth", status: "active", enabled: true,
    }).returning();
    return { ...seeded, connection: connection! };
  }

  it("allows saved AI credentials while preserving their connection", async () => {
    const { connection } = await seedAiConnection();
    expect(await read()).toEqual(none);
    expect(await harness.db.select().from(toolConnections).where(eq(toolConnections.id, connection.id)))
      .toMatchObject([{ status: "active", enabled: true }]);
  });

  it.each(["draft", "active_login", "pending_run", "accepted_refresh"])(
    "keeps AI connections awake for %s work", async kind => {
      const { companyId, runId, connection } = await seedAiConnection();
      if (kind === "draft") await harness.db.update(toolConnections).set({ status: "draft" }).where(eq(toolConnections.id, connection.id));
      if (kind === "pending_run") await harness.db.update(heartbeatRuns).set({ status: "queued" }).where(eq(heartbeatRuns.id, runId));
      if (kind === "active_login") {
        const [environment] = await harness.db.insert(environments).values({ name: "Active AI login" }).returning();
        await harness.db.insert(adapterAuthSessions).values({
          companyId, environmentId: environment!.id, connectionId: connection.id,
          adapterType: "codex_local", startedByUserId: "fixture-user",
          publicSessionId: randomUUID(), status: "waiting_for_user",
        });
      }
      const finish = kind === "accepted_refresh" ? beginIdleTrackedWork() : undefined;
      try { expect(await read()).toEqual(kind === "accepted_refresh" ? unknown : present); }
      finally { finish?.(); }
    },
  );

  it("allows saved outbound MCP connections alongside inert AI credentials", async () => {
    const { companyId, connection } = await seedAiConnection();
    await harness.db.insert(toolConnections).values({
      companyId, applicationId: connection.applicationId, name: "Remote tools", uid: randomUUID(),
      connectionPurpose: "tool", transport: "mcp_remote", status: "active", enabled: true,
    });
    expect(await read()).toEqual(none);
  });

  async function seedFinishedFailedLease() {
    const seeded = await seed();
    await harness.db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(now) })
      .where(eq(heartbeatRuns.id, seeded.runId));
    const [environment] = await harness.db.insert(environments).values({ name: "Failed turn environment", driver: "sandbox" }).returning();
    const leaseId = randomUUID();
    const receipt = {
      schema: "paperclip.remote-termination.v1", companyId: seeded.companyId,
      runId: seeded.runId, leaseId, provider: "plugin:demo:sandbox",
      providerLeaseId: "fixture-resource", state: "destroyed", confirmedAt: new Date(now).toISOString(),
    };
    const [lease] = await harness.db.insert(environmentLeases).values({
      id: leaseId, companyId: seeded.companyId, environmentId: environment!.id,
      heartbeatRunId: seeded.runId, status: "failed", leasePolicy: "ephemeral",
      provider: receipt.provider, providerLeaseId: receipt.providerLeaseId,
      acquiredAt: new Date(now - 1000), releasedAt: new Date(now), cleanupStatus: "success",
      metadata: { remoteExecutionTermination: receipt },
    }).returning();
    return { ...seeded, environment: environment!, lease: lease!, receipt };
  }

  it.each(["destroyed", "stopped"])("allows failed lease history after exact provider %s proof", async state => {
    const { lease, receipt } = await seedFinishedFailedLease();
    await harness.db.update(environmentLeases).set({ metadata: { remoteExecutionTermination: { ...receipt, state } } })
      .where(eq(environmentLeases.id, lease.id));
    expect(await read()).toEqual(none);
    expect(await harness.db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id)))
      .toMatchObject([{ status: "failed", cleanupStatus: "success" }]);
  });

  it("permits consumed retry history only with exact failed-lease termination proof", async () => {
    const { lease, runId } = await seedFinishedFailedLease();
    await harness.db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(now - 1000) }).where(eq(heartbeatRuns.id, runId));
    expect(await read()).toEqual(none);
    await harness.db.update(environmentLeases).set({ metadata: {} }).where(eq(environmentLeases.id, lease.id));
    expect(await read()).toEqual(present);
  });

  it.each([
    "cleanup_failed", "cleanup_unknown", "unreleased", "retained_policy", "reusable_policy",
    "active", "pending_cleanup", "missing_receipt", "wrong_company", "wrong_run", "wrong_lease",
    "wrong_provider", "wrong_resource", "not_stopped", "missing_run", "unfinished_run",
    "retry", "accounting", "cleanup_in_flight", "pending_export", "pending_retain",
  ])("retains failed leases with %s evidence", async kind => {
    const { lease, receipt, runId } = await seedFinishedFailedLease();
    const change: Partial<typeof environmentLeases.$inferInsert> = {};
    if (kind === "cleanup_failed") change.cleanupStatus = "failed";
    if (kind === "cleanup_unknown") change.cleanupStatus = null;
    if (kind === "unreleased") change.releasedAt = null;
    if (kind === "retained_policy") change.leasePolicy = "retain_on_failure";
    if (kind === "reusable_policy") change.leasePolicy = "reuse_by_environment";
    if (kind === "active" || kind === "pending_cleanup") change.status = kind;
    if (kind === "missing_receipt") change.metadata = {};
    const fields: Record<string, string> = { wrong_company: "companyId", wrong_run: "runId", wrong_lease: "leaseId", wrong_provider: "provider", wrong_resource: "providerLeaseId", not_stopped: "state" };
    if (fields[kind]) change.metadata = { remoteExecutionTermination: { ...receipt, [fields[kind]]: "wrong" } };
    if (kind === "missing_run") change.heartbeatRunId = null;
    if (kind === "unfinished_run") await harness.db.update(heartbeatRuns).set({ finishedAt: null }).where(eq(heartbeatRuns.id, runId));
    if (kind === "retry") await harness.db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(now + 1000) }).where(eq(heartbeatRuns.id, runId));
    if (kind === "accounting") await harness.db.update(heartbeatRuns).set({ costAccountingPending: true }).where(eq(heartbeatRuns.id, runId));
    if (kind === "cleanup_in_flight") change.metadata = { remoteExecutionTermination: receipt, pendingCleanupInFlight: true };
    if (kind === "pending_export") change.metadata = { remoteExecutionTermination: receipt, nativeWorkspaceExportResume: {} };
    if (kind === "pending_retain") change.metadata = { remoteExecutionTermination: receipt, sandboxStopAndRetain: {} };
    if (Object.keys(change).length) await harness.db.update(environmentLeases).set(change).where(eq(environmentLeases.id, lease.id));
    expect(await read()).toEqual(present);
  });

  it("uses the same failed-lease cleanup proof for finished login history", async () => {
    const { companyId, environment, lease } = await seedFinishedFailedLease();
    await harness.db.insert(adapterAuthSessions).values({
      companyId, environmentId: environment.id, adapterType: "codex_local", startedByUserId: "fixture-user",
      publicSessionId: randomUUID(), providerLeaseId: lease.providerLeaseId,
      status: "authenticated", finishedAt: new Date(now),
    });
    expect(await read()).toEqual(none);
    await harness.db.update(environmentLeases).set({ metadata: {} }).where(eq(environmentLeases.id, lease.id));
    expect(await read()).toEqual(present);
  });

  it("reports a login sandbox awaiting cleanup", async () => {
    const { companyId } = await seed();
    const [environment] = await harness.db.insert(environments).values({ name: "Login fixture" }).returning();
    await harness.db.insert(adapterAuthSessions).values({
      companyId, environmentId: environment!.id, adapterType: "codex_local",
      startedByUserId: "fixture-user", publicSessionId: "fixture-session", status: "cleanup_pending",
    });
    expect(await read()).toEqual(present);
  });

  async function seedFinishedLogin() {
    const { companyId } = await seed();
    const [environment] = await harness.db.insert(environments).values({ name: "Finished login fixture" }).returning();
    const [lease] = await harness.db.insert(environmentLeases).values({
      companyId, environmentId: environment!.id, providerLeaseId: "fixture-login-resource",
      status: "released", cleanupStatus: "success", releasedAt: new Date(now),
    }).returning();
    const [session] = await harness.db.insert(adapterAuthSessions).values({
      companyId, environmentId: environment!.id, adapterType: "codex_local",
      startedByUserId: "fixture-user", publicSessionId: "finished-fixture-session",
      status: "authenticated", finishedAt: new Date(now), providerLeaseId: lease!.providerLeaseId,
    }).returning();
    return { companyId, environment: environment!, lease: lease!, session: session! };
  }

  it.each(["authenticated", "completed", "failed", "timed_out", "cancelled"] as const)(
    "permits finished %s login history after confirmed provider cleanup", async status => {
      const { session } = await seedFinishedLogin();
      await harness.db.update(adapterAuthSessions).set({ status }).where(eq(adapterAuthSessions.id, session.id));
      expect(await read()).toEqual(none);
    },
  );

  it.each(["canonical", "uppercase"])("accepts a %s cleanup reference to the internal lease id", async format => {
    const { session, lease } = await seedFinishedLogin();
    await harness.db.update(adapterAuthSessions).set({ providerLeaseId: format === "uppercase" ? lease.id.toUpperCase() : lease.id })
      .where(eq(adapterAuthSessions.id, session.id));
    expect(await read()).toEqual(none);
  });

  it.each(["fixture-provider-id", "00000000-0000-0000-0000-00000000000z", randomUUID()])(
    "accepts cleaned external provider reference %s without an unsafe UUID cast", async providerLeaseId => {
      const { session, lease } = await seedFinishedLogin();
      await harness.db.update(environmentLeases).set({ providerLeaseId }).where(eq(environmentLeases.id, lease.id));
      await harness.db.update(adapterAuthSessions).set({ providerLeaseId }).where(eq(adapterAuthSessions.id, session.id));
      expect(await read()).toEqual(none);
    },
  );

  it("keeps a UUID-shaped external reference awake when an internal lease conflicts", async () => {
    const { companyId, environment, session, lease } = await seedFinishedLogin();
    const conflictingId = randomUUID();
    await harness.db.update(environmentLeases).set({ providerLeaseId: conflictingId }).where(eq(environmentLeases.id, lease.id));
    await harness.db.update(adapterAuthSessions).set({ providerLeaseId: conflictingId }).where(eq(adapterAuthSessions.id, session.id));
    await harness.db.insert(environmentLeases).values({
      id: conflictingId, companyId, environmentId: environment.id,
      status: "released", cleanupStatus: "failed", releasedAt: new Date(now),
    });
    expect(await read()).toEqual(present);
    await harness.db.update(environmentLeases).set({ cleanupStatus: "success" }).where(eq(environmentLeases.id, conflictingId));
    expect(await read()).toEqual(none);
  });

  it("permits terminal login history without a provider resource", async () => {
    const { session } = await seedFinishedLogin();
    await harness.db.update(adapterAuthSessions).set({ providerLeaseId: null }).where(eq(adapterAuthSessions.id, session.id));
    expect(await read()).toEqual(none);
  });

  it.each(["cleanup_pending", "starting", "promoting", "awaiting_code", "submitting", "stored"] as const)(
    "retains %s login work even with an old successful cleanup receipt", async status => {
      const { session } = await seedFinishedLogin();
      await harness.db.update(adapterAuthSessions).set({ status }).where(eq(adapterAuthSessions.id, session.id));
      expect(await read()).toEqual(present);
    },
  );

  it.each(["unfinished", "promotion_claim", "missing_lease", "wrong_company", "wrong_environment", "cleanup_failed", "cleanup_unknown", "unreleased", "conflicting_lease"])(
    "retains terminal login history with %s cleanup evidence", async kind => {
      const { companyId, session, lease, environment } = await seedFinishedLogin();
      if (kind === "unfinished") await harness.db.update(adapterAuthSessions).set({ finishedAt: null }).where(eq(adapterAuthSessions.id, session.id));
      if (kind === "promotion_claim") await harness.db.update(adapterAuthSessions).set({ promotionExpiresAt: new Date(now + 1000) }).where(eq(adapterAuthSessions.id, session.id));
      if (kind === "missing_lease") await harness.db.delete(environmentLeases).where(eq(environmentLeases.id, lease.id));
      if (kind === "wrong_company") await harness.db.update(environmentLeases).set({ companyId: (await seed()).companyId }).where(eq(environmentLeases.id, lease.id));
      if (kind === "wrong_environment") {
        const [other] = await harness.db.insert(environments).values({ name: "Other environment", driver: "sandbox" }).returning();
        await harness.db.update(environmentLeases).set({ environmentId: other!.id }).where(eq(environmentLeases.id, lease.id));
      }
      if (kind === "cleanup_failed") await harness.db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.id, lease.id));
      if (kind === "cleanup_unknown") await harness.db.update(environmentLeases).set({ cleanupStatus: null }).where(eq(environmentLeases.id, lease.id));
      if (kind === "unreleased") await harness.db.update(environmentLeases).set({ releasedAt: null }).where(eq(environmentLeases.id, lease.id));
      if (kind === "conflicting_lease") await harness.db.insert(environmentLeases).values({
        companyId, environmentId: environment.id, providerLeaseId: lease.providerLeaseId,
        status: "released", cleanupStatus: "failed", releasedAt: new Date(now),
      });
      expect(await read()).toEqual(present);
    },
  );

  it("reports a pending secret proposal with future expiry", async () => {
    const { companyId, agentId, runId } = await seed();
    await harness.db.insert(companySecretProposals).values({
      companyId, kind: "secret", proposedName: "Fixture", proposedKey: "FIXTURE",
      justification: "Test pending proposal", proposedByAgentId: agentId, originRunId: runId,
      expiresAt: new Date(now + 86_400_000),
    });
    expect(await read()).toEqual(present);
  });

});
