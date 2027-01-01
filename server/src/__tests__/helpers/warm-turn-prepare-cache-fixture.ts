import { randomUUID } from "node:crypto";
import { removeRuntimeAssetTree } from "../../services/native-runtime/runtime-asset-retention.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import { companySkillService } from "../../services/company-skills.js";
import { prepareHeartbeatExecutionConfiguration } from "../../services/heartbeat/execution-configuration.js";
import type { WarmPrepareSpeculation } from "../../services/heartbeat/warm-prepare-speculation.js";
import type { WarmTurnPrepareCache } from "../../services/heartbeat/warm-turn-prepare-cache.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { secretService } from "../../services/secrets.js";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";

export type WarmTurnPrepareFixture = {
  companyId: string;
  agentId: string;
  issueId: string;
  projectId: string;
  userId: string;
};

export type WarmTurnPrepareOverrides = {
  context?: Record<string, unknown>;
  agentOverride?: typeof agents.$inferSelect;
  aiBinding?: { provider: "openai"; method: "api_key"; mode: "responsible_user" };
  onFailureSecretsResolved?: (resolveSecrets: () => string[]) => void;
  existingExecutionWorkspace?: { id: string } | null;
  sourceWorkspaceConfig?: Record<string, unknown>;
  appendRunEvent?: ReturnType<typeof vi.fn>;
  onIdentityRedactorPrepared?: (redactor: { values: string[] }) => void;
  routineEnvContext?: Parameters<typeof prepareHeartbeatExecutionConfiguration>[1]["task"]["routineEnvContext"];
  persistedNativeExecutionInput?: Parameters<typeof prepareHeartbeatExecutionConfiguration>[1]["environment"]["persistedNativeExecutionInput"];
  pinnedSkillTest?: { key: string; versionId: string } | null;
  onManagedAiRuntimeAcquired?: Parameters<typeof prepareHeartbeatExecutionConfiguration>[1]["onManagedAiRuntimeAcquired"];
  prefetchedWarm?: WarmPrepareSpeculation | null;
};

export async function createWarmTurnPrepareTestHarness(prefix: string) {
  const database = await startEmbeddedPostgresTestDatabase(prefix);
  const db = createDb(database.connectionString);
  const oldHome = process.env.PAPERCLIP_HOME;
  const home = await mkdtemp(path.join(tmpdir(), `paperclip-${prefix}`));
  process.env.PAPERCLIP_HOME = home;

  async function seedFixture(): Promise<WarmTurnPrepareFixture> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const projectId = randomUUID();
    const userId = `${prefix}user-${companyId}`;
    await db.insert(authUsers).values({
      id: userId,
      name: "Warm cache user",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Warm cache company",
      issuePrefix: `W${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Warm cache project" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm cache agent",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex", model: "agent-model", paperclipSkillSync: { desiredSkills: [] } },
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Warm cache fixture",
      status: "todo",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber: 1,
    });
    return { companyId, agentId, issueId, projectId, userId };
  }

  async function runPrepare(
    f: WarmTurnPrepareFixture,
    warmPrepareCache: WarmTurnPrepareCache,
    overrides?: WarmTurnPrepareOverrides,
  ) {
    const [agent] = overrides?.agentOverride
      ? [overrides.agentOverride]
      : await db.select().from(agents).where(eq(agents.id, f.agentId));
    const context: Record<string, unknown> = { issueId: f.issueId, ...(overrides?.context ?? {}) };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: context,
    }).returning();
    const startedAt = performance.now();
    const prepared = await prepareHeartbeatExecutionConfiguration(db, {
      run: run!,
      agent: agent!,
      task: {
        issueId: f.issueId,
        context,
        responsibleUserId: f.userId,
        acceptedPlanContinuationWake: false,
        acceptedPlanWakeRoutingDecision: null,
        taskProjectContext: null,
        routineEnvContext: overrides?.routineEnvContext ?? { routineId: null, env: null, responsibleUserId: null },
        pinnedSkillTest: overrides?.pinnedSkillTest ?? null,
      },
      config: {
        sourceWorkspaceConfig: overrides?.sourceWorkspaceConfig ?? (agent!.adapterConfig as Record<string, unknown>),
        aiBinding: overrides?.aiBinding,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false,
        requestedExecutionWorkspaceMode: "agent_default",
        explicitTaskDirectory: false,
      },
      environment: {
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        existingExecutionWorkspace: overrides?.existingExecutionWorkspace ?? null,
        resolvedInstanceSettings: await instanceSettingsService(db).get(),
        persistedNativeExecutionInput: overrides?.persistedNativeExecutionInput ?? null,
      },
      services: {
        secretsSvc: secretService(db),
        companySkills: companySkillService(db),
        appendRunEvent: (overrides?.appendRunEvent ?? vi.fn(async () => {})) as never,
        finalizeAiConnectionBusyDeferral: vi.fn(async () => ({}) as never),
        warmPrepareCache,
      },
      onFailureSecretsResolved: overrides?.onFailureSecretsResolved ?? vi.fn(),
      onManagedAiRuntimeAcquired: overrides?.onManagedAiRuntimeAcquired ?? vi.fn(),
      onIdentityRedactorPrepared: (overrides?.onIdentityRedactorPrepared ?? vi.fn()) as never,
      prefetchedWarm: overrides?.prefetchedWarm,
    });
    const elapsedMs = performance.now() - startedAt;
    return { prepared, run: run!, context, elapsedMs };
  }

  async function cleanup() {
    await db.$client.end({ timeout: 1 });
    await database.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = oldHome;
    await removeRuntimeAssetTree(home);
  }

  return { db, connectionString: database.connectionString, seedFixture, runPrepare, cleanup };
}
