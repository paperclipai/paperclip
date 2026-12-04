import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentRuntimeState, agents, companies, companySecrets, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  PROVIDER_LIMIT_EVIDENCE_AFTER_KEY,
  PROVIDER_RATE_LIMITS_STATE_KEY,
  readProviderLimitEvidenceAfter,
  readProviderRateLimits,
  type ProviderRateLimitSnapshot,
} from "@paperclipai/shared";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentHasProviderLimitEvidence } from "../services/native-runtime/native-startup-retry.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) {
  console.warn(`Skipping provider limit configuration change tests: ${recoveryPostgresSupport.reason}`);
}

function rateLimitNotice(observedAt: string): ProviderRateLimitSnapshot {
  return {
    schema: "paperclip.provider.rate_limits.v1",
    provider: "anthropic",
    windows: [{ id: "claude.five_hour", label: "5-hour", shortLabel: "5h", windowMinutes: 300, usedPercent: 100, resetsAt: observedAt, status: "rejected" }],
    credits: null,
    limitReached: { windowId: "claude.five_hour", reason: "rate_limit_reached", resetsAt: observedAt },
    observedAt,
  };
}

/** Harness, model, and account binding changes refresh or preserve provider-limit evidence. */
describePostgres("provider limit configuration change", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("provider-limit-config-change-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Config change", issuePrefix: `C${companyId.slice(0, 6)}` });
    return companyId;
  }

  async function insertLimitRun(companyId: string, agentId: string, finishedAt: Date) {
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "failed",
      startedAt: new Date(finishedAt.getTime() - 60_000),
      finishedAt,
      errorCode: "native_provider_usage_limit",
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "anthropic",
          phase: "turn",
          category: "quota_exhausted",
          message: "Limit",
          retryability: "unknown",
        },
      },
    });
  }

  async function runtimeState(agentId: string) {
    const row = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId)).then((rows) => rows[0]);
    return row?.stateJson ?? null;
  }

  it("writes a harness cutoff when no runtime row existed yet", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name: "Fresh harness", adapterType: "claude_local", status: "idle", adapterConfig: {},
    });
    await createAgentLifecycle(db).updateConfiguration(agentId, { adapterType: "codex_local" });
    expect(readProviderLimitEvidenceAfter(await runtimeState(agentId))).toBeTruthy();
  });

  it("writes a grant cutoff when no runtime row existed yet", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Fresh grant",
      adapterType: "codex_local",
      status: "idle",
      adapterConfig: {},
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId,
          grantId: randomUUID(),
        },
      },
    });
    await createAgentLifecycle(db).updateConfiguration(agentId, {
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId,
          grantId: randomUUID(),
        },
      },
    });
    expect(readProviderLimitEvidenceAfter(await runtimeState(agentId))).toBeTruthy();
  });

  it("clears stale host evidence after a harness switch from Claude to Codex", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const limitedAt = new Date(Date.now() - 30 * 60_000);
    await db.insert(agents).values({
      id: agentId, companyId, name: "Harness switch", adapterType: "claude_local", status: "idle", adapterConfig: {},
    });
    await insertLimitRun(companyId, agentId, limitedAt);
    await db.insert(agentRuntimeState).values({
      agentId, companyId, adapterType: "claude_local", stateJson: {},
    });
    const now = new Date();
    expect(await agentHasProviderLimitEvidence(db, { companyId, agentId, now })).toBe(true);

    const lifecycle = createAgentLifecycle(db);
    await lifecycle.updateConfiguration(agentId, { adapterType: "codex_local" });

    const state = await runtimeState(agentId);
    const cutoff = readProviderLimitEvidenceAfter(state);
    expect(cutoff).toBeTruthy();
    expect(readProviderRateLimits(state)).toBeNull();
    expect(await agentHasProviderLimitEvidence(db, {
      companyId, agentId, now,
      evidenceAfter: cutoff ? new Date(cutoff) : null,
    })).toBe(false);
  });

  it("keeps provider-limit evidence on a paperclip_runner model change only", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const evidenceAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const limitedAt = new Date(Date.now() - 30 * 60_000);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Model change",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex", model: "gpt-5.6-luna", lifecycleMode: "per_turn" },
    });
    const notice = rateLimitNotice(evidenceAt);
    await db.insert(agentRuntimeState).values({
      agentId, companyId, adapterType: "paperclip_runner",
      stateJson: {
        [PROVIDER_LIMIT_EVIDENCE_AFTER_KEY]: evidenceAt,
        [PROVIDER_RATE_LIMITS_STATE_KEY]: notice,
      },
    });
    await insertLimitRun(companyId, agentId, limitedAt);
    const before = await runtimeState(agentId);
    expect(readProviderLimitEvidenceAfter(before)).toBe(evidenceAt);
    expect(await agentHasProviderLimitEvidence(db, {
      companyId, agentId, now: new Date(), evidenceAfter: new Date(evidenceAt),
    })).toBe(true);

    await createAgentLifecycle(db).updateConfiguration(agentId, {
      adapterConfig: { provider: "codex", model: "gpt-5.6-sol", lifecycleMode: "per_turn" },
    });

    const after = await runtimeState(agentId);
    expect(readProviderLimitEvidenceAfter(after)).toBe(evidenceAt);
    expect(readProviderRateLimits(after)?.observedAt).toBe(evidenceAt);
    expect(await agentHasProviderLimitEvidence(db, {
      companyId, agentId, now: new Date(), evidenceAfter: new Date(evidenceAt),
    })).toBe(true);
  });

  it("marks an account change when the agent binds a different grant", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const oldGrantId = randomUUID();
    const newGrantId = randomUUID();
    const connectionId = randomUUID();
    const oldEvidence = new Date(Date.now() - 60 * 60_000).toISOString();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Grant switch",
      adapterType: "codex_local",
      status: "idle",
      adapterConfig: {},
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId,
          grantId: oldGrantId,
        },
      },
    });
    await db.insert(agentRuntimeState).values({
      agentId, companyId, adapterType: "codex_local",
      stateJson: {
        [PROVIDER_LIMIT_EVIDENCE_AFTER_KEY]: oldEvidence,
        providerRateLimits: rateLimitNotice(oldEvidence),
      },
    });

    await createAgentLifecycle(db).updateConfiguration(agentId, {
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId,
          grantId: newGrantId,
        },
      },
    });

    const cutoff = readProviderLimitEvidenceAfter(await runtimeState(agentId));
    expect(cutoff).toBeTruthy();
    expect(cutoff).not.toBe(oldEvidence);
    expect(readProviderRateLimits(await runtimeState(agentId))).toBeNull();
  });

  it("leaves provider-limit evidence when the grant secret version advances but aiSessionEpoch stays", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();
    const secretId = randomUUID();
    const evidenceAt = new Date(Date.now() - 45 * 60_000).toISOString();
    await db.insert(companySecrets).values({
      id: secretId, companyId, key: "ai-grant", name: "ai-grant", latestVersion: 1, aiSessionEpoch: 2,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Token refresh", adapterType: "codex_local", status: "idle", adapterConfig: {},
    });
    await db.insert(agentRuntimeState).values({
      agentId, companyId, adapterType: "codex_local", stateJson: { [PROVIDER_LIMIT_EVIDENCE_AFTER_KEY]: evidenceAt },
    });

    const before = (await db.select().from(companySecrets).where(eq(companySecrets.id, secretId)))[0]!;
    await db.update(companySecrets).set({ latestVersion: before.latestVersion + 1 }).where(eq(companySecrets.id, secretId));
    const after = (await db.select().from(companySecrets).where(eq(companySecrets.id, secretId)))[0]!;

    expect(after.aiSessionEpoch).toBe(before.aiSessionEpoch);
    expect(readProviderLimitEvidenceAfter(await runtimeState(agentId))).toBe(evidenceAt);
  });
});