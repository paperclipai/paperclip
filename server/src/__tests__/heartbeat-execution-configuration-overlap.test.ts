import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { HttpError } from "../errors.js";
import { aiConnectionService } from "../services/ai-connections.js";
import * as aiRuntime from "../services/ai-connection-runtime.js";
import { companySkillService } from "../services/company-skills.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { heartbeatService } from "../services/heartbeat.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import { secretService } from "../services/secrets.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const skillWaits = vi.hoisted(() => new Map<string, () => Promise<void>>());

vi.mock("../services/company-skills.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/company-skills.js")>();
  return {
    ...actual,
    companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
      const service = actual.companySkillService(...args);
      return {
        ...service,
        withRuntimeSkillEntries: async <T>(
          companyId: string,
          options: Parameters<typeof service.withRuntimeSkillEntries>[1],
          consume: (entries: Awaited<ReturnType<typeof service.listRuntimeSkillEntries>>) => T | Promise<T>,
        ) => {
          await skillWaits.get(companyId)?.();
          return service.withRuntimeSkillEntries(companyId, options, consume);
        },
      };
    },
  };
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;

describePostgres("heartbeat execution configuration overlap and managed skill sync preservation", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const captured = new Map<string, AdapterExecutionContext>();
  const adapterType = "codex_local";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-exec-config-overlap-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-exec-config-overlap-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType,
      supportsLocalAgentJwt: false,
      execute: async input => {
        captured.set(input.runId, input);
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
    skillWaits.clear();
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await removeRuntimeAssetTree(home);
  });

  async function seedManaged() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const projectId = randomUUID();
    const userId = `overlap-user-${companyId}`;
    const credential = `fixture-api-key-${companyId}`;
    await db.insert(authUsers).values({
      id: userId,
      name: "Overlap user",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Execution overlap fixture",
      issuePrefix: `O${companyId.slice(0, 6)}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "member",
    });
    const account = await aiConnectionService(db).save(
      companyId,
      userId,
      {
        provider: "openai",
        method: "api_key",
        ownership: "personal",
        name: "Fixture account",
        apiKey: credential,
        agentIds: [],
        allAgents: true,
      },
      credential,
    );
    await db.insert(projects).values({ id: projectId, companyId, name: "Overlap project" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Overlap agent",
      adapterType,
      status: "idle",
      adapterConfig: { model: "agent-model", paperclipSkillSync: { desiredSkills: [] } },
      runtimeConfig: {
        aiConnection: {
          provider: "openai",
          method: "api_key",
          mode: "delegated",
          connectionId: account.connectionId,
          grantId: account.grantId,
        },
      },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Overlap fixture",
      status: "todo",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber: 1,
    });
    return {
      companyId,
      agentId,
      issueId,
      userId,
      credential,
      aiBinding: {
        provider: "openai" as const,
        method: "api_key" as const,
        mode: "delegated" as const,
        connectionId: account.connectionId,
        grantId: account.grantId,
      },
    };
  }

  async function execute(f: Awaited<ReturnType<typeof seedManaged>>) {
    const run = await heartbeat.wakeup(f.agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId },
    });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return { finished: finished!, input: captured.get(run!.id) };
  }

  it("overlaps prepareManagedAiRuntime with skills and connector assignments and avoids polluting snapshot on busy deferral", async () => {
    const f = await seedManaged();
    let active = 0;
    let maxConcurrent = 0;
    let arrived = 0;
    let releaseBarrier!: () => void;
    const allThreeEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const waitAtBarrier = async () => {
      active += 1;
      arrived += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      if (arrived === 3) releaseBarrier();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          allThreeEntered,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        active -= 1;
      }
    };
    const realPrepareAi = aiRuntime.prepareManagedAiRuntime;
    vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockImplementation(async (...args) => {
      await waitAtBarrier();
      return realPrepareAi(...args);
    });
    skillWaits.set(f.companyId, waitAtBarrier);
    const realAssignments = connectorRuntime.resolveConnectorAssignments;
    vi.spyOn(connectorRuntime, "resolveConnectorAssignments").mockImplementation(async (...args) => {
      await waitAtBarrier();
      return realAssignments(...args);
    });

    const { finished, input } = await execute(f);
    expect(finished.status).toBe("succeeded");
    expect(maxConcurrent).toBe(3);
    expect(input?.context.aiConnection).toMatchObject({ accountName: "Fixture account", provider: "openai" });
    expect((input?.config.env as Record<string, unknown> | undefined)?.OPENAI_API_KEY).toBe(f.credential);
    expect(finished.contextSnapshot).toMatchObject({
      aiConnection: { accountName: "Fixture account", provider: "openai" },
      skillSelectionSnapshot: true,
    });

    vi.restoreAllMocks();
    skillWaits.clear();
    vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockRejectedValueOnce(
      new HttpError(422, "AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" }),
    );
    const deferredRun = await execute(f);
    expect(deferredRun.input).toBeUndefined();
    expect(deferredRun.finished).toMatchObject({
      status: "cancelled",
      errorCode: "ai_connection_busy",
      contextSnapshot: { aiConnectionBusyDeferredWhileAssignee: true },
    });
    expect(deferredRun.finished.contextSnapshot).not.toHaveProperty("skillSelectionSnapshot");
  });

  it("preserves prepared paperclipSkillSync when merging managed AI runtime config for a Runner with desiredSkills=[]", async () => {
    const f = await seedManaged();
    const skill = await companySkillService(db).createLocalSkill(f.companyId, {
      name: "Task referenced skill",
      markdown: "# Task Skill\nFollow these steps.\n",
    });
    await db.update(agents).set({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", model: "agent-model", paperclipSkillSync: { desiredSkills: [] } },
    }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({
      description: `Use [task skill](skill://${skill.id}).`,
    }).where(eq(issues.id, f.issueId));

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: { issueId: f.issueId },
    }).returning();
    let acquiredCleanup: (() => Promise<void>) | undefined;
    try {
      const prepared = await prepareHeartbeatExecutionConfiguration(db, {
        run: run!,
        agent: agent!,
        task: {
          issueId: f.issueId,
          context: { issueId: f.issueId },
          responsibleUserId: f.userId,
          acceptedPlanContinuationWake: false,
          acceptedPlanWakeRoutingDecision: null,
          taskProjectContext: null,
          routineEnvContext: { routineId: null, env: null, responsibleUserId: null },
          pinnedSkillTest: null,
        },
        config: {
          sourceWorkspaceConfig: agent!.adapterConfig as Record<string, unknown>,
          aiBinding: f.aiBinding,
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
          resolvedInstanceSettings: await instanceSettingsService(db).get(),
          persistedNativeExecutionInput: null,
        },
        services: {
          secretsSvc: secretService(db),
          companySkills: companySkillService(db),
          appendRunEvent: vi.fn(async () => {}),
          finalizeAiConnectionBusyDeferral: vi.fn(async () => ({}) as never),
        },
        onFailureSecretsResolved: vi.fn(),
        onManagedAiRuntimeAcquired: (rt) => {
          acquiredCleanup = rt.cleanup;
        },
        onIdentityRedactorPrepared: vi.fn(),
      });
      expect(prepared.prepared).toBe(true);
      if (!prepared.prepared) throw new Error("Expected prepared configuration");
      const pref = readPaperclipSkillSyncPreference(prepared.runtimeConfig);
      expect(pref.desiredSkills).toContain(skill.key);
      expect(prepared.runtimeSkillEntries).toContainEqual(
        expect.objectContaining({ key: skill.key, versionId: skill.currentVersionId }),
      );
      expect((prepared.runtimeConfig.env as Record<string, unknown> | undefined)?.OPENAI_API_KEY).toBe(f.credential);
    } finally {
      await acquiredCleanup?.();
    }
  });
});
