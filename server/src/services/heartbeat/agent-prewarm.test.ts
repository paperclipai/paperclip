import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  agentIdentityKeys,
  agents,
  companies,
  companyMemberships,
  connectionIntentDeliveries,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import { DEFAULT_TRUST_PRESET } from "@paperclipai/shared";
import { errorHandler } from "../../middleware/error-handler.js";
import { agentRoutes } from "../../routes/agents.js";
import { agentIdentityService } from "../agent-identity.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { environmentService } from "../environments.js";
import { instanceSettingsService } from "../instance-settings.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import {
  AgentPrewarmCoordinator,
  PREWARM_DEBOUNCE_MS,
  PREWARM_IDLE_TTL_MS,
  runAgentPrewarmWork,
} from "./agent-prewarm.js";
import { companySkillService } from "../company-skills.js";
import {
  WarmTurnPrepareCache,
  computeWarmTurnPrepareInputDigest,
  computeWarmTurnWorkspacePolicyScope,
} from "./warm-turn-prepare-cache.js";

describe("AgentPrewarmCoordinator", () => {
  it("debounces repeated prewarm requests within 60s and resumes after the window", async () => {
    let nowMs = 10_000;
    const runner = vi.fn(async () => undefined);
    const coordinator = new AgentPrewarmCoordinator({
      runner,
      now: () => nowMs,
    });
    try {
      const first = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        source: "composer",
      });
      expect(first.status).toBe("started");
      expect(runner).toHaveBeenCalledTimes(1);

      nowMs += PREWARM_DEBOUNCE_MS - 1;
      const second = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        source: "composer",
      });
      expect(second.status).toBe("debounced");
      expect(runner).toHaveBeenCalledTimes(1);

      // Different user is not debounced by u1.
      const otherUser = coordinator.request({
        companyId: "c1",
        userId: "u2",
        agentId: "a1",
        source: "composer",
      });
      expect(otherUser.status).toBe("started");
      expect(runner).toHaveBeenCalledTimes(2);

      await Promise.resolve();
      await Promise.resolve();
      nowMs += 1;
      const afterWindow = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        source: "onboarding",
      });
      expect(afterWindow.status).toBe("started");
      expect(runner).toHaveBeenCalledTimes(3);
    } finally {
      coordinator.dispose();
    }
  });

  it("immediately aborts previousAgentId on switch without bypassing the 60s debounce window", async () => {
    let nowMs = 10_000;
    const signals = new Map<string, AbortSignal>();
    const runner = vi.fn(async ({ agentId, signal }: { agentId: string; signal: AbortSignal }) => {
      signals.set(agentId, signal);
    });
    const coordinator = new AgentPrewarmCoordinator({ runner, now: () => nowMs });
    try {
      coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1" });
      expect(signals.get("a1")?.aborted).toBe(false);
      expect(coordinator.activeAgentIdsForUser("c1", "u1")).toEqual(["a1"]);

      const swapped = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a2",
        previousAgentId: "a1",
      });
      expect(swapped.status).toBe("started");
      expect(swapped.cancelledPreviousAgentId).toBe("a1");
      expect(signals.get("a1")?.aborted).toBe(true);
      expect(signals.get("a2")?.aborted).toBe(false);
      expect(coordinator.activeAgentIdsForUser("c1", "u1")).toEqual(["a2"]);

      // Wait for settlement of a1: re-selecting a1 within 60s is still debounced (prevents bounce-cancel bypass).
      await Promise.resolve();
      await Promise.resolve();
      const reselectedEarly = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        previousAgentId: "a2",
      });
      expect(reselectedEarly.status).toBe("debounced");
      expect(reselectedEarly.cancelledPreviousAgentId).toBe("a2");

      // After the 60s window expires, re-selecting a1 starts cleanly.
      nowMs += PREWARM_DEBOUNCE_MS;
      const reselectedAfterWindow = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
      });
      expect(reselectedAfterWindow.status).toBe("started");
    } finally {
      coordinator.dispose();
    }
  });

  it("enforces per-user cap of 2 active prewarms by evicting and aborting the oldest", async () => {
    const signals = new Map<string, AbortSignal>();
    const runner = vi.fn(async ({ agentId, signal }: { agentId: string; signal: AbortSignal }) => {
      signals.set(agentId, signal);
    });
    const coordinator = new AgentPrewarmCoordinator({ runner });
    try {
      coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1" });
      coordinator.request({ companyId: "c1", userId: "u1", agentId: "a2" });
      expect(coordinator.activeCountForUser("c1", "u1")).toBe(2);

      await Promise.resolve();
      await Promise.resolve();
      const third = coordinator.request({ companyId: "c1", userId: "u1", agentId: "a3" });
      expect(third.status).toBe("started");
      expect(third.evictedAgentId).toBe("a1");
      expect(signals.get("a1")?.aborted).toBe(true);
      expect(signals.get("a2")?.aborted).toBe(false);
      expect(signals.get("a3")?.aborted).toBe(false);
      expect(coordinator.activeAgentIdsForUser("c1", "u1")).toEqual(["a2", "a3"]);
    } finally {
      coordinator.dispose();
    }
  });

  it("coalesces A -> B -> A while A is cancelled and restarts A once it settles, bounded by concurrency and rate limits", async () => {
    const resolvers = new Map<string, Array<() => void>>();
    const runner = vi.fn(
      ({ agentId }: { agentId: string; signal: AbortSignal }) =>
        new Promise<void>((resolve) => {
          const queue = resolvers.get(agentId) ?? [];
          queue.push(resolve);
          resolvers.set(agentId, queue);
        }),
    );
    const coordinator = new AgentPrewarmCoordinator({ runner, maxStartsPerWindow: 4 });
    try {
      expect(coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1" }).status).toBe("started");
      expect(
        coordinator.request({ companyId: "c1", userId: "u1", agentId: "a2", previousAgentId: "a1" }).status,
      ).toBe("started");

      // Both a1 and a2 are unsettled -> starting a3 hits concurrency_limit
      const capped = coordinator.request({ companyId: "c1", userId: "u1", agentId: "a3" });
      expect(capped).toMatchObject({ status: "skipped", agentId: "a3", reason: "concurrency_limit" });
      expect(runner).toHaveBeenCalledTimes(2);

      // Switching back to a1 while its cancelled run is still settling coalesces and queues a single restart
      const retoggle = coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1", previousAgentId: "a2" });
      expect(retoggle).toMatchObject({
        status: "started",
        agentId: "a1",
        reason: "restarting_after_cancel",
        cancelledPreviousAgentId: "a2",
      });
      expect(runner).toHaveBeenCalledTimes(2);

      // Once a1's cancelled run settles, a1 restarts automatically once
      resolvers.get("a1")?.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(runner).toHaveBeenCalledTimes(3);

      // A second cancel + bounce back to a1 within the same 60s window cannot bypass per-agent debounce
      coordinator.cancel("c1", "u1", "a1");
      const secondBounce = coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1" });
      expect(secondBounce).toMatchObject({ status: "debounced", agentId: "a1", reason: "in_flight" });

      // Settle remaining runs and verify per-user sliding-window rate limit (maxStartsPerWindow = 4)
      resolvers.get("a2")?.shift()?.();
      resolvers.get("a1")?.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(coordinator.request({ companyId: "c1", userId: "u1", agentId: "a3" }).status).toBe("started");
      resolvers.get("a3")?.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
      const rateLimited = coordinator.request({ companyId: "c1", userId: "u1", agentId: "a4" });
      expect(rateLimited).toMatchObject({ status: "skipped", agentId: "a4", reason: "rate_limited" });
    } finally {
      for (const queue of resolvers.values()) {
        for (const resolve of queue) resolve();
      }
      coordinator.dispose();
    }
  });

  it("treats expired agent snapshots as stale in WarmTurnPrepareCache.hasAgentSnapshot", () => {
    let nowMs = 10_000;
    const cache = new WarmTurnPrepareCache({ now: () => nowMs, ttlMs: 1_000 });
    const agentKey = {
      companyId: "c1",
      agentId: "a1",
      actingUserId: "u1",
      adapterType: "process",
      workspacePolicyScope: "scope-1",
    };
    cache.set(
      { companyId: "c1", agentId: "a1", issueId: "00000000-0000-4000-8000-000000000000" },
      "digest-1",
      {
        agentConfigDigest: "d", agentConfigRev: "1", skillsRev: "1", skillPoliciesRev: "1",
        skillSourcesRev: "1", projectAccessRev: "1", secretsRev: "1", toolConnectionsRev: "1",
        connectionGrantsRev: "1", connectionGrantAccessRev: "1", toolProfileBindingsRev: "1",
        toolAuthPoliciesRev: "1", toolMcpSkillsRev: "1", companyMembershipsRev: "1",
        chatEndpointsRev: "1", instructionHeadRev: "1", instanceSettingsRev: "1",
        issueConfigRev: "", observabilityRev: "1", mcpAppViewsRev: "0:",
        environmentRev: "1", pluginSettingsRev: "1",
      },
      {
        mergedConfig: {}, configSnapshot: {}, runScopedMentionedSkillKeys: [],
        githubSelection: { mode: "none", reason: "unconfigured" } as never, useHostGitHub: false,
        resolvedConfig: {}, configuredTaskEnvironment: {}, secretKeys: [], secretManifest: [],
        runtimeSkillEntries: [], runtimeConfig: {}, agentIdentity: undefined,
        observabilityCache: { mode: "disabled", observability: undefined },
        connectionInstructions: null, connectorSkillInstructions: null, mcpAppContext: null,
        skillSnapshotPatch: null, resolvedSkillVersions: {}, shadowedSkills: [],
        identityRedactorValues: [], hasAiBinding: false,
      },
      undefined,
      {
        agentKey,
        agentSnapshotEligible: true,
        agentScopedIssueConfigRev: ":standard:a1:manual:d41d8cd98f00b204e9800998ecf8427e",
        agentOnly: true,
      },
    );
    expect(cache.hasAgentSnapshot(agentKey)).toBe(true);
    nowMs += 1_001;
    expect(cache.hasAgentSnapshot(agentKey)).toBe(false);
  });

  it("auto-expires idle prewarms after the idle TTL", () => {
    let nowMs = 1_000;
    let capturedSignal: AbortSignal | undefined;
    const coordinator = new AgentPrewarmCoordinator({
      now: () => nowMs,
      runner: async ({ signal }) => {
        capturedSignal = signal;
      },
    });
    try {
      coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1" });
      expect(coordinator.activeCountForUser("c1", "u1")).toBe(1);
      expect(capturedSignal?.aborted).toBe(false);

      nowMs += PREWARM_IDLE_TTL_MS + 1;
      expect(coordinator.activeCountForUser("c1", "u1")).toBe(0);
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      coordinator.dispose();
    }
  });

  it("coalesces rapid p1 -> p2 -> p3 -> p2 scope changes in-place and enforces per-agent debounce against skill-key spam", async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];
    const observedScopes: Array<{ projectId: string | null; skills: string[] }> = [];
    const runner = vi.fn(
      ({
        projectId,
        mentionedSkillKeys,
        signal,
      }: {
        projectId: string | null;
        mentionedSkillKeys: string[];
        signal: AbortSignal;
      }) => {
        signals.push(signal);
        observedScopes.push({ projectId, skills: mentionedSkillKeys });
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );
    const coordinator = new AgentPrewarmCoordinator({ runner });
    try {
      const p1 = "00000000-0000-4000-8000-000000000011";
      const p2 = "00000000-0000-4000-8000-000000000022";
      const p3 = "00000000-0000-4000-8000-000000000033";

      const first = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        projectId: p1,
        mentionedSkillKeys: ["b", "a"],
      });
      expect(first.status).toBe("started");
      expect(observedScopes[0]).toEqual({ projectId: p1, skills: ["a", "b"] });

      // Same project + duplicate/unsorted identical skill set -> debounced as in_flight
      const dup = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        projectId: p1,
        mentionedSkillKeys: ["a", "b", "a"],
      });
      expect(dup).toMatchObject({ status: "debounced", reason: "in_flight" });
      expect(signals[0]?.aborted).toBe(false);

      // Rapid p1 -> p2 -> p3 -> p2 while p1 is settling updates queued restart in-place to p2
      expect(
        coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1", projectId: p2, mentionedSkillKeys: ["a"] }),
      ).toMatchObject({ status: "started", reason: "restarting_after_cancel" });
      expect(signals[0]?.aborted).toBe(true);
      expect(
        coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1", projectId: p3, mentionedSkillKeys: ["c"] }),
      ).toMatchObject({ status: "started", reason: "restarting_after_cancel" });
      expect(
        coordinator.request({ companyId: "c1", userId: "u1", agentId: "a1", projectId: p2, mentionedSkillKeys: ["a", "b"] }),
      ).toMatchObject({ status: "started", reason: "restarting_after_cancel" });

      // Settle p1 -> only p2 (latest requested scope) runs
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(runner).toHaveBeenCalledTimes(2);
      expect(observedScopes[1]).toEqual({ projectId: p2, skills: ["a", "b"] });

      // Settle p2 -> further skill-key spam within the same 60s window is debounced per-agent
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
      const spam = coordinator.request({
        companyId: "c1",
        userId: "u1",
        agentId: "a1",
        projectId: p2,
        mentionedSkillKeys: ["attacker-random-1"],
      });
      expect(spam).toMatchObject({ status: "debounced", reason: "debounced" });
      expect(runner).toHaveBeenCalledTimes(2);
    } finally {
      for (const resolve of resolvers) resolve();
      coordinator.dispose();
    }
  });
});

