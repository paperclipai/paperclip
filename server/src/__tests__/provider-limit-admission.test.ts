import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRuntimeState, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { markAgentProviderLimitAccountChange, providerLimitAccountChangeState } from "../services/agent-provider-rate-limits.js";
import { createProviderLimitWait } from "../services/heartbeat/provider-limit-wait.js";
import { agentHasProviderLimitEvidence, agentProviderLimitCooldown } from "../services/native-runtime/native-startup-retry.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider limit admission tests: ${recoveryPostgresSupport.reason}`);

const HOST = { kind: "host" } as const;

const probeUsage = vi.fn();
const selectAi = vi.fn();
vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({ select: selectAi, probeUsage }),
}));

/** Admission after harness or account change: ignore stale evidence, probe quota once. */
describePostgres("provider limit admission", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("provider-limit-admission-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  beforeEach(() => {
    probeUsage.mockReset();
    selectAi.mockReset();
  });

  async function seedLimitedHostAgent() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Admission fixture", issuePrefix: `A${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Limited", adapterType: "codex_local", status: "idle", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Work", status: "todo", assigneeAgentId: agentId, issueNumber: 1 });
    const limitedAt = new Date(Date.now() - 20 * 60_000);
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "automation", triggerDetail: "system", status: "failed",
      startedAt: new Date(limitedAt.getTime() - 60_000), finishedAt: limitedAt,
      errorCode: "native_provider_usage_limit",
      resultJson: {
        retryNotBefore: resetAt.toISOString(),
        providerFailure: {
          schema: "paperclip.provider-failure.v1", provider: "openai", phase: "turn", category: "quota_exhausted",
          message: "Limit", retryability: "unknown", retryAt: resetAt.toISOString(),
        },
      },
    });
    return { companyId, agentId, issueId };
  }

  async function setEvidenceAfter(agentId: string, companyId: string, at: Date) {
    await db.insert(agentRuntimeState).values({
      agentId, companyId, adapterType: "codex_local", stateJson: providerLimitAccountChangeState(at),
    }).onConflictDoUpdate({
      target: agentRuntimeState.agentId,
      set: { stateJson: providerLimitAccountChangeState(at), updatedAt: at },
    });
  }

  it("ignores host limit evidence from before the harness cutoff", async () => {
    const { companyId, agentId } = await seedLimitedHostAgent();
    const cutoff = new Date(Date.now() - 5 * 60_000);
    await setEvidenceAfter(agentId, companyId, cutoff);
    const now = new Date();
    expect(await agentHasProviderLimitEvidence(db, { companyId, agentId, now, evidenceAfter: cutoff })).toBe(false);
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now, evidenceAfter: cutoff })).toBeNull();
  });

  it("still holds work on evidence recorded after the cutoff", async () => {
    const { companyId, agentId } = await seedLimitedHostAgent();
    const cutoff = new Date(Date.now() - 60 * 60_000);
    await setEvidenceAfter(agentId, companyId, cutoff);
    const now = new Date();
    expect(await agentHasProviderLimitEvidence(db, { companyId, agentId, now, evidenceAfter: cutoff })).toBe(true);
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now, evidenceAfter: cutoff })).not.toBeNull();
  });

  async function defer(f: { companyId: string; agentId: string; issueId: string }) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system",
      responsibleUserId: issue?.responsibleUserId ?? null,
      contextSnapshot: { issueId: f.issueId } }).returning();
    const deps = {
      setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: { ...run, status: "cancelled" } })),
      setWakeupStatus: vi.fn(async () => undefined),
      appendRunEvent: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
    };
    const deferred = await createProviderLimitWait(db, deps as never)
      .deferRunForProviderLimit(run, agent, { resumingAdmittedRun: false, conversation: false });
    return { deferred, deps };
  }

  it("lets host work run after a harness switch despite older failures", async () => {
    const f = await seedLimitedHostAgent();
    await setEvidenceAfter(f.agentId, f.companyId, new Date(Date.now() - 5 * 60_000));
    expect((await defer(f)).deferred).toBe(false);
    expect(probeUsage).not.toHaveBeenCalled();
  });

  it("holds once when a live quota probe reports a full window", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `user-${companyId}`;
    const connectionId = randomUUID(), grantId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Probe fixture", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Managed", adapterType: "codex_local", status: "idle",
      runtimeConfig: { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId, grantId } },
      adapterConfig: {},
    });
    await db.insert(issues).values({ id: issueId, companyId, title: "Probe", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    const cutoff = new Date();
    await setEvidenceAfter(agentId, companyId, cutoff);
    selectAi.mockResolvedValue({ connection: { id: connectionId }, grant: { id: grantId } });
    probeUsage.mockResolvedValue({
      status: "ok",
      limits: [{ id: "five_hour", label: "5-hour", scope: null, windowDurationSeconds: 14_400, resetsAt: "2026-11-05T18:00:00.000Z", usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null }],
      overage: null,
    });
    const { deferred } = await defer({ companyId, agentId, issueId });
    expect(deferred).toBe(true);
    expect(probeUsage).toHaveBeenCalledTimes(1);
    const row = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId)).then((rows) => rows[0]!);
    expect(row.stateJson.providerLimitAdmissionProbe).toMatchObject({
      limited: true, evidenceAfter: cutoff.toISOString(), grantId, quotaScope: null,
    });
  });

  it("reuses a saved hold until reset without probing again", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `user-${companyId}`;
    const connectionId = randomUUID(), grantId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hold reuse", issuePrefix: `H${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Managed", adapterType: "codex_local", status: "idle",
      runtimeConfig: { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId, grantId } },
      adapterConfig: {},
    });
    await db.insert(issues).values({ id: issueId, companyId, title: "Hold", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    const cutoff = new Date();
    await setEvidenceAfter(agentId, companyId, cutoff);
    selectAi.mockResolvedValue({ connection: { id: connectionId }, grant: { id: grantId } });
    probeUsage.mockResolvedValue({
      status: "ok",
      limits: [{ id: "five_hour", label: "5-hour", scope: null, windowDurationSeconds: 14_400, resetsAt: "2099-11-05T18:00:00.000Z", usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null }],
      overage: null,
    });
    expect((await defer({ companyId, agentId, issueId })).deferred).toBe(true);
    expect(probeUsage).toHaveBeenCalledTimes(1);
    probeUsage.mockClear();
    selectAi.mockClear();
    expect((await defer({ companyId, agentId, issueId })).deferred).toBe(true);
    expect(probeUsage).not.toHaveBeenCalled();
    expect(selectAi).not.toHaveBeenCalled();
  });

  it("probes again when responsible_user selects a different grant", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `user-${companyId}`;
    const grantA = randomUUID(), grantB = randomUUID(), connectionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Grant identity", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Personal", adapterType: "codex_local", status: "idle",
      runtimeConfig: { aiConnection: { mode: "responsible_user", provider: "openai", method: "subscription" } },
      adapterConfig: {},
    });
    await db.insert(issues).values({ id: issueId, companyId, title: "Grant", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    const cutoff = new Date();
    await setEvidenceAfter(agentId, companyId, cutoff);
    selectAi.mockResolvedValue({ connection: { id: connectionId }, grant: { id: grantA } });
    probeUsage.mockResolvedValue({ status: "unsupported", limits: [], overage: null });
    await defer({ companyId, agentId, issueId });
    expect(probeUsage).toHaveBeenCalledTimes(1);
    probeUsage.mockClear();
    selectAi.mockResolvedValue({ connection: { id: connectionId }, grant: { id: grantB } });
    await defer({ companyId, agentId, issueId });
    expect(probeUsage).toHaveBeenCalledTimes(1);
  });

  it("probes again after credential-epoch evidence advances", async () => {
    const f = await (async () => {
      const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `user-${companyId}`;
      await db.insert(companies).values({ id: companyId, name: "Epoch fixture", issuePrefix: `E${companyId.slice(0, 6)}` });
      await db.insert(agents).values({
        id: agentId, companyId, name: "Managed", adapterType: "codex_local", status: "idle",
        runtimeConfig: { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId: randomUUID(), grantId: randomUUID() } },
        adapterConfig: {},
      });
      await db.insert(issues).values({ id: issueId, companyId, title: "Epoch", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
      return { companyId, agentId, issueId };
    })();
    const firstCutoff = new Date(Date.now() - 10 * 60_000);
    await setEvidenceAfter(f.agentId, f.companyId, firstCutoff);
    selectAi.mockResolvedValue({ connection: { id: randomUUID() }, grant: { id: randomUUID() } });
    probeUsage.mockResolvedValue({ status: "unsupported", limits: [], overage: null });
    await defer(f);
    expect(probeUsage).toHaveBeenCalledTimes(1);

    probeUsage.mockClear();
    await markAgentProviderLimitAccountChange(db, { companyId: f.companyId, agentId: f.agentId }, new Date());
    expect((await defer(f)).deferred).toBe(false);
    expect(probeUsage).toHaveBeenCalledTimes(1);
  });

  it("starts after an unsupported probe and records the clear result", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `user-${companyId}`;
    await db.insert(companies).values({ id: companyId, name: "Probe free", issuePrefix: `F${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Managed", adapterType: "codex_local", status: "idle",
      runtimeConfig: { aiConnection: { mode: "shared", provider: "openai", method: "subscription", connectionId: randomUUID(), grantId: randomUUID() } },
      adapterConfig: {},
    });
    await db.insert(issues).values({ id: issueId, companyId, title: "Probe", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    const cutoff = new Date();
    await setEvidenceAfter(agentId, companyId, cutoff);
    selectAi.mockResolvedValue({ connection: { id: randomUUID() }, grant: { id: randomUUID() } });
    probeUsage.mockResolvedValue({ status: "unsupported", limits: [], overage: null });
    expect((await defer({ companyId, agentId, issueId })).deferred).toBe(false);
    const row = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId)).then((rows) => rows[0]!);
    expect(row.stateJson.providerLimitAdmissionProbe).toMatchObject({ limited: false });
  });
});