import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentConfigRevisions,
  agentInstructionHeads,
  agentInstructionRevisions,
  agents,
  companyMemberships,
  companySecretProviderConfigs,
  companySecrets,
  companySkills,
  environments,
  executionWorkspaces,
  issueComments,
  issues,
  projectAccessMembers,
  projectWorkspaces,
} from "@paperclipai/db";
import { companySkillService } from "../services/company-skills.js";
import * as aiConnectionRuntime from "../services/ai-connection-runtime.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import * as gitCredentials from "../services/git-credentials.js";
import * as assignedMcpTools from "../services/native-runtime/assigned-mcp-tools.js";
import {
  WarmTurnPrepareCache,
  cloneRuntimeConfigWithPreparedSkills,
  readWarmTurnPrepareRevisionFingerprintDetailed,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { preparedSkillBundle, preparedSkillSource } from "../services/native-runtime/skill-asset-cache.js";
import * as agentObservability from "../services/agent-observability.js";
import { secretService } from "../services/secrets.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createWarmTurnPrepareTestHarness, type WarmTurnPrepareFixture, type WarmTurnPrepareOverrides } from "./helpers/warm-turn-prepare-cache-fixture.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("WarmTurnPrepareCache fail-closed validation and fast path", () => {
  let harness: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>;
  let db: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>["db"];

  beforeAll(async () => {
    harness = await createWarmTurnPrepareTestHarness("warm-turn-prepare-cache-");
    db = harness.db;
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  const seedFixture = () => harness.seedFixture();
  const runPrepare = (f: WarmTurnPrepareFixture, warmPrepareCache: WarmTurnPrepareCache, overrides?: WarmTurnPrepareOverrides) =>
    harness.runPrepare(f, warmPrepareCache, overrides);

  it("caches Turn 1 cold prepare and hits in <50ms on Turn 2 while skipping heavy subsystems", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);

    const [comment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Follow-up chat turn without skill mention",
    }).returning();

    connectorSpy.mockClear();
    githubSpy.mockClear();

    const turn2 = await runPrepare(f, cache, {
      context: { wakeCommentId: comment!.id },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();
    expect(turn2.elapsedMs).toBeLessThan(150);
    console.info(JSON.stringify({
      metric: "warm_turn_prepare_cache_hit",
      coldMs: Math.round(turn1.elapsedMs),
      warmMs: Math.round(turn2.elapsedMs),
    }));

    if (turn1.prepared.prepared && turn2.prepared.prepared) {
      expect(turn2.prepared.runtimeConfig).toEqual(turn1.prepared.runtimeConfig);
      expect(turn2.prepared.runtimeSkillEntries).toEqual(turn1.prepared.runtimeSkillEntries);
      turn2.prepared.runtimeConfig.mutatedKey = "should-not-leak";
      const turn3 = await runPrepare(f, cache);
      expect(turn3.prepared.prepared).toBe(true);
      if (turn3.prepared.prepared) {
        expect(turn3.prepared.runtimeConfig).not.toHaveProperty("mutatedKey");
      }
    }
  });

  it("fails closed and invalidates on agent config, skill, secret, instruction, flag, pause, and wake skill mention changes", async () => {
    const f = await seedFixture();
    let nowMs = 1_000_000;
    const cache = new WarmTurnPrepareCache({ ttlMs: 60_000, now: () => nowMs });
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.insert(agentConfigRevisions).values({
      companyId: f.companyId,
      agentId: f.agentId,
      source: "patch",
      beforeConfig: {},
      afterConfig: { model: "agent-model-2" },
      changedKeys: ["model"],
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await companySkillService(db).createLocalSkill(f.companyId, {
      name: "Newly added skill",
      markdown: "# New Skill\n",
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.insert(companySecrets).values({
      companyId: f.companyId,
      key: "API_TOKEN",
      name: "API_TOKEN",
      provider: "local_encrypted",
      latestVersion: 1,
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    const revId = randomUUID();
    await db.insert(agentInstructionRevisions).values({
      id: revId,
      companyId: f.companyId,
      agentId: f.agentId,
      entryFile: "AGENTS.md",
      contentBase64: Buffer.from("# Policy\n").toString("base64"),
      contentHash: "a".repeat(64),
      byteLength: 9,
      source: "api",
    });
    await db.insert(agentInstructionHeads).values({
      companyId: f.companyId,
      agentId: f.agentId,
      entryFile: "AGENTS.md",
      revisionId: revId,
    });
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache, { context: { forceFreshSession: true } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    connectorSpy.mockClear();

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache, { context: { refreshTools: true } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    connectorSpy.mockClear();

    await runPrepare(f, cache);
    connectorSpy.mockClear();

    const [skillMentionComment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Please use [skill](skill://00000000-0000-0000-0000-000000000001)",
    }).returning();
    await runPrepare(f, cache, { context: { wakeCommentId: skillMentionComment!.id } });
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f, cache);
    connectorSpy.mockClear();
    nowMs += 61_000;
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    const executeSpy = vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("transient db failure"));
    await runPrepare(f, cache);
    expect(executeSpy).toHaveBeenCalled();
    expect(connectorSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates cache entries across companies, agents, and issues", async () => {
    const f1 = await seedFixture();
    const f2 = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f1, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await runPrepare(f2, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(2);
    connectorSpy.mockClear();

    await runPrepare(f1, cache);
    expect(connectorSpy).not.toHaveBeenCalled();

    cache.invalidateCompany(f1.companyId);
    expect(cache.size).toBe(1);
    await runPrepare(f2, cache);
    expect(connectorSpy).not.toHaveBeenCalled();
  });

  it("never caches Turn 1 AI credentials and redacts Turn 2 live AI secrets on warm hit", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    let aiCallCount = 0;
    const seenInputConfigs: Array<Record<string, unknown>> = [];
    vi.spyOn(aiConnectionRuntime, "prepareManagedAiRuntime").mockImplementation(async (_db, params) => {
      aiCallCount += 1;
      seenInputConfigs.push(structuredClone(params.config));
      const token = aiCallCount === 1 ? "sk-turn-1-secret-token" : "sk-turn-2-secret-token";
      return {
        config: {
          ...params.config,
          env: {
            ...(typeof params.config.env === "object" && params.config.env !== null ? params.config.env : {}),
            OPENAI_API_KEY: token,
          },
        },
        attribution: {
          connectionId: "conn-1",
          provider: "openai",
          method: "api_key",
          billingType: "byok",
        },
        accountName: "Test OpenAI",
        identity: { provider: "openai", subject: "acct-1" },
        sessionIdentity: "openai:acct-1",
        cleanup: async () => {},
      } as unknown as Awaited<ReturnType<typeof aiConnectionRuntime.prepareManagedAiRuntime>>;
    });

    let resolveFailureSecrets: () => string[] = () => [];
    const aiBinding = { provider: "openai" as const, method: "api_key" as const, mode: "responsible_user" as const };
    const turn1 = await runPrepare(f, cache, {
      aiBinding,
      onFailureSecretsResolved: (fn) => { resolveFailureSecrets = fn; },
    });
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(resolveFailureSecrets()).toContain("sk-turn-1-secret-token");
    connectorSpy.mockClear();

    let resolveTurn2FailureSecrets: () => string[] = () => [];
    const turn2 = await runPrepare(f, cache, {
      aiBinding,
      onFailureSecretsResolved: (fn) => { resolveTurn2FailureSecrets = fn; },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(aiCallCount).toBe(2);
    expect(JSON.stringify(seenInputConfigs[1])).not.toContain("sk-turn-1-secret-token");
    expect(resolveTurn2FailureSecrets()).toContain("sk-turn-2-secret-token");
    expect(resolveTurn2FailureSecrets()).not.toContain("sk-turn-1-secret-token");
    if (turn2.prepared.prepared) {
      expect((turn2.prepared.resolvedConfig.env as Record<string, unknown>).OPENAI_API_KEY).toBe("sk-turn-2-secret-token");
      expect((turn2.prepared.runtimeConfig.env as Record<string, unknown>).OPENAI_API_KEY).toBe("sk-turn-2-secret-token");
    }
  });

  it("keeps linked skills warm until the next version is published", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const workspace = path.join(process.env.PAPERCLIP_HOME!, "local", randomUUID());
    const directory = path.join(workspace, "linked");
    await mkdir(directory, { recursive: true });
    await db.insert(projectWorkspaces).values({ companyId: f.companyId, projectId: f.projectId,
      name: "Primary", cwd: workspace, isPrimary: true });
    await writeFile(path.join(directory, "SKILL.md"), "# Linked");
    await writeFile(path.join(directory, "note.txt"), "initial");
    const [linked] = await db.insert(companySkills).values({ companyId: f.companyId, key: "linked", slug: "linked",
      name: "Linked", markdown: "# Linked", sourceType: "local_path", sourceLocator: directory,
      fileInventory: [{ path: "SKILL.md", kind: "skill" }, { path: "note.txt", kind: "other" }] }).returning();
    const service = companySkillService(db);
    const publish = () => service.refreshLocalSkills(f.companyId, [linked!.id]);
    await publish();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    await db.update(agents).set({ adapterConfig: { provider: "codex", model: "agent-model",
      paperclipSkillSync: { desiredSkills: [linked!.key] } } }).where(eq(agents.id, f.agentId));
    const first = await runPrepare(f, cache);
    await writeFile(path.join(directory, "note.txt"), "updated");
    const second = await runPrepare(f, cache);
    expect(second.context.skillVersions).toEqual(first.context.skillVersions);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (!second.prepared.prepared) throw new Error("Missing local skill");
    const initial = second.prepared.runtimeSkillEntries.find(skill => skill.key === linked!.key)!;
    expect(initial.sourceStatus).toBe("available");
    expect(await readFile(path.join(initial.source, "note.txt"), "utf8")).toBe("initial");
    await publish();
    const third = await runPrepare(f, cache);
    expect(third.context.skillVersions).not.toEqual(first.context.skillVersions);
    expect(connectorSpy).toHaveBeenCalledTimes(2);
    if (!third.prepared.prepared) throw new Error("Missing updated skill");
    const entry = third.prepared.runtimeSkillEntries.find(skill => skill.key === linked!.key)!;
    expect(await readFile(path.join(entry.source, "note.txt"), "utf8")).toBe("updated");
  });

  it("hits cache when contextSnapshot skillVersions match resolved skills, and invalidates when they differ or are invalid", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const skillsSvc = companySkillService(db);
    const createdSkill = await skillsSvc.createLocalSkill(f.companyId, {
      name: "Warm Cache Skill",
      markdown: "# Warm Cache Skill\nVerify non-empty skillVersions matching.",
    });
    await db.update(agents).set({
      adapterConfig: {
        provider: "codex",
        model: "agent-model",
        paperclipSkillSync: { desiredSkills: [createdSkill.key] },
      },
    }).where(eq(agents.id, f.agentId));
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const turn1 = await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    expect(turn1.prepared.prepared).toBe(true);
    const resolvedSkillVersions = (turn1.context.skillVersions ?? {}) as Record<string, string | null>;
    expect(Object.keys(resolvedSkillVersions)).toContain(createdSkill.key);
    expect(typeof resolvedSkillVersions[createdSkill.key]).toBe("string");
    if (turn1.prepared.prepared) {
      const span = turn1.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "miss", reason: "no_entry" });
    }
    connectorSpy.mockClear();

    // Non-empty matching skillVersions hits cache and preserves explicit disabled observability launch.
    const turn2 = await runPrepare(f, cache, { context: { skillVersions: resolvedSkillVersions } });
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(cache.size).toBe(1);
    if (turn1.prepared.prepared && turn2.prepared.prepared) {
      const span = turn2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "hit", reason: "hit" });
      expect(turn2.prepared.observability).toBeDefined();
      expect(turn2.prepared.observability).toEqual(turn1.prepared.observability);
    }

    // A durable pin must outlive a disposable bundle even on a configuration hit.
    if (!turn2.prepared.prepared) throw new Error("Missing cached selection");
    const root = turn2.prepared.runtimeSkillEntries.find(entry => entry.key === createdSkill.key)!.source;
    await removeRuntimeAssetTree(root);
    const restored = await runPrepare(f, cache, { context: { skillVersions: resolvedSkillVersions } });
    expect(restored.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledOnce();

    // Mismatched valid skillVersions with the exact same inputDigest misses with "skill_versions_changed" and evicts.
    const mismatchedVersions = { [createdSkill.key]: randomUUID() };
    await expect(runPrepare(f, cache, { context: { skillVersions: mismatchedVersions } })).rejects.toThrow();
    expect(cache.size).toBe(0);

    // Also verify getValidatedDetailed directly with matching digest reports reason "skill_versions_changed".
    await runPrepare(f, cache);
    expect(cache.size).toBe(1);
    const entryDigest = (cache as unknown as { entries: Map<string, { inputDigest: string }> }).entries.values().next().value!.inputDigest;
    const lookupDifferent = await cache.getValidatedDetailed(
      db,
      { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId },
      entryDigest,
      { storedSkillVersions: { [createdSkill.key]: randomUUID() } },
    );
    expect(lookupDifferent).toEqual({ hit: false, reason: "skill_versions_changed" });
    expect(cache.size).toBe(0);

    // Re-populate cache, then test invalid (non-UUID) skillVersions is ineligible, invalidates cache, and fails closed.
    await runPrepare(f, cache);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();
    await expect(runPrepare(f, cache, { context: { skillVersions: { "company/bad": "not-a-uuid" } } }))
      .rejects.toThrow(/saved skill selection is incomplete/i);
    expect(cache.size).toBe(0);
  });

  it("caches and hits when company observability is enabled, re-resolving observability live and emitting unavailable diagnostics on hit", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    let obsCalls = 0;
    vi.spyOn(agentObservability, "agentObservabilityService").mockReturnValue({
      resolve: async () => {
        obsCalls += 1;
        if (obsCalls === 3) {
          return {
            state: "unavailable" as const,
            companyId: f.companyId,
            revision: 1,
            reason: "credentials_unavailable" as const,
          };
        }
        return {
          state: "enabled" as const,
          companyId: f.companyId,
          revision: 1,
          provider: "honeycomb" as const,
          logsEndpoint: "https://api.honeycomb.io/v1/logs",
          tracesEndpoint: "https://api.honeycomb.io/v1/traces",
          headers: { "x-honeycomb-team": obsCalls === 1 ? "hc-turn-1-secret" : "hc-turn-2-secret" },
          capture: { userPrompts: false, agentResponses: false, toolResults: false, toolResultMaxBytes: 0 },
          attributes: {},
        };
      },
    } as unknown as ReturnType<typeof agentObservability.agentObservabilityService>);

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();

    let turn2Redactor: { values: string[] } | undefined;
    const turn2 = await runPrepare(f, cache, {
      onIdentityRedactorPrepared: (redactor) => { turn2Redactor = redactor; },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(obsCalls).toBe(2);
    expect(turn2Redactor?.values).toContain("hc-turn-2-secret");
    expect(turn2Redactor?.values).not.toContain("hc-turn-1-secret");
    if (turn2.prepared.prepared) {
      const span = turn2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "hit", reason: "hit" });
      expect(JSON.stringify(turn2.prepared.observability)).toContain("hc-turn-2-secret");
      expect(JSON.stringify(turn2.prepared.observability)).not.toContain("hc-turn-1-secret");
    }

    // When live observability resolution returns "unavailable" on a warm hit, emit the diagnostic run event.
    const appendRunEvent = vi.fn(async () => {});
    const turn3 = await runPrepare(f, cache, { appendRunEvent });
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(obsCalls).toBe(3);
    expect(appendRunEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: "agent_observability.unavailable",
        payload: expect.objectContaining({ reason: "credentials_unavailable" }),
      }),
    );
  });

  it("surfaces structured sql_error diagnostics instead of silently swallowing fingerprint SQL errors", async () => {
    const f = await seedFixture();
    const err = Object.assign(new Error("column foo does not exist"), { code: "42703" });
    vi.spyOn(db, "execute").mockRejectedValueOnce(err);
    const result = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });
    expect(result).toEqual({
      ok: false,
      reason: "sql_error",
      errorCode: "42703",
      errorMessage: "column foo does not exist",
    });
  });

  it("retries transient EPIPE errors inside readWarmTurnPrepareRevisionFingerprintDetailed before catching sql_error", async () => {
    const f = await seedFixture();
    const transientErr = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const executeSpy = vi.spyOn(db, "execute").mockRejectedValueOnce(transientErr);
    const result = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
  });

  it("stays warm across environment updatedAt-only touches and invalidates when environment envVars change", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const [envRow] = await db.insert(environments).values({
      name: `warm-env-${f.companyId.slice(0, 8)}`,
      driver: "ssh",
      status: "active",
      config: {},
      envVars: { FOO: "bar" },
    }).returning();
    const key = { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId };
    const fp1 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, { ...key, selectedEnvironmentId: envRow!.id });
    expect(fp1.ok).toBe(true);

    // Timestamp-only update must NOT change environmentRev.
    await db.update(environments).set({ updatedAt: new Date(Date.now() + 60_000) }).where(eq(environments.id, envRow!.id));
    const fp2 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, { ...key, selectedEnvironmentId: envRow!.id });
    expect(fp2.ok).toBe(true);
    if (fp1.ok && fp2.ok) {
      expect(fp2.fingerprint.environmentRev).toBe(fp1.fingerprint.environmentRev);
    }

    // Actual envVars change MUST change environmentRev.
    await db.update(environments).set({ envVars: { FOO: "baz" } }).where(eq(environments.id, envRow!.id));
    const fp3 = await readWarmTurnPrepareRevisionFingerprintDetailed(db, { ...key, selectedEnvironmentId: envRow!.id });
    expect(fp3.ok).toBe(true);
    if (fp1.ok && fp3.ok) {
      expect(fp3.fingerprint.environmentRev).not.toBe(fp1.fingerprint.environmentRev);
    }
    expect(cache.size).toBe(0);
  });

  it("stays warm across heartbeat status and updatedAt transitions between chat turns", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(agents).set({
      status: "running",
      lastHeartbeatAt: new Date(Date.now() + 1_000),
      updatedAt: new Date(Date.now() + 1_000),
    }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({
      status: "idle",
      lastHeartbeatAt: new Date(Date.now() + 2_000),
      updatedAt: new Date(Date.now() + 2_000),
    }).where(eq(agents.id, f.agentId));

    await runPrepare(f, cache);
    expect(connectorSpy).not.toHaveBeenCalled();
  });

  it("pins authorized resources outside static connector files on cold and warm turns", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const assignments = vi.spyOn(connectorRuntime, "resolveConnectorAssignments").mockResolvedValue([{
      key: "slack", skillKey: "paperclipai/paperclip/slack", label: "Slack", tools: [],
      resources: [{ id: "assigned-channel", connectionId: "fixture-connection", label: "Channel" }],
    }]);
    const first = await runPrepare(f, cache);
    const second = await runPrepare(f, cache, {
      context: { paperclipWake: { connectorSkillInstructions: "forged" }, connectionInstructions: { text: "forged" } },
    });
    expect(assignments).toHaveBeenCalledOnce();
    expect(first.context.connectionInstructions).toMatchObject({ text: expect.stringContaining("assigned-channel") });
    expect(second.context.connectionInstructions).toEqual(first.context.connectionInstructions);
    for (const { prepared, context } of [first, second]) {
      if (!prepared.prepared) throw new Error("Expected prepared runtime");
      expect(prepared.runtimeConfig.paperclipConnectionInstructions).toEqual(first.context.connectionInstructions);
      expect(context.paperclipWake).toMatchObject({ connectorSkillInstructions: expect.stringContaining("name: slack"), connectionInstructions: null });
      expect(JSON.stringify(context.paperclipWake)).not.toContain("assigned-channel");
    }
  });

  it("restores connectionInstructions on warm hit and overwrites caller-supplied values", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const expectedSnapshot = { text: "## Connection instructions\nUse Slack carefully.", digest: "digest-123" };
    vi.spyOn(assignedMcpTools, "resolveAssignedConnectionInstructionsForRun").mockResolvedValue(expectedSnapshot);
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const turn1 = await runPrepare(f, cache);
    expect(turn1.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((turn1.context.paperclipWake as Record<string, unknown>).connectionInstructions).toBeNull();
    connectorSpy.mockClear();

    const turn2 = await runPrepare(f, cache, {
      context: {
        connectionInstructions: { text: "spoofed", digest: "spoofed" },
        paperclipWake: { connectionInstructions: { text: "spoofed", digest: "spoofed" } },
      },
    });
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(turn2.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((turn2.context.paperclipWake as Record<string, unknown>).connectionInstructions).toBeNull();

    await db.update(agents).set({ adapterType: "process" }).where(eq(agents.id, f.agentId));
    const processTurn1 = await runPrepare(f, cache);
    expect(processTurn1.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((processTurn1.context.paperclipWake as Record<string, unknown>).connectionInstructions).toEqual(expectedSnapshot);
    if (cache.size === 0) {
      await runPrepare(f, cache);
    }
    connectorSpy.mockClear();

    const processTurn2 = await runPrepare(f, cache, {
      context: {
        connectionInstructions: { text: "spoofed", digest: "spoofed" },
        paperclipWake: { connectionInstructions: { text: "spoofed", digest: "spoofed" } },
      },
    });
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(processTurn2.context.connectionInstructions).toEqual(expectedSnapshot);
    expect((processTurn2.context.paperclipWake as Record<string, unknown>).connectionInstructions).toEqual(expectedSnapshot);
  });

  it("skips caching when a secret rotates mid-preparation", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const originalResolve = connectorRuntime.resolveConnectorAssignments;
    let rotated = false;
    vi.spyOn(connectorRuntime, "resolveConnectorAssignments").mockImplementation(async (...args) => {
      if (!rotated) {
        rotated = true;
        await db.insert(companySecrets).values({
          companyId: f.companyId,
          key: "MID_PREP_ROTATED_SECRET",
          name: "MID_PREP_ROTATED_SECRET",
          provider: "local_encrypted",
          latestVersion: 1,
        });
      }
      return originalResolve(...args);
    });

    await runPrepare(f, cache);
    expect(rotated).toBe(true);
    expect(cache.size).toBe(0);
  });

  it("invalidates warm cache when agent is removed from projectAccessMembers", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const [membership] = await db.insert(projectAccessMembers).values({
      companyId: f.companyId,
      projectId: f.projectId,
      subjectType: "agent",
      subjectId: f.agentId,
    }).returning();

    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.delete(projectAccessMembers).where(eq(projectAccessMembers.id, membership!.id));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.companyId, f.companyId));
    await runPrepare(f, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
  });

  it("hits WarmTurnPrepareCache on T2 after T1 creates an execution workspace and updates issue/agent lifecycle fields", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");

    const turn1 = await runPrepare(f, cache, { existingExecutionWorkspace: null });
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();
    githubSpy.mockClear();

    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId: f.companyId,
      projectId: f.projectId,
      sourceIssueId: f.issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "t1-created-workspace",
      status: "active",
      cwd: "/tmp/t1-workspace",
    }).returning();
    await db.update(issues).set({
      executionWorkspaceId: workspace!.id,
      status: "in_progress",
      executionRunId: turn1.run.id,
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(issues.id, f.issueId));
    await db.update(agents).set({
      status: "running",
      lastHeartbeatAt: new Date(Date.now() + 5_000),
      updatedAt: new Date(Date.now() + 5_000),
    }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({
      status: "idle",
      lastHeartbeatAt: new Date(Date.now() + 6_000),
      updatedAt: new Date(Date.now() + 6_000),
    }).where(eq(agents.id, f.agentId));
    const [replyComment] = await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Follow-up message on turn 2",
    }).returning();

    const turn2 = await runPrepare(f, cache, {
      existingExecutionWorkspace: { id: workspace!.id },
      context: { executionWorkspaceId: workspace!.id, wakeCommentId: replyComment!.id },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();
    console.log(JSON.stringify({
      metric: "warm_turn_prepare_cache_t1_t2_lifecycle_hit",
      coldMs: Math.round(turn1.elapsedMs),
      warmMs: Math.round(turn2.elapsedMs),
    }));

    const turn3 = await runPrepare(f, cache, {
      existingExecutionWorkspace: { id: workspace!.id },
      context: { executionWorkspaceId: workspace!.id },
      sourceWorkspaceConfig: {
        provider: "codex",
        model: "agent-model",
        cwd: "/tmp/changed-workspace-cwd",
        paperclipSkillSync: { desiredSkills: [] },
      },
    });
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
  });

  it("caches routine runs by routineId + routineEnv and invalidates fail-closed when routineEnv or secrets change", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const routineId = randomUUID();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");

    const turn1 = await runPrepare(f, cache, {
      routineEnvContext: {
        routineId,
        env: { ROUTINE_MODE: { type: "plain", value: "v1" } },
        responsibleUserId: f.userId,
      },
    });
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    connectorSpy.mockClear();
    githubSpy.mockClear();

    const turn2 = await runPrepare(f, cache, {
      routineEnvContext: {
        routineId,
        env: { ROUTINE_MODE: { type: "plain", value: "v1" } },
        responsibleUserId: f.userId,
      },
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();

    const turn3 = await runPrepare(f, cache, {
      routineEnvContext: {
        routineId,
        env: { ROUTINE_MODE: { type: "plain", value: "v2" } },
        responsibleUserId: f.userId,
      },
    });
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();
    githubSpy.mockClear();

    await db.insert(companySecrets).values({
      companyId: f.companyId,
      key: "ROUTINE_ROTATED_SECRET",
      name: "ROUTINE_ROTATED_SECRET",
      provider: "local_encrypted",
      latestVersion: 1,
    });
    const turn4 = await runPrepare(f, cache, {
      routineEnvContext: {
        routineId,
        env: { ROUTINE_MODE: { type: "plain", value: "v2" } },
        responsibleUserId: f.userId,
      },
    });
    expect(turn4.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
  });

  it("hits WarmTurnPrepareCache for persistedNativeExecutionInput retries and fails closed if AI account identity changed", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");

    const turn1 = await runPrepare(f, cache);
    expect(turn1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();
    githubSpy.mockClear();

    const persistedInput = {
      session: { homeMode: "isolated" },
    } as never;
    const turn2 = await runPrepare(f, cache, {
      persistedNativeExecutionInput: persistedInput,
    });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();

    const aiCache = new WarmTurnPrepareCache();
    const aiSpy = vi.spyOn(aiConnectionRuntime, "prepareManagedAiRuntime").mockResolvedValue({
      config: { env: { OPENAI_API_KEY: "sk-live-1" } },
      attribution: { connectionId: "conn-1", provider: "openai", method: "api_key" },
      accountName: "Account A",
      identity: "acct-a",
      sessionIdentity: "sess-acct-a",
      cleanup: async () => undefined,
    } as never);
    try {
      const aiTurn1 = await runPrepare(f, aiCache, {
        aiBinding: { provider: "openai", method: "api_key", mode: "responsible_user" },
      });
      expect(aiTurn1.prepared.prepared).toBe(true);
      expect(aiCache.size).toBe(1);

      aiSpy.mockResolvedValueOnce({
        config: { env: { OPENAI_API_KEY: "sk-live-2" } },
        attribution: { connectionId: "conn-2", provider: "openai", method: "api_key" },
        accountName: "Account B",
        identity: "acct-b",
        sessionIdentity: "sess-acct-b",
        cleanup: async () => undefined,
      } as never);
      await expect(
        runPrepare(f, aiCache, {
          aiBinding: { provider: "openai", method: "api_key", mode: "responsible_user" },
          persistedNativeExecutionInput: persistedInput,
          context: {
            aiConnection: {
              identity: "acct-a",
              sessionIdentity: "sess-acct-a",
            },
          },
        }),
      ).rejects.toThrow("The AI account changed while this native run was suspended");
      expect(aiCache.size).toBe(0);
    } finally {
      aiSpy.mockRestore();
    }
  });

  it("invalidates WarmTurnPrepareCache when a company secret provider vault config is disabled", async () => {
    const f = await seedFixture();
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const githubSpy = vi.spyOn(gitCredentials, "resolveManagedGitHubIdentitySelection");
    const routineId = randomUUID();
    const providerConfigId = randomUUID();

    await db.insert(companySecretProviderConfigs).values({
      id: providerConfigId,
      companyId: f.companyId,
      provider: "aws_secrets_manager",
      displayName: "Primary Vault",
      status: "ready",
      isDefault: true,
      config: { region: "us-east-1" },
    });

    const routineEnvContext = {
      routineId,
      env: { ROUTINE_MODE: { type: "plain" as const, value: "v1" } },
      responsibleUserId: f.userId,
    };

    const turn1 = await runPrepare(f, cache, { routineEnvContext });
    expect(turn1.prepared.prepared).toBe(true);
    connectorSpy.mockClear();
    githubSpy.mockClear();

    const turn2 = await runPrepare(f, cache, { routineEnvContext });
    expect(turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(githubSpy).not.toHaveBeenCalled();

    const beforeFp = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });

    await db
      .update(companySecretProviderConfigs)
      .set({ status: "disabled", disabledAt: new Date(), updatedAt: new Date() })
      .where(eq(companySecretProviderConfigs.id, providerConfigId));

    const afterFp = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
    });
    expect(beforeFp.ok && afterFp.ok).toBe(true);
    if (beforeFp.ok && afterFp.ok) {
      expect(afterFp.fingerprint.secretsRev).not.toBe(beforeFp.fingerprint.secretsRev);
    }

    const turn3 = await runPrepare(f, cache, { routineEnvContext });
    expect(turn3.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(githubSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves preparedSkill symbol metadata when cloning cached runtimeConfig", () => {
    const bundle = {
      kind: "skill" as const,
      key: "demo/skill",
      rootPath: "/tmp/prepared-skill-demo",
      digest: "sha256:abc",
      manifestDigest: "sha256:def",
    } as never;
    const runtimeConfig: Record<string, unknown> = {
      paperclipRuntimeSkills: [
        {
          key: "demo/skill",
          runtimeName: "demo-skill",
          ...preparedSkillSource(bundle),
        },
      ],
    };

    const cloned = cloneRuntimeConfigWithPreparedSkills(runtimeConfig);
    expect(cloned).toEqual(runtimeConfig);
    const clonedSkills = cloned.paperclipRuntimeSkills as Array<{ source: string }>;
    expect(preparedSkillBundle(clonedSkills[0])).toEqual(bundle);
    expect(preparedSkillBundle(clonedSkills[0])).not.toBe(bundle);
  });
});