const pgSupport = await getEmbeddedPostgresTestSupport();

(pgSupport.supported ? describe : describe.skip)("POST /api/agents/:id/prewarm route and snapshot warming", () => {
  it("enforces auth/company boundaries, skips non-invokable agents, and warms agent-scoped runtime snapshots", async () => {
    const database = await startEmbeddedPostgresTestDatabase("agent-prewarm-route-");
    const db = createDb(database.connectionString);
    const warmCache = new WarmTurnPrepareCache();
    let activeActor: Express.Request["actor"] = { type: "none", source: "none" };
    const coordinator = new AgentPrewarmCoordinator({
      runner: (input) => runAgentPrewarmWork(db, { warmPrepareCache: warmCache }, input),
    });

    try {
      const companyA = randomUUID();
      const companyB = randomUUID();
      const userId = randomUUID();
      const activeAgent1 = randomUUID();
      const activeAgent2 = randomUUID();
      const activeAgent3 = randomUUID();
      const pausedAgent = randomUUID();
      const terminatedAgent = randomUUID();
      const foreignAgent = randomUUID();

      await db.insert(companies).values([
        { id: companyA, name: "Prewarm Co A", issuePrefix: "PWA" },
        { id: companyB, name: "Prewarm Co B", issuePrefix: "PWB" },
      ]);
      await db.insert(companyMemberships).values({
        companyId: companyA,
        principalType: "user",
        principalId: userId,
        membershipRole: "owner",
        status: "active",
      });
      await db.insert(agents).values([
        { id: activeAgent1, companyId: companyA, name: "Active 1", status: "idle", adapterType: "process", adapterConfig: {} },
        { id: activeAgent2, companyId: companyA, name: "Active 2", status: "idle", adapterType: "process", adapterConfig: {} },
        { id: activeAgent3, companyId: companyA, name: "Active 3", status: "idle", adapterType: "process", adapterConfig: {} },
        { id: pausedAgent, companyId: companyA, name: "Paused", status: "paused", adapterType: "process", adapterConfig: {} },
        { id: terminatedAgent, companyId: companyA, name: "Terminated", status: "terminated", adapterType: "process", adapterConfig: {} },
        { id: foreignAgent, companyId: companyB, name: "Foreign", status: "idle", adapterType: "process", adapterConfig: {} },
      ]);
      await agentIdentityService(db).ensureAgentIdentity(companyA, activeAgent1);

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = activeActor;
        next();
      });
      app.use("/api", agentRoutes(db, { agentPrewarmCoordinator: coordinator }));
      app.use(errorHandler);

      // 401 when unauthenticated
      activeActor = { type: "none", source: "none" };
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ source: "composer" })).status).toBe(401);

      // 403 when called by an agent actor
      activeActor = {
        type: "agent",
        agentId: activeAgent1,
        companyId: companyA,
        source: "agent_key",
      };
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ source: "composer" })).status).toBe(403);

      // 403 when called by a board user without agent:wake permission
      activeActor = {
        type: "board",
        userId: randomUUID(),
        companyIds: [companyA],
        isInstanceAdmin: false,
        source: "session",
      };
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ source: "composer" })).status).toBe(403);

      // Board member in companyA with owner membership
      activeActor = {
        type: "board",
        userId,
        companyIds: [companyA],
        isInstanceAdmin: false,
        source: "session",
      };

      // 404 for foreign company agent and unknown agent
      expect((await request(app).post(`/api/agents/${foreignAgent}/prewarm`).send({ source: "composer" })).status).toBe(404);
      expect((await request(app).post(`/api/agents/${randomUUID()}/prewarm`).send({ source: "composer" })).status).toBe(404);

      // 400 for malformed payload
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ source: "bogus" })).status).toBe(400);
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ previousAgentId: "not-a-uuid" })).status).toBe(400);
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ projectId: "not-a-uuid" })).status).toBe(400);
      expect(
        (
          await request(app)
            .post(`/api/agents/${activeAgent1}/prewarm`)
            .send({ mentionedSkillKeys: Array.from({ length: 21 }, (_, idx) => `skill-${idx}`) })
        ).status,
      ).toBe(400);

      // 404 for unknown or foreign-company projectId (fail-closed)
      const foreignProjectId = randomUUID();
      await db.insert(projects).values({ id: foreignProjectId, companyId: companyB, name: "Foreign Proj" });
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ projectId: foreignProjectId })).status).toBe(404);
      expect((await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ projectId: randomUUID() })).status).toBe(404);

      // Paused & terminated agents return 202 skipped with 0 background work
      const pausedRes = await request(app).post(`/api/agents/${pausedAgent}/prewarm`).send({ source: "composer" });
      expect(pausedRes.status).toBe(202);
      expect(pausedRes.body).toEqual({ status: "skipped", agentId: pausedAgent, reason: "agent_not_invokable" });

      const termRes = await request(app).post(`/api/agents/${terminatedAgent}/prewarm`).send({ source: "onboarding" });
      expect(termRes.status).toBe(202);
      expect(termRes.body).toEqual({ status: "skipped", agentId: terminatedAgent, reason: "agent_not_invokable" });

      // Happy path: returns 202 started immediately and warms WarmTurnPrepareCache agent snapshot
      const startRes = await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ source: "composer" });
      expect(startRes.status).toBe(202);
      expect(startRes.body).toMatchObject({ status: "started", agentId: activeAgent1 });

      await coordinator.getPendingPromise(companyA, userId, activeAgent1);
      expect(warmCache.hasAgent(companyA, activeAgent1)).toBe(true);

      // A brand-new issue assigned to the prewarmed agent hits the agent-scoped runtime snapshot immediately
      const newIssueId = randomUUID();
      await db.insert(issues).values({
        id: newIssueId,
        companyId: companyA,
        title: "First message after composer open",
        status: "todo",
        assigneeAgentId: activeAgent1,
        workMode: "standard",
        originKind: "manual",
      });
      const resolvedSettings = await instanceSettingsService(db).get();
      const selectedEnvId = resolvedSettings.defaultEnvironmentId ?? null;
      const selectedEnv = selectedEnvId ? await environmentService(db).getById(selectedEnvId) : null;
      const trustPreset = {
        kind: "standard" as const,
        preset: DEFAULT_TRUST_PRESET,
        boundary: null,
        sourcePresets: {},
      };
      const firstTurnInputDigest = computeWarmTurnPrepareInputDigest({
        responsibleUserId: userId,
        selectedEnvironmentId: selectedEnvId,
        selectedEnvironmentForConfig: selectedEnv,
        aiBinding: undefined,
        sourceWorkspaceConfig: {},
        trustPreset,
        useIsolatedTaskDirectory: false,
        explicitTaskDirectory: false,
        requestedExecutionWorkspaceMode: "shared_workspace",
        projectEnv: null,
        routineId: null,
        routineEnv: null,
      });
      const firstTurnHit = await warmCache.getValidatedDetailed(
        db,
        { companyId: companyA, agentId: activeAgent1, issueId: newIssueId },
        firstTurnInputDigest,
        {
          selectedEnvironmentId: selectedEnvId,
          agentKey: {
            companyId: companyA,
            agentId: activeAgent1,
            actingUserId: userId,
            adapterType: "process",
            workspacePolicyScope: computeWarmTurnWorkspacePolicyScope({
              projectId: null,
              selectedEnvironmentId: selectedEnvId,
              trustPreset,
              requestedExecutionWorkspaceMode: "shared_workspace",
              useIsolatedTaskDirectory: false,
              explicitTaskDirectory: false,
              routineId: null,
            }),
          },
        },
      );
      expect(firstTurnHit).toMatchObject({ hit: true, scope: "agent" });

      // Prewarming with a company-scoped projectId hits scope: "agent" on a brand-new issue created in that project
      const companyProjectId = randomUUID();
      await db.insert(projects).values({ id: companyProjectId, companyId: companyA, name: "Prewarm Project A" });
      const projectPrewarmRes = await request(app)
        .post(`/api/agents/${activeAgent1}/prewarm`)
        .send({ source: "composer", projectId: companyProjectId });
      expect(projectPrewarmRes.status).toBe(202);
      expect(projectPrewarmRes.body).toMatchObject({ status: "started", agentId: activeAgent1 });
      await coordinator.getPendingPromise(companyA, userId, activeAgent1);

      const projectIssueId = randomUUID();
      await db.insert(issues).values({
        id: projectIssueId,
        companyId: companyA,
        projectId: companyProjectId,
        title: "First message inside project",
        status: "todo",
        assigneeAgentId: activeAgent1,
        workMode: "standard",
        originKind: "manual",
      });
      const projectTurnHit = await warmCache.getValidatedDetailed(
        db,
        { companyId: companyA, agentId: activeAgent1, issueId: projectIssueId },
        firstTurnInputDigest,
        {
          selectedEnvironmentId: selectedEnvId,
          agentKey: {
            companyId: companyA,
            agentId: activeAgent1,
            actingUserId: userId,
            adapterType: "process",
            workspacePolicyScope: computeWarmTurnWorkspacePolicyScope({
              projectId: companyProjectId,
              selectedEnvironmentId: selectedEnvId,
              trustPreset,
              requestedExecutionWorkspaceMode: "shared_workspace",
              useIsolatedTaskDirectory: false,
              explicitTaskDirectory: false,
              routineId: null,
            }),
          },
        },
      );
      expect(projectTurnHit).toMatchObject({ hit: true, scope: "agent" });

      // Debounced within 60s
      const debouncedRes = await request(app).post(`/api/agents/${activeAgent1}/prewarm`).send({ source: "composer" });
      expect(debouncedRes.status).toBe(202);
      expect(debouncedRes.body).toMatchObject({ status: "debounced", agentId: activeAgent1 });

      // Agent-switch cancel via previousAgentId
      const swapRes = await request(app)
        .post(`/api/agents/${activeAgent2}/prewarm`)
        .send({ source: "composer", previousAgentId: activeAgent1 });
      expect(swapRes.status).toBe(202);
      expect(swapRes.body).toMatchObject({
        status: "started",
        agentId: activeAgent2,
        cancelledPreviousAgentId: activeAgent1,
      });
      await coordinator.getPendingPromise(companyA, userId, activeAgent2);

      // Cap of 2: start activeAgent3 (now 2 active: a2, a3), then a4 evicts a2
      const activeAgent4 = randomUUID();
      await db.insert(agents).values({
        id: activeAgent4,
        companyId: companyA,
        name: "Active 4",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
      });
      const thirdRes = await request(app).post(`/api/agents/${activeAgent3}/prewarm`).send({});
      expect(thirdRes.status).toBe(202);
      expect(thirdRes.body.status).toBe("started");
      await coordinator.getPendingPromise(companyA, userId, activeAgent3);

      const fourthRes = await request(app).post(`/api/agents/${activeAgent4}/prewarm`).send({ source: "composer" });
      expect(fourthRes.status).toBe(202);
      expect(fourthRes.body).toMatchObject({
        status: "started",
        agentId: activeAgent4,
        evictedAgentId: activeAgent2,
      });
      await coordinator.getPendingPromise(companyA, userId, activeAgent4);

      // Switching from activeAgent4 to a paused agent still cancels activeAgent4
      const skipSwitchRes = await request(app)
        .post(`/api/agents/${pausedAgent}/prewarm`)
        .send({ source: "composer", previousAgentId: activeAgent4 });
      expect(skipSwitchRes.status).toBe(202);
      expect(skipSwitchRes.body).toEqual({
        status: "skipped",
        agentId: pausedAgent,
        reason: "agent_not_invokable",
        cancelledPreviousAgentId: activeAgent4,
      });
    } finally {
      coordinator.dispose();
      await database.cleanup();
    }
  }, 45_000);

  it("wakes a suspended reuse_by_environment plugin lease or probes when none exists", async () => {
    const database = await startEmbeddedPostgresTestDatabase("agent-prewarm-env-");
    const db = createDb(database.connectionString);
    const warmCache = new WarmTurnPrepareCache();

    try {
      const companyId = randomUUID();
      const userId = randomUUID();
      const envWithLeaseId = randomUUID();
      const envWithoutLeaseId = randomUUID();
      const agentWithLeaseId = randomUUID();
      const agentWithoutLeaseId = randomUUID();

      await db.insert(companies).values({
        id: companyId,
        name: "Prewarm Env Co",
        issuePrefix: "PWE",
      });
      await db.insert(environments).values([
        {
          id: envWithLeaseId,
          name: "Unikraft Sandbox",
          driver: "plugin",
          status: "active",
          config: { pluginKey: "paperclip.unikraft", driverKey: "unikraft-sandbox" },
        },
        {
          id: envWithoutLeaseId,
          name: "Unikraft Computer",
          driver: "plugin",
          status: "active",
          config: { pluginKey: "paperclip.unikraft", driverKey: "unikraft-computer" },
        },
      ]);
      await db.insert(agents).values([
        {
          id: agentWithLeaseId,
          companyId,
          name: "Sandbox Agent",
          status: "idle",
          adapterType: "process",
          adapterConfig: {},
          defaultEnvironmentId: envWithLeaseId,
        },
        {
          id: agentWithoutLeaseId,
          companyId,
          name: "Computer Agent",
          status: "idle",
          adapterType: "process",
          adapterConfig: {},
          defaultEnvironmentId: envWithoutLeaseId,
        },
      ]);
      await db.insert(environmentLeases).values([
        {
          companyId,
          environmentId: envWithLeaseId,
          leasePolicy: "reuse_by_environment",
          status: "retained",
          providerLeaseId: "uk-vm-123",
          metadata: { agentId: agentWithLeaseId, region: "fra0" },
          lastUsedAt: new Date(),
        },
        {
          // Active lease belonging to another agent must never be touched by agentWithoutLeaseId
          companyId,
          environmentId: envWithoutLeaseId,
          leasePolicy: "reuse_by_environment",
          status: "active",
          providerLeaseId: "uk-vm-other-active",
          metadata: { agentId: agentWithLeaseId, region: "fra0" },
          lastUsedAt: new Date(),
        },
      ]);

      const resumeMock = vi.fn(async () => ({ providerLeaseId: "uk-vm-123", metadata: { agentId: agentWithLeaseId, region: "fra0" } }) as never);
      const probeMock = vi.fn(async () => ({}) as never);
      const describeMock = vi.fn(async () => ({ kind: "describe" }) as never);
      const workerManager = {} as PluginWorkerManager;
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, companyId, name: "Prewarm Env Project" });

      await runAgentPrewarmWork(
        db,
        {
          warmPrepareCache: warmCache,
          pluginWorkerManager: workerManager,
          resumePluginEnvironmentLease: resumeMock,
          probePluginEnvironmentDriver: probeMock,
          describePluginEnvironmentTaskForPrewarm: describeMock,
        },
        {
          companyId,
          userId,
          agentId: agentWithLeaseId,
          source: "composer",
          projectId,
          mentionedSkillKeys: [],
          signal: new AbortController().signal,
        },
      );

      expect(resumeMock).toHaveBeenCalledTimes(1);
      expect(resumeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId,
          environmentId: envWithLeaseId,
          providerLeaseId: "uk-vm-123",
        }),
      );
      expect(describeMock).toHaveBeenCalledTimes(1);
      expect(describeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId,
          agentId: agentWithLeaseId,
          environmentId: envWithLeaseId,
          projectId,
          providerLeaseId: "uk-vm-123",
        }),
      );
      expect(probeMock).not.toHaveBeenCalled();

      await runAgentPrewarmWork(
        db,
        {
          warmPrepareCache: warmCache,
          pluginWorkerManager: workerManager,
          resumePluginEnvironmentLease: resumeMock,
          probePluginEnvironmentDriver: probeMock,
          describePluginEnvironmentTaskForPrewarm: describeMock,
        },
        {
          companyId,
          userId,
          agentId: agentWithoutLeaseId,
          source: "onboarding",
          projectId: null,
          mentionedSkillKeys: [],
          signal: new AbortController().signal,
        },
      );

      expect(probeMock).toHaveBeenCalledTimes(1);
      expect(probeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId,
          environmentId: envWithoutLeaseId,
        }),
      );
      expect(describeMock).toHaveBeenCalledTimes(1);
    } finally {
      await database.cleanup();
    }
  }, 45_000);

  it("warms independent per-user snapshots and performs zero AI credential/DB writes on AI-bound agents", async () => {
    const database = await startEmbeddedPostgresTestDatabase("agent-prewarm-multiuser-");
    const db = createDb(database.connectionString);
    const warmCache = new WarmTurnPrepareCache();

    try {
      const companyId = randomUUID();
      const userA = randomUUID();
      const userB = randomUUID();
      const aiBoundAgentId = randomUUID();
      const unprovisionedAgentId = randomUUID();

      await db.insert(companies).values({
        id: companyId,
        name: "Prewarm MultiUser Co",
        issuePrefix: "PWM",
      });
      await db.insert(agents).values([
        {
          id: aiBoundAgentId,
          companyId,
          name: "AI Bound Agent",
          status: "idle",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {
            aiConnection: {
              mode: "responsible_user",
              provider: "openai",
              method: "api_key",
            },
          },
        },
        {
          id: unprovisionedAgentId,
          companyId,
          name: "Unprovisioned Agent",
          status: "idle",
          adapterType: "process",
          adapterConfig: {},
        },
      ]);
      await agentIdentityService(db).ensureAgentIdentity(companyId, aiBoundAgentId);

      const resolvedSettings = await instanceSettingsService(db).get();
      const selectedEnvId = resolvedSettings.defaultEnvironmentId ?? null;
      const trustPreset = {
        kind: "standard" as const,
        preset: DEFAULT_TRUST_PRESET,
        boundary: null,
        sourcePresets: {},
      };
      const workspacePolicyScope = computeWarmTurnWorkspacePolicyScope({
        projectId: null,
        selectedEnvironmentId: selectedEnvId,
        trustPreset,
        requestedExecutionWorkspaceMode: "shared_workspace",
        useIsolatedTaskDirectory: false,
        explicitTaskDirectory: false,
        routineId: null,
      });
      const userAKey = {
        companyId,
        agentId: aiBoundAgentId,
        actingUserId: userA,
        adapterType: "process",
        workspacePolicyScope,
      };
      const userBKey = {
        companyId,
        agentId: aiBoundAgentId,
        actingUserId: userB,
        adapterType: "process",
        workspacePolicyScope,
      };

      // User A prewarms the AI-bound agent (no AI connection configured in DB -> would throw/write intent if acquired)
      await runAgentPrewarmWork(
        db,
        { warmPrepareCache: warmCache },
        {
          companyId,
          userId: userA,
          agentId: aiBoundAgentId,
          source: "composer",
          projectId: null,
          mentionedSkillKeys: [],
          signal: new AbortController().signal,
        },
      );
      expect(warmCache.hasAgentSnapshot(userAKey)).toBe(true);
      expect(warmCache.hasAgentSnapshot(userBKey)).toBe(false);

      // User B prewarms the same agent and must NOT be skipped due to User A's snapshot
      await runAgentPrewarmWork(
        db,
        { warmPrepareCache: warmCache },
        {
          companyId,
          userId: userB,
          agentId: aiBoundAgentId,
          source: "composer",
          projectId: null,
          mentionedSkillKeys: [],
          signal: new AbortController().signal,
        },
      );
      expect(warmCache.hasAgentSnapshot(userAKey)).toBe(true);
      expect(warmCache.hasAgentSnapshot(userBKey)).toBe(true);

      // Prewarming an unprovisioned agent never creates permanent identity keys
      await runAgentPrewarmWork(
        db,
        { warmPrepareCache: warmCache },
        {
          companyId,
          userId: userA,
          agentId: unprovisionedAgentId,
          source: "composer",
          projectId: null,
          mentionedSkillKeys: [],
          signal: new AbortController().signal,
        },
      );
      expect(await db.select().from(agentIdentityKeys)).toHaveLength(1);
      expect(warmCache.hasAgent(companyId, unprovisionedAgentId)).toBe(false);

      // Pre-materializing a cold @-mentioned company skill passes companyId on the agent actor and materializes its bundle
      const createdSkill = await companySkillService(db).createLocalSkill(companyId, {
        name: "Deploy Checklist",
        slug: "deploy-checklist",
        markdown: "# Deploy Checklist\nRun checks before deploy.",
      });
      const materializeSpy = vi.fn(async () => ({}) as never);
      await runAgentPrewarmWork(
        db,
        { warmPrepareCache: warmCache, materializeSkillAsset: materializeSpy },
        {
          companyId,
          userId: userA,
          agentId: aiBoundAgentId,
          source: "composer",
          projectId: null,
          mentionedSkillKeys: [createdSkill.key],
          signal: new AbortController().signal,
        },
      );
      expect(materializeSpy).toHaveBeenCalledTimes(1);

      // Zero DB side-effects (no runs, no issues, no connection intent deliveries)
      expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
      expect(await db.select().from(issues)).toHaveLength(0);
      expect(await db.select().from(connectionIntentDeliveries)).toHaveLength(0);
    } finally {
      await database.cleanup();
    }
  }, 45_000);

  it("supports memory_only to full mode upgrades without downgrading and exposes auth-gated GET /api/companies/:companyId/prewarm-stats", async () => {
    const database = await startEmbeddedPostgresTestDatabase("agent-prewarm-stats-");
    try {
      const db = createDb(database.connectionString);
      const companyId = randomUUID();
      const otherCompanyId = randomUUID();
      const agentId = randomUUID();
      const userId = randomUUID();
      await db.insert(companies).values([
        { id: companyId, name: "Stats Co", issuePrefix: "STC" },
        { id: otherCompanyId, name: "Other Co", issuePrefix: "OTC" },
      ]);
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "owner",
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Prewarm Mode Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: { command: "echo hi" },
      });

      const modesSeen: string[] = [];
      let nowMs = 1_000_000;
      const coordinator = new AgentPrewarmCoordinator({
        now: () => nowMs,
        runner: async (input) => {
          modesSeen.push(input.mode ?? "full");
        },
      });

      const first = coordinator.request({
        companyId,
        userId,
        agentId,
        source: "composer",
        mode: "memory_only",
      });
      expect(first.status).toBe("started");
      await Promise.resolve();
      await Promise.resolve();

      const upgraded = coordinator.request({
        companyId,
        userId,
        agentId,
        source: "composer",
        mode: "full",
      });
      expect(upgraded.status).toBe("started");
      await Promise.resolve();
      await Promise.resolve();

      const downgrade = coordinator.request({
        companyId,
        userId,
        agentId,
        source: "composer",
        mode: "memory_only",
      });
      expect(downgrade.status).toBe("debounced");
      expect(modesSeen).toEqual(["memory_only", "full"]);

      const buildApp = (actor: Record<string, unknown>) => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          (req as unknown as { actor: Record<string, unknown> }).actor = actor;
          next();
        });
        app.use("/api", agentRoutes(db, { agentPrewarmCoordinator: coordinator }));
        app.use(errorHandler);
        return app;
      };

      const unauthApp = buildApp({ type: "none" });
      const unauthRes = await request(unauthApp).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(unauthRes.status).toBe(401);

      const agentActorApp = buildApp({ type: "agent", agentId, companyId });
      const agentRes = await request(agentActorApp).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(agentRes.status).toBe(403);

      const wrongCompanyApp = buildApp({
        type: "board",
        userId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [otherCompanyId],
      });
      const wrongCoRes = await request(wrongCompanyApp).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(wrongCoRes.status).toBe(403);

      const boardApp = buildApp({
        type: "board",
        userId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });
      const okRes = await request(boardApp).get(`/api/companies/${companyId}/prewarm-stats`);
      expect(okRes.status).toBe(200);
      expect(okRes.body).toMatchObject({
        companyId,
        activeStandbyCount: 0,
        standbyAcquired: 0,
        standbyClaimed: 0,
        hitRate: 0,
        config: {
          standbyEnabled: true,
          standbyTtlMs: 90_000,
          maxPerUser: 2,
        },
      });

      const prewarmModeRes = await request(boardApp)
        .post(`/api/agents/${agentId}/prewarm`)
        .send({ source: "composer", mode: "memory_only" });
      expect(prewarmModeRes.status).toBe(202);
    } finally {
      await database.cleanup();
    }
  }, 45_000);
});
