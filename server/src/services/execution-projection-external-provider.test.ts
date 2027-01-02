import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, agentWakeupRequests, companies, companyMemberships, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, heartbeatRuns,
  authUsers, issues, issueRecoveryActions, mcpOauthClients, mcpOauthGrants, museAgentBindings, museRunnerAssignments, museRunnerOperations, nativeRunFinalizations,
} from "@paperclipai/db";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import { taskInterruptionPresentation } from "./task-interruption-presentation.js";
import { activityService } from "./activity.js";
import { meterDatabaseStatements } from "../__tests__/helpers/database-statement-meter.js";
import { instanceSettingsService } from "./instance-settings.js";
import { accessService } from "./access.js";
import { requestedRunCancellation } from "./run-cancellation.js";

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

  async function fixture(provider: "muse" | "openai_dot" | "grok_bot" | "claude_duet", options: {
    companyId?: string; generation?: number; revoked?: boolean;
    claimed?: boolean; nativeAccepted?: boolean; assignmentCompanyId?: string; offeredAt?: Date; coordinator?: boolean;
  } = {}) {
    const companyId = options.companyId ?? randomUUID(), agentId = randomUUID();
    const issueId = randomUUID(), runId = randomUUID(), bindingId = randomUUID(), assignmentId = randomUUID();
    const normalizedSessionId = randomUUID();
    if (!options.companyId) await db.insert(companies).values({ id: companyId, name: "Projection test", issuePrefix: `W${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "External agent", adapterType: "paperclip_runner",
      ...(provider === "claude_duet" ? { adapterConfig: { provider, externalBindingId: bindingId } } : {}) });
    await db.insert(issues).values({ id: issueId, companyId, title: "Assigned work", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", nativeSessionId: normalizedSessionId,
      driverKind: provider === "muse" ? "muse_external" : `${provider}_mcp`, startedAt: now });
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
    return { companyId, agentId, bindingId, issueId, runId, assignmentId, project: () => executionProjectionsForRuns(db, companyId, [runId], now) };
  }

  async function readyDuet(existingCompanyId?: string) {
    const offer = await fixture("claude_duet", { companyId: existingCompanyId });
    const { companyId, agentId, bindingId } = offer;
    const userId = randomUUID(), clientId = randomUUID(), grantId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: userId + "@example.test", createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", membershipRole: "owner", status: "active" });
    const permission = (allowed: boolean) => accessService(db).setPrincipalPermission(companyId, "user", userId, "agents:create", allowed, userId);
    await permission(true);
    await db.insert(mcpOauthClients).values({ id: clientId, name: "Test connector", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
    await db.insert(mcpOauthGrants).values({ id: grantId, clientId, userId, companyId, agentId,
      purpose: "agent", scopes: ["paperclip:agent", "offline_access"], resource: "https://example.test/mcp/runner" });
    await db.update(dotAgentBindings).set({ operatorId: userId, grantId, readyAt: now }).where(eq(dotAgentBindings.id, bindingId));
    return { ...offer, userId, permission };
  }

  it.each(["acceptBy", "expiresAt"] as const)("closes Duet pickup at %s despite a live controller lease", async deadline => {
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
    const { companyId, runId, assignmentId, permission } = await readyDuet();
    const cutoff = now.getTime() + 10_000;
    await db.update(dotRunnerAssignments).set({ [deadline]: new Date(cutoff) }).where(eq(dotRunnerAssignments.id, assignmentId));
    const projectAt = async (offset: number) =>
      (await executionProjectionsForRuns(db, companyId, [runId], new Date(cutoff + offset))).get(runId);
    expect(await projectAt(-1)).toMatchObject({
      phase: "waiting_for_provider", label: "Waiting for Claude Duet", manualPickup: "claude_duet", canStop: true,
      manualPickupExpiresAt: new Date(cutoff).toISOString(),
    });
    const expectExpired = async (offset: number) => {
      const projection = await projectAt(offset);
      expect.soft(projection).toMatchObject({
        phase: "waiting_for_provider", label: "Claude Duet offer expired", cause: "duet_offer_expired",
        canStop: true, recoveryOwner: null, nextAction: expect.stringContaining("Stop"),
      });
      expect.soft(projection?.manualPickup).toBeUndefined();
      expect.soft(projection?.manualPickupExpiresAt).toBeUndefined();
    };
    await expectExpired(0);
    await expectExpired(1);
    await permission(false);
    await expectExpired(1);
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(cutoff) }).where(eq(nativeRunFinalizations.runId, runId));
    expect(await projectAt(1)).toMatchObject({ phase: "reconnecting", label: "Confirming execution" });
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(cutoff + 2) }).where(eq(heartbeatRuns.id, runId));
    expect(await projectAt(2)).toMatchObject({ phase: "failed", label: "Cancelled", canStop: false });
  });

  it.each(["queued", "collected", "offered", "accepted", "fenced", "revoked", "preparing", "finishing", "queued revoked"] as const)(
    "hides %s Duet pickup after a recorded Stop before settlement", async state => {
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
    const offer = await readyDuet();
    const { companyId, agentId, assignmentId } = offer;
    const queued = state === "queued" || state === "collected" || state === "queued revoked";
    const runId = queued ? randomUUID() : offer.runId;
    if (queued) {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Waiting for Duet", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, status: "queued", contextSnapshot: { issueId } });
    } else if (state === "accepted" || state === "revoked" || state === "finishing") {
      await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: now }).where(eq(dotRunnerAssignments.id, assignmentId));
    } else if (state === "preparing") {
      await db.delete(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignmentId));
    }
    const read = async () => (await executionProjectionsForRuns(db, companyId, [runId], now)).get(runId);
    expect(await read()).toMatchObject(["accepted", "revoked", "preparing", "finishing"].includes(state) ? { phase: "working" } : { manualPickup: "claude_duet" });
    if (state === "collected") await db.insert(dotMailboxItems).values({
      bindingId: offer.bindingId, bindingGeneration: 1, companyId, kind: "pickup",
      sourceEventId: `duet-pickup:${runId}`, references: { runId },
    });
    if (state === "finishing") await db.update(heartbeatRuns).set({ executionControlDeadlineAt: new Date(now.getTime() + 10_000) })
      .where(eq(heartbeatRuns.id, runId));
    if (state === "revoked" || state === "queued revoked") await db.update(dotAgentBindings).set({ generation: 2, revokedAt: now, status: "revoked" })
      .where(eq(dotAgentBindings.id, offer.bindingId));
    if (state === "fenced" || state === "revoked") await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignmentId));
    const cancellation = requestedRunCancellation({ cancelledByUserId: offer.userId }, "Stop");
    await db.update(heartbeatRuns).set({ resultJson: { cancellation: { ...cancellation, recordedAt: now.toISOString() } } })
      .where(eq(heartbeatRuns.id, runId));
    const stopped = await read();
    expect(stopped?.manualPickup).toBeUndefined();
    expect(stopped?.manualPickupExpiresAt).toBeUndefined();
    expect(stopped).toMatchObject({ phase: "finishing", cause: "duet_stopping", label: "Stopping in Paperclip", canStop: false,
      nextAction: expect.stringContaining("Check Claude Duet") });
    if (queued && state !== "queued revoked") expect((await offer.project()).get(offer.runId)?.manualPickup).toBe("claude_duet");
  });

  it("keeps accepted Duet work running after its acceptance deadline", async () => {
    const { companyId, assignmentId, runId } = await readyDuet();
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: now, acceptBy: new Date(now.getTime() + 1_000) })
      .where(eq(dotRunnerAssignments.id, assignmentId));
    const projection = (await executionProjectionsForRuns(db, companyId, [runId], new Date(now.getTime() + 1_001))).get(runId);
    expect(projection).toMatchObject({ phase: "working", label: "Working", canStop: true });
    expect(projection?.manualPickup).toBeUndefined();
  });

  it("distinguishes a Duet offer and two uncollected runs after reload, including the busy agent's queue", async () => {
    const { agentId, companyId, bindingId, runId, issueId: offeredIssue, permission } = await readyDuet();
    const queue = [randomUUID(), randomUUID()];
    for (const [i, id] of queue.entries()) {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Waiting for Duet", assigneeAgentId: agentId, status: "in_progress" });
      await db.insert(heartbeatRuns).values({ id, companyId, agentId, issueId, status: "queued",
        contextSnapshot: { issueId }, createdAt: new Date(now.getTime() - 2000 + i) });
    }
    const project = () => executionProjectionsForRuns(db, companyId, [runId, ...queue], now);
    const expectUnavailable = async () => {
      const projected = await project();
      for (const id of [runId, ...queue]) {
        expect(projected.get(id)?.manualPickup).toBeUndefined();
        expect(projected.get(id)).toMatchObject({ phase: "recovery_needed", label: "Claude Duet connection unavailable",
          recoveryOwner: "board", nextAction: expect.stringContaining("reconnect") });
      }
    };
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: false });
    await expectUnavailable();
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
    await permission(false);
    await expectUnavailable();
    await permission(true);
    const first = await project();
    expect(first.get(runId)).toMatchObject({ phase: "waiting_for_provider", manualPickup: "claude_duet" });
    for (const [i, id] of queue.entries()) {
      expect(first.get(id)).toMatchObject({ phase: "queued", manualPickup: "claude_duet", cause: "agent_at_capacity",
        agentQueue: { position: i + 1, queuedCount: 2 }, nextAction: expect.stringContaining("ask Claude Duet") });
    }
    // A working connector does not imply access to every run in its mailbox.
    const other = randomUUID();
    await db.insert(authUsers).values({ id: other, name: "Other", email: other + "@example.test", createdAt: now, updatedAt: now });
    await db.update(heartbeatRuns).set({ responsibleUserId: other }).where(eq(heartbeatRuns.id, queue[0]!));
    await db.update(issues).set({ visibility: "private", privacyRootIssueId: offeredIssue,
      createdByUserId: other, responsibleUserId: other }).where(eq(issues.id, offeredIssue));
    const denied = await project();
    for (const id of [runId, queue[0]!]) {
      expect(denied.get(id)?.manualPickup).toBeUndefined();
      expect(denied.get(id)).toMatchObject({
        cause: "duet_task_access", recoveryOwner: "board", canStop: true,
        nextAction: expect.stringContaining("task access"),
      });
    }
    expect(denied.get(queue[1]!)?.manualPickup).toBe("claude_duet");
    await db.insert(companyMemberships).values({ companyId, principalId: other, principalType: "user", membershipRole: "member", status: "active" });
    await db.update(issues).set({ visibility: "open", privacyRootIssueId: null }).where(eq(issues.id, offeredIssue));
    await db.insert(dotMailboxItems).values({ bindingId, bindingGeneration: 1, companyId,
      kind: "pickup", sourceEventId: `duet-pickup:${queue[1]}`, references: { runId: queue[1] } });
    const updated = await project();
    expect(updated.get(runId)?.manualPickup).toBe("claude_duet");
    expect(updated.get(queue[0]!)?.manualPickup).toBe("claude_duet");
    expect(updated.get(queue[1]!)?.manualPickup).toBeUndefined();
  });

  it("batches Duet task access without sharing private tasks between operators", async () => {
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
    const a = await readyDuet();
    const b = await readyDuet(a.companyId);
    const { companyId } = a;
    const queued: string[] = [];
    const review = (scope: { rootIssueId: string } | { projectIds: string[] }) => ({
      trustPreset: "low_trust_review", authorizationPolicy: { trustPreset: "low_trust_review",
        trustBoundary: { mode: "low_trust_review", companyId, ...scope } },
    });
    for (const { agentId, runId, issueId: offeredId, userId } of [a, b]) {
      // Each offer is outside its review scope. Only its own authenticated
      // human assignment can authorize the exact running task.
      await db.update(heartbeatRuns).set({
        contextSnapshot: { issueId: offeredId, executionPolicy: review({ projectIds: [randomUUID()] }) },
      }).where(eq(heartbeatRuns.id, runId));
      await db.insert(agentWakeupRequests).values({ companyId, agentId, runId, status: "completed",
        requestedByActorType: "user", requestedByActorId: userId, source: "assignment", reason: "issue_assigned",
        payload: { issueId: offeredId, _paperclipWakeContext: { source: "issue.assignment" } } });
      const id = randomUUID(), issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Review this task", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id, companyId, agentId, issueId, status: "queued",
        contextSnapshot: { issueId, executionPolicy: review({ rootIssueId: issueId }) } });
      queued.push(id);
    }
    const reader = createDb(database.connectionString);
    const meter = meterDatabaseStatements(reader, database.connectionString);
    try {
      const both = [a.runId, b.runId, ...queued];
      const before = meter.read().statements;
      await executionProjectionsForRuns(reader, companyId, [a.runId, queued[0]!], now);
      const single = meter.read().statements - before;
      const visible = await executionProjectionsForRuns(reader, companyId, both, now);
      for (const id of both) expect(visible.get(id)?.manualPickup).toBe("claude_duet");
      expect(single).toBeGreaterThan(0);
      expect(meter.read().statements - before).toBe(2 * single);
      for (const { issueId } of [a, b]) {
        await db.update(issues).set({ visibility: "private", privacyRootIssueId: issueId,
          createdByUserId: b.userId, responsibleUserId: b.userId }).where(eq(issues.id, issueId));
      }
      const restricted = await executionProjectionsForRuns(reader, companyId, both, now);
      expect(restricted.get(a.runId)?.cause).toBe("duet_task_access");
      expect(restricted.get(a.runId)?.manualPickup).toBeUndefined();
      expect(restricted.get(b.runId)?.manualPickup).toBe("claude_duet");
      await db.update(dotRunnerAssignments).set({ acceptBy: now }).where(eq(dotRunnerAssignments.id, a.assignmentId));
      const beforeMixed = meter.read().statements;
      const mixed = await executionProjectionsForRuns(reader, companyId, both, now);
      expect(mixed.get(a.runId)?.cause).toBe("duet_offer_expired");
      expect(mixed.get(a.runId)?.manualPickup).toBeUndefined();
      expect(mixed.get(b.runId)?.manualPickup).toBe("claude_duet");
      expect(mixed.get(queued[0]!)?.manualPickup).toBe("claude_duet");
      expect(meter.read().statements - beforeMixed).toBeLessThanOrEqual(single);
      await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.runId, b.runId));
      const cancelled = await executionProjectionsForRuns(reader, companyId, both, now);
      expect(cancelled.get(b.runId)?.cause).toBe("duet_task_access");
      expect(cancelled.get(queued[1]!)?.manualPickup).toBe("claude_duet");
    } finally {
      meter.uninstall();
      await reader.$client.end({ timeout: 1 });
    }
  });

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
    // Count statements sent to Postgres, including cached prepared queries.
    const reader = createDb(database.connectionString);
    const meter = meterDatabaseStatements(reader, database.connectionString);
    try {
      const before = meter.read();
      const projections = await executionProjectionsForRuns(reader, muse.companyId, [muse.runId, claimed.runId, dot.runId, grok.runId], offeredAt);
      expect(projections.get(muse.runId)).toMatchObject({ phase: "waiting_for_provider", label: "Waiting for Muse", lastConfirmedActivityAt: offeredAt.toISOString() });
      expect(projections.get(claimed.runId)).toMatchObject({ phase: "waiting_for_provider", cause: "muse_claimed", lastConfirmedActivityAt: offeredAt.toISOString() });
      expect(projections.get(dot.runId)).toMatchObject({
        phase: "waiting_for_provider", label: "Waiting for Dot", canStop: true,
        lastConfirmedActivityAt: offeredAt.toISOString(),
      });
      expect(projections.get(grok.runId)).toMatchObject({
        phase: "waiting_for_provider", label: "Waiting for Grok Bot", canStop: true,
        lastConfirmedActivityAt: offeredAt.toISOString(),
      });
      // Runs, coordinators, recoveries, and one read per assignment journal.
      expect(meter.read().statements - before.statements).toBe(5);
    } finally {
      meter.uninstall();
      await reader.$client.end({ timeout: 1 });
    }
  });

  it("updates an offered Muse run when detector contact stops and returns without accepting it", async () => {
    const f = await fixture("muse");
    const contact = new Date(now.getTime() - 90_000);
    const persist = (receiverContactAt: Date) => db.update(museAgentBindings)
      .set({ receiverContactAt }).where(eq(museAgentBindings.id, f.bindingId));
    const read = async (at: Date) => (await executionProjectionsForRuns(db, f.companyId, [f.runId], at)).get(f.runId);
    await persist(contact);
    const waiting = { phase: "waiting_for_provider", label: "Waiting for Muse", cause: null,
      lastConfirmedActivityAt: now.toISOString(), canStop: true };
    expect(await read(now)).toMatchObject(waiting);
    const next = new Date(now.getTime() + 15_000);
    expect(await read(next)).toMatchObject({
      ...waiting, cause: "muse_receiver_wait", label: "Waiting for Muse to wake", museAsleep: true,
      nextAction: expect.stringContaining("probably asleep"),
    });
    await persist(next);
    expect(await read(new Date(next.getTime() + 15_000))).toMatchObject(waiting);
    const accepted = new Date(now.getTime() + 45_000);
    await db.update(museRunnerAssignments).set({ status: "accepted", claimedAt: accepted, nativeAcceptedAt: accepted })
      .where(eq(museRunnerAssignments.id, f.assignmentId));
    expect(await read(accepted)).toMatchObject({ phase: "working", cause: null });
  });

  it.each(["acceptBy", "expiresAt"] as const)("waits for Runner at the Muse %s deadline even if contact returns", async deadline => {
    const stale = await fixture("muse");
    const { companyId } = stale;
    const fresh = await fixture("muse", { companyId });
    const at = (ms: number) => new Date(now.getTime() + ms);
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: at(720_000) }).where(eq(nativeRunFinalizations.companyId, companyId));
    await db.update(museRunnerAssignments).set({
      acceptBy: at(deadline === "acceptBy" ? 600_000 : 700_000),
      expiresAt: at(deadline === "expiresAt" ? 600_000 : 700_000),
    }).where(eq(museRunnerAssignments.companyId, companyId));
    await db.update(museAgentBindings).set({ receiverContactAt: now }).where(eq(museAgentBindings.companyId, companyId));
    const waiting = { phase: "waiting_for_provider", canStop: true, lastConfirmedActivityAt: now.toISOString() };
    const open = { ...waiting, cause: null, label: "Waiting for Muse" };
    const asleep = { ...waiting, cause: "muse_receiver_wait", label: "Waiting for Muse to wake" };
    const closing = { ...waiting, cause: "muse_offer_expiring", label: "Waiting for Runner to confirm Muse offer expiry",
      nextAction: "Muse can no longer accept this offer. Wait for Runner to record the expiry or use Stop." };
    for (const ms of [341_000, 599_999, 600_000, 686_000]) {
      await db.update(museAgentBindings).set({ receiverContactAt: at(ms) }).where(eq(museAgentBindings.id, fresh.bindingId));
      const views = await executionProjectionsForRuns(db, companyId, [stale.runId, fresh.runId], at(ms));
      expect(views.get(stale.runId)).toMatchObject(ms < 600_000 ? asleep : closing);
      expect(views.get(fresh.runId)).toMatchObject(ms < 600_000 ? open : closing);
    }
    await db.update(museAgentBindings).set({ receiverContactAt: at(686_000) }).where(eq(museAgentBindings.id, stale.bindingId));
    expect((await executionProjectionsForRuns(db, companyId, [stale.runId], at(686_000))).get(stale.runId)).toMatchObject(closing);
  });

  it("keeps Muse review, claims, acceptance and recovery authoritative past the offer deadline", async () => {
    const held = await fixture("muse", { coordinator: false });
    const { companyId } = held;
    const claimed = await fixture("muse", { companyId, claimed: true });
    const accepted = await fixture("muse", { companyId, claimed: true, nativeAccepted: true });
    const recovering = await fixture("muse", { companyId });
    const offers = [held, claimed, accepted, recovering];
    const deadline = new Date(now.getTime() + 1_000);
    await db.update(museAgentBindings).set({ receiverContactAt: new Date(now.getTime() - 341_000) })
      .where(eq(museAgentBindings.companyId, companyId));
    await db.update(museRunnerAssignments).set({ acceptBy: deadline }).where(eq(museRunnerAssignments.companyId, companyId));
    await db.insert(museRunnerOperations).values([
      { companyId, assignmentId: held.assignmentId, requestId: randomUUID(), digest: "hold", command: { action: "offer.hold" }, status: "settled" },
      { companyId, assignmentId: claimed.assignmentId, requestId: randomUUID(), digest: "claim", command: { action: "accept" }, status: "reserved" },
    ]);
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: deadline }).where(eq(nativeRunFinalizations.runId, recovering.runId));
    const project = () => executionProjectionsForRuns(db, companyId, offers.map(f => f.runId), deadline);
    const views = await project();
    expect(views.get(held.runId)).toMatchObject({ cause: "muse_offer_held", canStop: true });
    expect(views.get(claimed.runId)).toMatchObject({ phase: "waiting_for_provider", cause: "muse_claimed", canStop: true });
    expect(views.get(accepted.runId)?.phase).toBe("working");
    expect(views.get(recovering.runId)?.phase).toBe("reconnecting");
    const cancellation = requestedRunCancellation({ cancelledByUserId: randomUUID() }, "Stop");
    await db.update(heartbeatRuns).set({ resultJson: { cancellation: { ...cancellation, recordedAt: deadline.toISOString() } } })
      .where(eq(heartbeatRuns.id, claimed.runId));
    expect((await project()).get(claimed.runId)).toMatchObject({ phase: "finishing", cause: "muse_stopping", canStop: false });
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: deadline }).where(eq(heartbeatRuns.id, held.runId));
    expect((await project()).get(held.runId)).toMatchObject({ label: "Cancelled", canStop: false });
  });

  it("batches direct Muse receiver waits only for exact queued agents and bindings", async () => {
    const companyId = randomUUID(), foreignCompanyId = randomUUID();
    await db.insert(companies).values([companyId, foreignCompanyId].map(id => ({
      id, name: "Muse wait projection", issuePrefix: `W${id.slice(0, 8)}`,
    })));
    const stale = randomUUID(), fresh = randomUUID(), router = randomUUID(), foreign = randomUUID(), expired = randomUUID();
    const staleContact = new Date(now.getTime() - 25 * 60_000);
    const queued = async (input: {
      companyId?: string; bindingId?: string; receiverContactAt?: Date; router?: boolean; expired?: boolean; resume?: boolean;
    } = {}) => {
      const tenant = input.companyId ?? companyId;
      const agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId: tenant, name: "Queued agent", adapterType: "paperclip_runner",
        adapterConfig: input.bindingId ? { provider: "muse", museBindingId: input.bindingId } : { provider: "grok_bot" },
        runtimeConfig: input.router ? { aiConnection: { mode: "router", connectionId: randomUUID() } } : {},
      });
      if (input.bindingId && input.receiverContactAt) await db.insert(museAgentBindings).values({
        id: input.bindingId, companyId: tenant, agentId, operatorId: "projection-operator", status: "ready",
        receiverContactAt: input.receiverContactAt, qualificationExpiresAt: input.expired ? staleContact : null,
      });
      await db.insert(issues).values({ id: issueId, companyId: tenant, title: "Queued task", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: tenant, agentId, issueId,
        status: "queued", contextSnapshot: { issueId }, startedAt: input.resume ? staleContact : null,
      });
      return runId;
    };
    const staleRun = await queued({ bindingId: stale, receiverContactAt: staleContact });
    const asleepRun = await queued({ bindingId: randomUUID(), receiverContactAt: new Date(now.getTime() - 120_000) });
    const freshRun = await queued({ bindingId: fresh, receiverContactAt: now });
    const routerRun = await queued({ bindingId: router, receiverContactAt: staleContact, router: true });
    const foreignRun = await queued({ companyId: foreignCompanyId, bindingId: foreign, receiverContactAt: staleContact });
    const wrongAgent = await queued({ bindingId: stale });
    const wrongCompany = await queued({ bindingId: foreign });
    const expiredRun = await queued({ bindingId: expired, receiverContactAt: staleContact, expired: true });
    const resumedRun = await queued({ bindingId: randomUUID(), receiverContactAt: staleContact, resume: true });
    const grokRun = await queued();
    const reader = createDb(database.connectionString);
    const meter = meterDatabaseStatements(reader, database.connectionString);
    const museReceiverReads = () => meter.stopLog().filter(({ sql }) => /\bfrom\s+"?muse_agent_bindings"?(?:\s|$)/i.test(sql));
    try {
      meter.startLog();
      await executionProjectionsForRuns(reader, companyId, [grokRun, routerRun, resumedRun], now);
      expect(museReceiverReads()).toHaveLength(0);

      meter.startLog();
      const unchanged = [freshRun, routerRun, wrongAgent, wrongCompany, expiredRun, resumedRun, grokRun];
      const projections = await executionProjectionsForRuns(reader, companyId, [staleRun, asleepRun, foreignRun, ...unchanged], now);
      expect(museReceiverReads()).toHaveLength(1);
      expect(projections.get(staleRun)).toMatchObject({
        phase: "queued", cause: "muse_receiver_wait", label: "No recent Muse detector check", canStop: true, museDetectorOverdue: true,
      });
      expect(projections.get(staleRun)).not.toHaveProperty("museAsleep");
      expect(projections.get(asleepRun)).toMatchObject({ phase: "queued", cause: "muse_receiver_wait",
        label: "Waiting for Muse to wake", canStop: true, museAsleep: true });
      expect(projections.get(asleepRun)).not.toHaveProperty("museDetectorOverdue");
      expect(projections.has(foreignRun)).toBe(false);
      for (const id of unchanged) expect(projections.get(id)).toMatchObject({ phase: "queued", cause: null, canStop: true });

      await db.update(heartbeatRuns).set({ errorCode: "test_existing_wait" }).where(eq(heartbeatRuns.id, staleRun));
      expect((await executionProjectionsForRuns(reader, companyId, [staleRun], now)).get(staleRun))
        .toMatchObject({ phase: "queued", cause: "test_existing_wait", canStop: true });

      const [waiting] = await db.update(heartbeatRuns).set({ errorCode: null }).where(eq(heartbeatRuns.id, staleRun))
        .returning({ agentId: heartbeatRuns.agentId });
      await db.insert(heartbeatRuns).values({ companyId, agentId: waiting.agentId, status: "running", startedAt: now });
      const projectBusy = async () => (await executionProjectionsForRuns(reader, companyId, [staleRun], now)).get(staleRun);
      const blocked = await projectBusy();
      expect(blocked).toMatchObject({ phase: "queued", cause: "muse_receiver_wait", canStop: true });
      expect(blocked?.agentQueue).toBeUndefined();
      expect(blocked?.nextAction).toContain("detector");

      await db.update(museAgentBindings).set({ receiverContactAt: now }).where(eq(museAgentBindings.id, stale));
      expect(await projectBusy()).toMatchObject({
        phase: "queued", cause: "agent_at_capacity", agentQueue: { runningCount: 1, position: 1 }, canStop: true,
      });
    } finally {
      meter.uninstall();
      await reader.$client.end({ timeout: 1 });
    }
  });

  it.each(["openai_dot", "grok_bot", "claude_duet", "muse"] as const)(
    "distinguishes an expired %s pickup from a timeout after acceptance",
    async provider => {
      const f = await fixture(provider);
      const originalFailureCode = provider === "muse" ? "muse_assignment_expired" : "dot_assignment_expired";
      await db.update(heartbeatRuns).set({ status: "failed", errorCode: "native_provider_terminal_failed",
        error: "private provider detail", finishedAt: now }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(nativeRunFinalizations).set({ phase: "terminal_failure",
        failureDetail: { originalFailureCode, message: "private provider detail" } })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      const failed = (await f.project()).get(f.runId);
      expect(failed).toMatchObject({ pickupExpiredFor: provider, canStop: false, permittedActions: ["inspect_run", "inspect_recovery"] });
      expect(failed?.manualPickup).toBeUndefined();
      expect(JSON.stringify(failed)).not.toContain("private provider detail");

      if (provider === "muse") await db.update(museRunnerAssignments).set({ nativeAcceptedAt: now })
        .where(eq(museRunnerAssignments.id, f.assignmentId));
      else await db.update(dotRunnerAssignments).set({ acceptedAt: now }).where(eq(dotRunnerAssignments.id, f.assignmentId));
      expect((await f.project()).get(f.runId)?.pickupExpiredFor).toBeUndefined();
    },
  );

  it.each(["openai_dot", "grok_bot", "claude_duet"] as const)("warns about ongoing %s work only after an accepted assignment expires", async provider => {
    const { runId, issueId, assignmentId } = await fixture(provider);
    const [issue] = await db.update(issues).set({ status: "blocked", executionRunId: null })
      .where(eq(issues.id, issueId)).returning();
    const finishedAt = new Date(Date.now() - 300_000);
    await db.update(heartbeatRuns).set({ issueId, status: "failed", finishedAt,
      errorCode: "native_provider_terminal_failed", error: "private provider detail" }).where(eq(heartbeatRuns.id, runId));
    const failureDetail = { originalFailureCode: "dot_assignment_expired", replacementDenied: "provider_effect_inventory_unavailable" };
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureCode: "native_provider_terminal_failed",
      failureDetail, updatedAt: finishedAt }).where(eq(nativeRunFinalizations.runId, runId));
    const read = () => taskInterruptionPresentation(db, issue!);
    await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignmentId));
    expect((await read())?.expiredAcceptedAssignment).toBeUndefined();
    const [assignment] = await db.update(dotRunnerAssignments).set({ acceptedAt: now })
      .where(eq(dotRunnerAssignments.id, assignmentId)).returning();
    const [receipt] = await db.insert(dotMailboxItems).values({ companyId: issue!.companyId, assignmentId,
      bindingId: assignment!.bindingId, bindingGeneration: assignment!.bindingGeneration, kind: "authority_revoked",
      sourceEventId: randomUUID(), references: { externalStopConfirmed: false } }).returning();
    const failed = await read();
    expect(failed).toMatchObject({ state: "failed", observedRunId: runId, canRetry: true, expiredAcceptedAssignment: provider });
    expect(JSON.stringify(failed)).not.toContain("private provider detail");
    await db.update(dotMailboxItems).set({ references: { externalStopConfirmed: true } }).where(eq(dotMailboxItems.id, receipt!.id));
    expect((await read())?.expiredAcceptedAssignment).toBeUndefined();
    await db.delete(dotMailboxItems).where(eq(dotMailboxItems.id, receipt!.id));
    expect((await read())?.expiredAcceptedAssignment).toBe(provider);
    await db.update(nativeRunFinalizations).set({ failureDetail: { ...failureDetail, successorRunId: randomUUID() } })
      .where(eq(nativeRunFinalizations.runId, runId));
    expect((await read())?.expiredAcceptedAssignment).toBeUndefined();
    await db.update(nativeRunFinalizations).set({ failureDetail }).where(eq(nativeRunFinalizations.runId, runId));
    await db.insert(dotRunnerAssignments).values({ ...assignment!, id: randomUUID(), turnId: randomUUID(), acceptedAt: null });
    expect((await read())?.expiredAcceptedAssignment).toBeUndefined();
  });

  it("keeps the pickup explanation after recovery stops, in recent and targeted chat history", async () => {
    const { runId, companyId, issueId, assignmentId } = await fixture("openai_dot");
    const cause = "provider_effect_inventory_unavailable";
    await db.update(heartbeatRuns).set({ issueId, status: "failed", finishedAt: now, errorCode: "native_provider_terminal_failed",
      error: "private provider detail" }).where(eq(heartbeatRuns.id, runId));
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureCode: "native_provider_terminal_failed",
      failureDetail: { originalFailureCode: "dot_assignment_expired", replacementDenied: cause } })
      .where(eq(nativeRunFinalizations.runId, runId));
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "execution_reconciliation",
      status: "resolved", cause, fingerprint: runId, evidence: { runId, automaticRecovery: true }, nextAction: "Inspect the run." });
    const service = activityService(db);
    for (const ids of [undefined, [runId]]) {
      const [row] = await service.runsForIssue(companyId, issueId, null, 10, ids, { skipLivenessBackfill: true });
      expect(row).toMatchObject({ runId, error: null, execution: { phase: "recovery_needed", label: "Stopped", cause,
        pickupExpiredFor: "openai_dot", permittedActions: ["inspect_run"] } });
      expect(JSON.stringify(row)).not.toContain("private provider detail");
    }
    const [offer] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignmentId));
    await db.insert(dotRunnerAssignments).values({ ...offer!, id: randomUUID(), turnId: randomUUID(), status: "fenced" });
    const [ambiguous] = await service.runsForIssue(companyId, issueId, null, 10, [runId], { skipLivenessBackfill: true });
    expect(ambiguous?.execution?.pickupExpiredFor).toBeUndefined();
  });

  it("requires a matching pickup in the same company and a terminal expiry", async () => {
    const other = await fixture("openai_dot");
    const foreign = await fixture("openai_dot", { companyId: other.companyId, assignmentCompanyId: (await fixture("openai_dot")).companyId });
    const failureDetail = { originalFailureCode: "dot_assignment_expired" };
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "native_provider_terminal_failed", finishedAt: now })
      .where(eq(heartbeatRuns.companyId, other.companyId));
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureDetail })
      .where(eq(nativeRunFinalizations.companyId, other.companyId));
    expect((await foreign.project()).get(foreign.runId)?.pickupExpiredFor).toBeUndefined();
    await db.update(nativeRunFinalizations).set({ phase: "retryable_failure" }).where(eq(nativeRunFinalizations.runId, other.runId));
    expect((await other.project()).get(other.runId)?.pickupExpiredFor).toBeUndefined();
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureDetail: { originalFailureCode: "muse_assignment_expired" } })
      .where(eq(nativeRunFinalizations.runId, other.runId));
    expect((await other.project()).get(other.runId)?.pickupExpiredFor).toBeUndefined();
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

  it.each([
    ["grok_bot", "offered"], ["grok_bot", "accepted"], ["openai_dot", "offered"], ["openai_dot", "accepted"],
    ["claude_duet", "offered"], ["claude_duet", "accepted"],
  ] as const)("shows Reconnecting for %s %s during a controller handoff", async (provider, status) => {
    if (provider === "claude_duet") await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
    const duet = provider === "claude_duet" ? await readyDuet() : null;
    const f = duet ?? await fixture(provider);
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
    const pending = (await f.project()).get(f.runId);
    expect(pending).toMatchObject({ phase: "reconnecting", label: "Reconnecting", canStop: true });
    expect(pending?.manualPickup).toBeUndefined();
    if (duet) {
      await duet.permission(false);
      expect((await f.project()).get(f.runId)?.cause).toBe("agent_setup_failed");
      await duet.permission(true);
      const other = randomUUID();
      await db.update(issues).set({ visibility: "private", privacyRootIssueId: f.issueId,
        createdByUserId: other, responsibleUserId: other }).where(eq(issues.id, f.issueId));
      expect((await f.project()).get(f.runId)?.cause).toBe("duet_task_access");
      await db.update(issues).set({ visibility: "open", privacyRootIssueId: null }).where(eq(issues.id, f.issueId));
      await db.update(heartbeatRuns).set({ resultJson: { cancellation: { reason: "Stop" } } }).where(eq(heartbeatRuns.id, f.runId));
      const stopped = (await f.project()).get(f.runId);
      expect(stopped?.manualPickup).toBeUndefined();
      expect(stopped?.phase).not.toBe("reconnecting");
      await db.update(heartbeatRuns).set({ resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
      const reassigned = (await f.project()).get(f.runId);
      expect(reassigned?.manualPickup).toBeUndefined();
      expect(reassigned?.phase).not.toBe("reconnecting");
      await db.update(issues).set({ executionRunId: f.runId }).where(eq(issues.id, f.issueId));
    }
    await db.update(dotRunnerAssignments).set({ controllerGeneration: 2 }).where(eq(dotRunnerAssignments.id, f.assignmentId));
    const resumed = (await f.project()).get(f.runId);
    expect(resumed?.phase).toBe(status === "offered" ? "waiting_for_provider" : "working");
    expect(resumed?.manualPickup).toBe(provider === "claude_duet" && status === "offered" ? "claude_duet" : undefined);
  });

  it.each(["revoked", "stopped", "expired", "different session", "malformed session", "lost task", "stale handoff", "no handoff",
    "Stop requested", "wrong provider", "old binding"] as const)(
    "does not claim that an accepted run is reconnecting with %s", async scenario => {
      const f = await fixture(["Stop requested", "wrong provider", "old binding"].includes(scenario) ? "openai_dot" : "grok_bot",
        { revoked: scenario === "revoked", generation: scenario === "old binding" ? 2 : 1 });
      await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: now,
        ...(scenario === "expired" ? { expiresAt: new Date(now.getTime() - 1) } : {}),
        ...(scenario === "different session" ? { normalizedSessionId: randomUUID() } : {}),
        ...(scenario === "malformed session" ? { normalizedSessionId: "invalid-session-id" } : {}),
      }).where(eq(dotRunnerAssignments.id, f.assignmentId));
      if (scenario === "stopped") await db.update(heartbeatRuns).set({ nativePhase: "turn_stopped" }).where(eq(heartbeatRuns.id, f.runId));
      if (scenario === "Stop requested") await db.update(heartbeatRuns).set({ resultJson: { operatorInterrupted: true } }).where(eq(heartbeatRuns.id, f.runId));
      if (scenario === "wrong provider") await db.update(heartbeatRuns).set({ driverKind: "grok_bot_mcp" }).where(eq(heartbeatRuns.id, f.runId));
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
