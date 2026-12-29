import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, dotAgentBindings, dotRunnerAssignments, dotRunnerOperations, heartbeatRuns,
  issues, museAgentBindings, museRunnerAssignments, museRunnerOperations, nativeRunFinalizations,
} from "@paperclipai/db";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { executionProjectionsForRuns } from "./execution-projection.js";

const support = await getEmbeddedPostgresTestSupport();
const now = new Date("2026-10-13T18:36:00Z");
(support.supported ? describe : describe.skip)("external provider acceptance projection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    // Always a disposable test database; never use an operator's DATABASE_URL.
    database = await startEmbeddedPostgresTestDatabase("external-provider-projection-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function fixture(provider: "muse" | "openai_dot" | "grok_bot", options: {
    companyId?: string; generation?: number; revoked?: boolean;
    claimed?: boolean; nativeAccepted?: boolean; assignmentCompanyId?: string; offeredAt?: Date; coordinator?: boolean;
  } = {}) {
    const companyId = options.companyId ?? randomUUID(), agentId = randomUUID();
    const issueId = randomUUID(), runId = randomUUID(), bindingId = randomUUID(), assignmentId = randomUUID();
    const normalizedSessionId = randomUUID();
    if (!options.companyId) await db.insert(companies).values({ id: companyId, name: "Projection test", issuePrefix: `W${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "External agent", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Assigned work", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", nativeSessionId: normalizedSessionId, driverKind: provider === "muse" ? "muse_external" : provider === "grok_bot" ? "grok_bot_mcp" : "openai_dot_mcp", startedAt: now });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    if (options.coordinator !== false) await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed",
      leaseExpiresAt: new Date(now.getTime() + 60_000), controllerGeneration: 1 });
    const binding = { id: bindingId, companyId, agentId, operatorId: "projection-operator", generation: 1,
      status: "ready" as const, revokedAt: options.revoked ? now : null };
    const assignment = { id: assignmentId, companyId: options.assignmentCompanyId ?? companyId, agentId, bindingId,
      bindingGeneration: options.generation ?? 1, runId, normalizedSessionId, turnId: randomUUID(),
      controllerGeneration: 1, catalogDigest: "projection-test", projection: {},
      createdAt: options.offeredAt ?? now,
      acceptBy: new Date(now.getTime() + 60_000), expiresAt: new Date(now.getTime() + 120_000) };
    if (provider === "muse") {
      await db.insert(museAgentBindings).values(binding);
      await db.insert(museRunnerAssignments).values({ ...assignment,
        offeredAt: options.offeredAt ?? now,
        status: options.claimed ? "claimed" : "offered", claimedAt: options.claimed ? now : null,
        nativeAcceptedAt: options.nativeAccepted ? now : null });
    } else {
      await db.insert(dotAgentBindings).values({ ...binding, providerKind: provider });
      await db.insert(dotRunnerAssignments).values({ ...assignment, status: "offered", acceptedAt: options.nativeAccepted ? now : null });
    }
    return { companyId, issueId, runId, assignmentId, project: () => executionProjectionsForRuns(db, companyId, [runId], now) };
  }

  it("batches Muse offered/claimed, Dot offered, and Grok Bot offered runs without calling them working", async () => {
    const offeredAt = new Date(now.getTime() + 15_000);
    const muse = await fixture("muse", { offeredAt });
    const claimed = await fixture("muse", { companyId: muse.companyId, claimed: true, offeredAt });
    const dot = await fixture("openai_dot", { companyId: muse.companyId, offeredAt });
    const grok = await fixture("grok_bot", { companyId: muse.companyId, offeredAt });
    // Reservation/claim is not the Runner's native acceptance receipt.
    for (const [table, assignmentId] of [[museRunnerOperations, claimed.assignmentId], [dotRunnerOperations, dot.assignmentId], [dotRunnerOperations, grok.assignmentId]] as const) {
      await db.insert(table).values({ companyId: muse.companyId, assignmentId, requestId: randomUUID(),
        digest: "reserved-accept", command: { action: "accept" }, status: "reserved" });
    }
    const freshDb = createDb(database.connectionString);
    const select = vi.spyOn(freshDb, "select");
    try {
      const projections = await executionProjectionsForRuns(freshDb, muse.companyId, [muse.runId, claimed.runId, dot.runId, grok.runId], offeredAt);
      expect(projections.get(muse.runId)).toMatchObject({ phase: "waiting_for_provider", label: "Waiting for Muse", lastConfirmedActivityAt: offeredAt.toISOString() });
      expect(projections.get(claimed.runId)).toMatchObject({ phase: "waiting_for_provider", label: "Waiting for Muse", lastConfirmedActivityAt: offeredAt.toISOString() });
      expect(projections.get(dot.runId)).toMatchObject({
        phase: "waiting_for_provider", label: "Waiting for Dot", canStop: true,
        lastConfirmedActivityAt: offeredAt.toISOString(),
      });
      expect(projections.get(grok.runId)).toMatchObject({
        phase: "waiting_for_provider", label: "Waiting for Grok Bot", canStop: true,
        lastConfirmedActivityAt: offeredAt.toISOString(),
      });
      // Runs, coordinators, recoveries, and one read per assignment journal.
      expect(select).toHaveBeenCalledTimes(5);
    } finally {
      select.mockRestore();
      await freshDb.$client.end({ timeout: 1 });
    }
  });

  it.each(["muse", "openai_dot", "grok_bot"] as const)("uses the %s native acceptance timestamp, then respects terminal status", async provider => {
    const f = await fixture(provider, { claimed: true });
    expect((await f.project()).get(f.runId)?.phase).toBe("waiting_for_provider");
    if (provider === "muse") await db.update(museRunnerAssignments).set({ nativeAcceptedAt: now }).where(eq(museRunnerAssignments.id, f.assignmentId));
    else await db.update(dotRunnerAssignments).set({ acceptedAt: now }).where(eq(dotRunnerAssignments.id, f.assignmentId));
    expect((await f.project()).get(f.runId)).toMatchObject({ phase: "working", label: "Working" });
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "native_provider_terminal_failed", finishedAt: now }).where(eq(heartbeatRuns.id, f.runId));
    expect((await f.project()).get(f.runId)).toMatchObject({ phase: "failed", label: "Failed" });
  });

  it.each(["offered", "accepted"] as const)("shows Reconnecting for a Grok %s assignment during a controller handoff", async status => {
    const f = await fixture("grok_bot");
    if (status === "accepted") await db.update(dotRunnerAssignments).set({ status, acceptedAt: now }).where(eq(dotRunnerAssignments.id, f.assignmentId));
    const recoveryState = "awaiting_runner_reattach";
    await db.update(nativeRunFinalizations).set({
      recoveryState, leaseExpiresAt: new Date(now.getTime() - 1),
      recoveryHistory: [{ disposition: "restart_suspended", at: now.toISOString() }],
    }).where(eq(nativeRunFinalizations.runId, f.runId));
    expect((await f.project()).get(f.runId)).toMatchObject({ phase: "reconnecting", label: "Reconnecting", canStop: true });

    await db.update(nativeRunFinalizations).set({
      recoveryState, controllerGeneration: 2, leaseExpiresAt: new Date(now.getTime() + 60_000),
      recoveryHistory: [{ disposition: "reattach_remote_runner", at: now.toISOString() }],
    }).where(eq(nativeRunFinalizations.runId, f.runId));
    expect((await f.project()).get(f.runId)).toMatchObject({ phase: "reconnecting", label: "Reconnecting", canStop: true });

    await db.update(dotRunnerAssignments).set({ controllerGeneration: 2 }).where(eq(dotRunnerAssignments.id, f.assignmentId));
    expect((await f.project()).get(f.runId)?.phase).toBe(status === "offered" ? "waiting_for_provider" : "working");
  });

  it.each(["revoked", "stopped", "expired", "different session", "malformed session", "lost task", "stale handoff", "no handoff", "Dot"] as const)(
    "does not claim that an accepted run is reconnecting with %s", async scenario => {
      const f = await fixture(scenario === "Dot" ? "openai_dot" : "grok_bot", { revoked: scenario === "revoked" });
      await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: now,
        ...(scenario === "expired" ? { expiresAt: new Date(now.getTime() - 1) } : {}),
        ...(scenario === "different session" ? { normalizedSessionId: randomUUID() } : {}),
        ...(scenario === "malformed session" ? { normalizedSessionId: "invalid-session-id" } : {}),
      }).where(eq(dotRunnerAssignments.id, f.assignmentId));
      if (scenario === "stopped") await db.update(heartbeatRuns).set({ nativePhase: "turn_stopped" }).where(eq(heartbeatRuns.id, f.runId));
      if (scenario === "lost task") await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
      await db.update(nativeRunFinalizations).set({
        controllerGeneration: 2, recoveryState: scenario === "no handoff" ? null : "awaiting_runner_reattach",
        recoveryHistory: [{ disposition: "reattach_remote_runner",
          at: scenario === "stale handoff" ? new Date(now.getTime() - 60 * 60_000).toISOString() : now.toISOString() }],
      }).where(eq(nativeRunFinalizations.runId, f.runId));
      expect((await f.project()).get(f.runId)).toMatchObject({ phase: "working", label: "Working" });
    },
  );

  it("does not treat an expired controller lease as confirmed provider waiting", async () => {
    const f = await fixture("muse");
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(now.getTime() - 1) }).where(eq(nativeRunFinalizations.runId, f.runId));
    expect((await f.project()).get(f.runId)).toMatchObject({ phase: "reconnecting", label: "Confirming execution" });
  });

  it("shows a Muse offer after turn start before the controller lease is observed", async () => {
    const offeredAt = new Date(now.getTime() - 15_000);
    const f = await fixture("muse", { offeredAt, coordinator: false });
    expect((await f.project()).get(f.runId)).toMatchObject({
      phase: "waiting_for_provider", label: "Waiting for Muse",
      nextAction: "Muse has not accepted this assignment yet.",
      lastConfirmedActivityAt: offeredAt.toISOString(),
    });
  });

  it("isolates company, requested run, binding generation and revocation", async () => {
    const own = await fixture("muse"), foreign = await fixture("muse");
    const stale = await fixture("muse", { companyId: own.companyId, generation: 2 });
    const revoked = await fixture("openai_dot", { companyId: own.companyId, revoked: true });
    const wrongCompany = await fixture("muse", { companyId: own.companyId, assignmentCompanyId: foreign.companyId });
    const omitted = await fixture("openai_dot", { companyId: own.companyId });
    const projections = await executionProjectionsForRuns(db, own.companyId,
      [own.runId, foreign.runId, stale.runId, revoked.runId, wrongCompany.runId], now);
    expect(projections.get(own.runId)?.phase).toBe("waiting_for_provider");
    expect(projections.has(foreign.runId)).toBe(false);
    expect(projections.has(omitted.runId)).toBe(false);
    for (const runId of [stale.runId, revoked.runId, wrongCompany.runId]) {
      expect(projections.get(runId)?.phase).toBe("working");
    }
  });
});
