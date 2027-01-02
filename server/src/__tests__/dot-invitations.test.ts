import { logActivity } from "../services/activity-log.js";
vi.mock("../services/activity-log.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/activity-log.js")>();
  return { ...actual, logActivity: vi.fn(actual.logActivity) };
});
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { inUuidArray } from "../database-id-filter.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createDb, agents, approvals, principalPermissionGrants, authUsers, companies, companyMemberships, dotAgentBindings, museAgentBindings, dotRunnerAssignments, dotRunnerOperations, dotMailboxItems, activityLog, environments, heartbeatRuns, issues, nativeRunFinalizations, mcpEventSubscriptions, mcpOauthClients, mcpOauthGrants, plugins, builtInManagedResources } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { dotInvitationService } from "../services/dot-invitations.js";
import { agentService } from "../services/agents.js";
import { museInvitationService } from "../services/muse-invitations.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { dotRunnerRoutes } from "../routes/dot-runner.js";
import { claudeDuetRoutes } from "../routes/claude-duet.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { initializeAdapterSettings } from "../services/adapter-settings.js";
import { resolveNewAgentRunnerForCompany, resolveExternalRunnerEnvironmentId } from "../services/agent-runner-selection.js";
import { HttpError } from "../errors.js";
import { assertNoExternalOverlap, withExternalAdmissionGuard } from "../modules/external-agents/admission.js";
let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let root: string;
beforeAll(async () => {
  temporary = await startEmbeddedPostgresTestDatabase("dot-invitations-");
  db = createDb(temporary.connectionString);
  root = await mkdtemp(join(tmpdir(), "dot-invite-home-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
  await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: true, enablePublicMcp: true });
}, 120000);
afterAll(async () => { await temporary?.cleanup(); if (root) await rm(root, { recursive: true, force: true }); vi.unstubAllEnvs(); });
async function fixture(requireApproval = false) {
  const userId = randomUUID();
  await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
  const [company] = await db.insert(companies).values({ name: "Dot invitation", issuePrefix: "DI" + randomBytes(3).toString("hex"), requireBoardApprovalForNewAgents: requireApproval }).returning();
  await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
  await db.insert(principalPermissionGrants).values({ companyId: company!.id, principalType: "user", principalId: userId, permissionKey: "agents:create" });
  return { userId, companyId: company!.id };
}
it.each(["openai_dot", "grok_bot", "muse", "claude_duet"] as const)("invites %s into the managed sandbox when the default computer cannot run it", async provider => {
  const f = await fixture();
  const pluginKey = `test-computer-${randomUUID()}`;
  await db.insert(plugins).values({ pluginKey, packageName: pluginKey, version: "1.0.0", status: "ready",
    manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [
      { driverKey: "computer", supportsTasks: true, supportedAdapters: ["codex_local"] },
    ] } as never });
  const [computer] = await db.insert(environments).values({ name: `Default invitation computer ${provider}`, driver: "plugin", status: "active",
    config: { pluginKey, driverKey: "computer", driverConfig: {} } }).returning();
  const [sandbox] = await db.insert(environments).values({ name: `Managed invitation sandbox ${provider}`, driver: "sandbox", status: "archived",
    metadata: { managedByPaperclip: true } }).returning();
  const settings = instanceSettingsService(db);
  const prior = (await settings.get()).defaultEnvironmentId;
  await settings.update({ defaultEnvironmentId: computer!.id });
  const flags = (await settings.get()).experimental;
  await settings.updateExperimental({ enableGrokBot: true, enableClaudeDuet: true, enableMuse: true, enableNativeRunner: true });
  const invite = provider === "muse"
    ? () => museInvitationService(db).create(f.companyId, f.userId, { name: "Muse", role: "general" })
    : () => dotInvitationService(db, provider).create(f.companyId, f.userId);
  try {
    await expect(invite()).rejects.toThrow("does not support the selected harness");
    await db.update(environments).set({ status: "active" }).where(eq(environments.id, sandbox!.id));
    const invited = await invite();
    const resumed = await invite();
    const [agent] = await db.select().from(agents).where(eq(agents.companyId, f.companyId));
    expect(agent).toMatchObject({ id: invited.agent.id, defaultEnvironmentId: sandbox!.id });
    expect(resumed.agent.id).toBe(invited.agent.id);
    expect((await settings.get()).defaultEnvironmentId).toBe(computer!.id);
  } finally {
    await settings.update({ defaultEnvironmentId: prior });
    await settings.updateExperimental({ enableGrokBot: flags.enableGrokBot, enableClaudeDuet: flags.enableClaudeDuet, enableMuse: flags.enableMuse, enableNativeRunner: flags.enableNativeRunner });
    await db.delete(environments).where(eq(environments.id, computer!.id));
    await db.delete(environments).where(eq(environments.id, sandbox!.id));
    await db.delete(plugins).where(eq(plugins.pluginKey, pluginKey));
  }
});

it("prefers the configured managed plugin over an inherited fleet sandbox for supported new agents", async () => {
  const { companyId } = await fixture();
  const pluginKey = "example.invitation-computer";
  const driverKey = "sandbox-tasks";
  await db.insert(plugins).values({ pluginKey, packageName: pluginKey, version: "1.0.0", status: "ready",
    manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [
      { driverKey, supportsTasks: true, supportedAdapters: ["codex_local", "openai_dot", "grok_bot", "muse"] },
    ] } as never });
  const [preferred] = await db.insert(environments).values({ name: "Current invitation sandbox", driver: "plugin", status: "active",
    config: { pluginKey, driverKey, driverConfig: {} },
    metadata: { managedByPaperclip: true, managedPluginEnvironment: `${pluginKey}:${driverKey}` } }).returning();
  const [legacy] = await db.insert(environments).values({ name: "Existing fleet sandbox", driver: "sandbox", status: "active",
    metadata: { managedByPaperclip: true } }).returning();
  const [explicitComputer] = await db.insert(environments).values({ name: "Explicit invitation computer", driver: "plugin", status: "active",
    config: { pluginKey, driverKey, driverConfig: {} } }).returning();
  const settings = instanceSettingsService(db);
  const previousDefault = (await settings.get()).defaultEnvironmentId;
  const previousManagedConfig = process.env.PAPERCLIP_MANAGED_CONFIG;
  vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", JSON.stringify({
    v: 1, mode: "cloud", catalogVersion: "test", features: {}, plugins: { autoInstall: [] },
    environments: [{ name: preferred!.name, driver: "plugin", pluginKey, driverKey, driverConfig: {}, instanceDefault: true }],
  }));
  try {
    await initializeAdapterSettings(db);
    await settings.update({ defaultEnvironmentId: legacy!.id });
    for (const provider of ["openai_dot", "grok_bot", "muse"] as const) {
      expect(await resolveExternalRunnerEnvironmentId(db, companyId, provider)).toBe(preferred!.id);
      expect(await resolveNewAgentRunnerForCompany(db, companyId, {
        adapterType: "paperclip_runner", adapterConfig: { provider },
      })).toMatchObject({ defaultEnvironmentId: preferred!.id });
    }
    const config = { adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } };
    expect(await resolveNewAgentRunnerForCompany(db, companyId, config)).toMatchObject({ defaultEnvironmentId: preferred!.id });
    const explicit = await resolveNewAgentRunnerForCompany(db, companyId, { ...config, defaultEnvironmentId: legacy!.id });
    expect(explicit.defaultEnvironmentId).toBeUndefined();
    expect((await settings.get()).defaultEnvironmentId).toBe(legacy!.id);
    await db.update(environments).set({ status: "archived" }).where(eq(environments.id, preferred!.id));
    expect(await resolveExternalRunnerEnvironmentId(db, companyId, "openai_dot")).toBeUndefined();
    await db.update(environments).set({ status: "active" }).where(eq(environments.id, preferred!.id));
    await settings.update({ defaultEnvironmentId: explicitComputer!.id });
    expect(await resolveExternalRunnerEnvironmentId(db, companyId, "openai_dot")).toBeUndefined();
  } finally {
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", previousManagedConfig);
    await settings.update({ defaultEnvironmentId: previousDefault });
    await db.delete(environments).where(eq(environments.id, preferred!.id));
    await db.delete(environments).where(eq(environments.id, legacy!.id));
    await db.delete(environments).where(eq(environments.id, explicitComputer!.id));
    await db.delete(plugins).where(eq(plugins.pluginKey, pluginKey));
  }
});

it("selects a company-accessible managed runner with one candidate query", async () => {
  const { companyId } = await fixture();
  const foreignCompany = await fixture();
  const pluginKey = `example.runner-${randomUUID()}`;
  const drivers = ["foreign", "unsigned", "unsupported", "preferred", "later"];
  const entries = drivers.map(driverKey => ({ name: `Runner ${driverKey} ${pluginKey}`, driver: "plugin" as const,
    pluginKey, driverKey, driverConfig: {}, instanceDefault: driverKey === "foreign" }));
  await db.insert(plugins).values({ pluginKey, packageName: pluginKey, version: "1.0.0", status: "ready",
    manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: drivers.map(driverKey => ({
      driverKey, supportsTasks: true, supportedAdapters: ["unsigned", "unsupported"].includes(driverKey) ? ["codex_local"] : ["openai_dot"],
    })) } as never });
  const candidates = await db.insert(environments).values(entries.map(({ name, driver, driverKey, driverConfig }) => ({
    name, driver, status: "active", config: { pluginKey, driverKey, driverConfig },
    metadata: { managedByPaperclip: true, managedPluginEnvironment: `${pluginKey}:${driverKey}` },
  }))).returning();
  const [foreign, , , preferred] = candidates;
  const [foreignBinding] = await db.insert(builtInManagedResources).values({ companyId: foreignCompany.companyId,
    resourceKind: "environment", resourceId: foreign!.id, resourceKey: "runner", bundleKey: "test", stockVersion: "1", stockHash: "fixture" }).returning();
  const previousManagedConfig = process.env.PAPERCLIP_MANAGED_CONFIG;
  vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", JSON.stringify({ v: 1, mode: "cloud", catalogVersion: "test", features: {},
    plugins: { autoInstall: [] }, environments: entries }));
  const meteredDb = createDb(temporary.connectionString);
  const meter = meterDatabaseStatements(meteredDb, temporary.connectionString);
  try {
    meter.startLog();
    expect(await resolveExternalRunnerEnvironmentId(meteredDb, companyId, "openai_dot")).toBe(preferred!.id);
    const queries = meter.stopLog().filter(statement => /"(?:environments|plugins|built_in_managed_resources)"/.test(statement.sql));
    expect(queries).toHaveLength(1);
  } finally {
    meter.uninstall();
    await meteredDb.$client.end();
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", previousManagedConfig);
    await db.delete(builtInManagedResources).where(eq(builtInManagedResources.id, foreignBinding!.id));
    await db.delete(environments).where(inUuidArray(environments.id, candidates.map(candidate => candidate.id)));
    await db.delete(plugins).where(eq(plugins.pluginKey, pluginKey));
  }
});

it("lets the next Dot run through admission after fencing the terminal assignment", async () => {
  const { companyId, userId } = await fixture();
  const [agent] = await db.insert(agents).values({ companyId, name: "Dot", adapterType: "paperclip_runner",
    status: "idle", adapterConfig: { provider: "openai_dot" } }).returning();
  const [binding] = await db.insert(dotAgentBindings).values({ companyId, agentId: agent.id, operatorId: userId,
    providerKind: "openai_dot", status: "ready" }).returning();
  const [issue] = await db.insert(issues).values({ companyId, title: "Read assigned tasks", assigneeAgentId: agent.id }).returning();
  const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, issueId: issue.id, nativeIssueId: issue.id,
    status: "running", runtimeMode: "native", driverKind: "openai_dot_mcp" }).returning();
  const [assignment] = await db.insert(dotRunnerAssignments).values({ companyId, agentId: agent.id, bindingId: binding.id,
    bindingGeneration: binding.generation, runId: run.id, normalizedSessionId: randomUUID(), turnId: randomUUID(),
    controllerGeneration: 1, catalogDigest: "synthetic", status: "accepted", projection: {},
    acceptBy: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 60_000) }).returning();
  await db.insert(nativeRunFinalizations).values({ companyId, issueId: issue.id, runId: run.id, phase: "retryable_failure" });
  const admit = () => db.transaction(tx => withExternalAdmissionGuard(tx, companyId, agent.id,
    () => assertNoExternalOverlap(tx, companyId, agent.id)));

  await expect(admit()).rejects.toThrow("Reconcile the exact assignment");
  await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, run.id));
  await expect(admit()).rejects.toThrow("Reconcile the exact assignment");
  await db.update(nativeRunFinalizations).set({ phase: "terminal_failure" }).where(eq(nativeRunFinalizations.runId, run.id));
  await expect(admit()).resolves.toBeUndefined();
  await expect(admit()).resolves.toBeUndefined();
  const [closed] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id));
  expect(closed.status).toBe("fenced");
  const fences = await db.select().from(dotMailboxItems).where(eq(dotMailboxItems.assignmentId, assignment.id));
  expect(fences).toMatchObject([{ kind: "authority_revoked", references: { runId: run.id, externalStopConfirmed: false } }]);
});
it.each(["openai_dot", "grok_bot"] as const)("pairs %s with a single pooled connection", async provider => {
  const f = await fixture();
  await instanceSettingsService(db).updateExperimental({ enableGrokBot: true, enableNativeRunner: true });
  const [agent] = await db.insert(agents).values({ companyId: f.companyId, name: "External agent", adapterType: "paperclip_runner",
    status: "active", adapterConfig: { provider } }).returning();
  const clientId = randomUUID();
  await db.insert(mcpOauthClients).values({ id: clientId, name: "External agent", redirectUris: ["https://example.test/callback"] });
  const [grant] = await db.insert(mcpOauthGrants).values({ companyId: f.companyId, userId: f.userId, clientId,
    resource: "https://example.test/mcp/runner", purpose: "agent",
    scopes: provider === "grok_bot" ? ["paperclip:agent", "offline_access"] : ["paperclip:agent"] }).returning();
  const pairing = await dotRunnerBroker(db).createPairing({ companyId: f.companyId, agentId: agent!.id, operatorId: f.userId, provider });
  const single = createDb(temporary.connectionString, { maxConnections: 1 });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      dotRunnerBroker(single).pair({ grant: grant!, actor: { type: "none" },
        company: { id: f.companyId, name: "Dot invitation", issuePrefix: "DI", status: "active" } }, pairing.pairingCode),
      new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Pairing did not finish with one connection")), 1000); }),
    ]);
    expect(result).toMatchObject({ companyId: f.companyId, agentId: agent!.id, bindingId: pairing.bindingId });
    const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, pairing.bindingId));
    expect(binding).toMatchObject({ status: "connected", grantId: grant!.id, pairingCodeHash: null });
  } finally {
    clearTimeout(deadline);
    await single.$client.end({ timeout: 1 });
    await instanceSettingsService(db).updateExperimental({ enableGrokBot: false, enableNativeRunner: false });
  }
});
it("atomically resumes one pending invite across retries and never persists a pairing secret", async () => {
  const f = await fixture();
  const service = dotInvitationService(db);
  const [a, b] = await Promise.all([service.create(f.companyId, f.userId), service.create(f.companyId, f.userId)]);
  expect(a.agent.id).toBe(b.agent.id);
  expect(a.agent.status).toBe("paused");
  expect((await db.select().from(agents).where(eq(agents.id, a.agent.id)))[0]!.lifecycleState).toBe("preparing");
  expect(await service.resume(f.companyId, f.userId)).toMatchObject({ agent: { id: a.agent.id } });
  expect(await service.resume(f.companyId, randomUUID())).toBeNull();
  expect(await db.select().from(agents).where(eq(agents.companyId, f.companyId))).toHaveLength(1);
  const code = await dotRunnerBroker(db).createPairing({ ...f, operatorId: f.userId, agentId: a.agent.id });
  const logs = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));
  expect(JSON.stringify(logs)).not.toContain(code.pairingCode);
  expect(JSON.stringify(await service.resume(f.companyId, f.userId))).not.toContain(code.pairingCode);
});
it.each(["openai_dot", "grok_bot", "muse", "claude_duet"] as const)(
  "reuses a saved %s invitation across tabs until teardown ends", async provider => {
    const f = await fixture();
    const other = await fixture();
    const settings = instanceSettingsService(db);
    const flags = await settings.getExperimental();
    await settings.updateExperimental({ enableGrokBot: true, enableMuse: true, enableClaudeDuet: true, enableNativeRunner: true });
    try {
      const service = provider === "muse" ? museInvitationService(db) : dotInvitationService(db, provider);
      const input = { name: "Pending agent", role: "general" as const };
      const create = () => service.create(f.companyId, f.userId, input);
      const invite = await create();
      const agentId = invite.agent.id;
      const activity = () => db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
        eq(activityLog.action, "agent.hire_created")));
      const companyAgents = () => db.select().from(agents).where(eq(agents.companyId, f.companyId));
      await db.update(agents).set({ visibility: "private", privacyOwnerUserId: other.userId }).where(eq(agents.id, agentId));
      expect(await service.resume(f.companyId, f.userId)).toBeNull();
      await db.update(agents).set({ visibility: "open", privacyOwnerUserId: null }).where(eq(agents.id, agentId));

      for (const lifecycleState of ["terminating", "cleaning_up"] as const) {
        await db.update(agents).set({ lifecycleState, status: "terminated" }).where(eq(agents.id, agentId));
        const [resumed, retried] = await Promise.all([service.resume(f.companyId, f.userId), create()]);
        expect(await companyAgents()).toHaveLength(1);
        expect(retried.agent.id).toBe(agentId);
        expect(resumed?.agent).toMatchObject({ id: agentId, status: "terminated" });
        expect(retried.binding).toBeNull();
        expect(await activity()).toHaveLength(1);
        expect(await service.resume(f.companyId, other.userId)).toBeNull();
        expect(await service.resume(other.companyId, f.userId)).toBeNull();
      }

      await db.update(agents).set({ visibility: "private", privacyOwnerUserId: other.userId }).where(eq(agents.id, agentId));
      expect(await service.resume(f.companyId, f.userId)).toBeNull();
      await db.update(agents).set({ visibility: "open", privacyOwnerUserId: null }).where(eq(agents.id, agentId));

      const readyBinding = { companyId: f.companyId, agentId, operatorId: f.userId, status: "ready" as const };
      if (provider === "muse") {
        await db.insert(museAgentBindings).values(readyBinding);
      } else {
        await db.insert(dotAgentBindings).values({ ...readyBinding, providerKind: provider });
      }
      expect(await service.resume(f.companyId, f.userId)).toMatchObject({ agent: { id: agentId }, binding: { status: "ready" } });
      expect((await create()).agent.id).toBe(agentId);
      expect(await activity()).toHaveLength(1);
      await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
      expect(await service.resume(f.companyId, f.userId)).toBeNull();
      if (provider === "muse") {
        await db.delete(museAgentBindings).where(eq(museAgentBindings.agentId, agentId));
      } else {
        await db.delete(dotAgentBindings).where(eq(dotAgentBindings.agentId, agentId));
      }

      for (const lifecycleState of ["rejected", "terminated"] as const) {
        await db.update(agents).set({ lifecycleState, status: "terminated" }).where(eq(agents.id, agentId));
        expect(await service.resume(f.companyId, f.userId)).toBeNull();
      }
      const replacement = await create();
      expect(replacement.agent.id).not.toBe(agentId);
      expect(await companyAgents()).toHaveLength(2);
      expect(await activity()).toHaveLength(2);
    } finally {
      await settings.updateExperimental({ enableGrokBot: flags.enableGrokBot, enableMuse: flags.enableMuse,
        enableClaudeDuet: flags.enableClaudeDuet, enableNativeRunner: flags.enableNativeRunner });
    }
  },
);

it("does not complete an invitation from mutable metadata once its agent is closing", async () => {
  const f = await fixture();
  const [closing] = await db.insert(agents).values({ companyId: f.companyId, name: "Closing agent",
    status: "terminated", lifecycleState: "cleaning_up", adapterType: "paperclip_runner",
    adapterConfig: { provider: "openai_dot" }, metadata: { dotInvitation: { operatorId: f.userId } },
    lifecycleOperation: { id: randomUUID(), responsibleUserId: f.userId, attempts: 0, hostComplete: false, completedPluginIds: [] } }).returning();
  const service = dotInvitationService(db);
  expect(await service.resume(f.companyId, f.userId)).toBeNull();
  expect((await service.create(f.companyId, f.userId)).agent.id).not.toBe(closing!.id);
});

it("reuses a committed hire when invitation completion must retry", async () => {
  const f = await fixture(true);
  const actual = await vi.importActual<typeof import("../services/activity-log.js")>("../services/activity-log.js");
  vi.mocked(logActivity).mockImplementation(async (...args) => {
    if (args[1].action === "agent.hire_created") {
      vi.mocked(logActivity).mockImplementation(actual.logActivity);
      throw new Error("Invitation audit unavailable");
    }
    return actual.logActivity(...args);
  });
  const service = dotInvitationService(db);
  await expect(service.create(f.companyId, f.userId)).rejects.toThrow("Invitation audit unavailable");
  const before = await db.select().from(agents).where(eq(agents.companyId, f.companyId));
  expect(before).toHaveLength(1);
  expect(await service.resume(f.companyId, f.userId)).toBeNull();
  const retried = await service.create(f.companyId, f.userId);
  expect(retried.agent.id).toBe(before[0]!.id);
  expect(await db.select().from(approvals).where(eq(approvals.companyId, f.companyId))).toHaveLength(1);
  expect(await db.select().from(agents).where(eq(agents.companyId, f.companyId))).toHaveLength(1);
});
it.each(["openai_dot", "claude_duet"] as const)("honors hiring approval before issuing a %s pairing capability", async provider => {
  const f = await fixture(true);
  const settings = instanceSettingsService(db);
  const initial = await settings.getExperimental();
  if (provider === "claude_duet") await settings.updateExperimental({ enableClaudeDuet: true, enableNativeRunner: true });
  try {
    const invitations = dotInvitationService(db, provider);
    const invite = await invitations.create(f.companyId, f.userId);
    expect(invite.agent.status).toBe("pending_approval");
    expect(invite.approvalId).toBeTruthy();
    const [approval] = await db.select().from(approvals).where(eq(approvals.id, invite.approvalId!));
    expect(approval).toMatchObject({ status: "pending", type: "hire_agent", payload: { agentId: invite.agent.id } });
    await expect(dotRunnerBroker(db).createPairing({ ...f, operatorId: f.userId, agentId: invite.agent.id, provider })).rejects.toThrow("approved");
    expect((await invitations.create(f.companyId, f.userId)).approvalId).toBe(invite.approvalId);
  } finally {
    if (provider === "claude_duet") await settings.updateExperimental({ enableClaudeDuet: initial.enableClaudeDuet, enableNativeRunner: initial.enableNativeRunner });
  }
});
it("replaces only the named pending capability and refuses to revoke a connected binding", async () => {
  const f = await fixture(); const broker = dotRunnerBroker(db);
  const invite = await dotInvitationService(db).create(f.companyId, f.userId);
  const input = { companyId: f.companyId, agentId: invite.agent.id, operatorId: f.userId };
  const first = await broker.createPairing(input);
  const second = await broker.createPairing({ ...input, replaceBindingId: first.bindingId });
  expect(second.bindingId).not.toBe(first.bindingId);
  const [old] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, first.bindingId));
  expect(old).toMatchObject({ status: "revoked", pairingCodeHash: null });
  await expect(broker.createPairing({ ...input, replaceBindingId: first.bindingId })).rejects.toThrow("changed");
  await db.update(dotAgentBindings).set({ status: "connected" }).where(eq(dotAgentBindings.id, second.bindingId));
  await expect(broker.createPairing({ ...input, replaceBindingId: second.bindingId })).rejects.toThrow("changed");
});
it("keeps invite routes company-scoped and denies viewers and agent actors", async () => {
  const f = await fixture();
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    const mode = req.headers["x-test-actor"];
    req.actor = mode === "agent" ? { type: "agent", agentId: randomUUID(), companyId: f.companyId }
      : { type: "board", source: "session", userId: f.userId, companyIds: [f.companyId],
        memberships: [{ companyId: f.companyId, membershipRole: mode === "viewer" ? "viewer" : "owner", status: "active" }] };
    next();
  });
  app.use(dotRunnerRoutes(db, "https://paperclip.example/mcp/runner"));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ error: error.message });
  });
  const path = `/companies/${f.companyId}/dot-invitations`;
  for (const actor of ["viewer", "agent"]) expect((await request(app).post(path).set("x-test-actor", actor).send({})).status).toBe(403);
  expect((await request(app).post(`/companies/${randomUUID()}/dot-invitations`).send({})).status).toBe(403);
  const result = await request(app).post(path).send({});
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.body.agent.id).toBeTruthy();
  expect((await request(app).get(path)).body.agent.id).toBe(result.body.agent.id);
  expect(await db.select().from(agents).where(and(eq(agents.companyId, f.companyId), eq(agents.lifecycleState, "preparing")))).toHaveLength(1);
});

it("keeps a replacement Dot binding when a stale Runtime page disconnects", async () => {
  const { companyId, userId } = await fixture();
  const other = randomUUID();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const actor = req.headers["x-test-actor"];
    req.actor = { type: "board", source: actor === "local" ? "local_implicit" : actor === "support" ? "cloud_tenant" : "session",
      supportSession: actor === "support", userId: actor === "other" ? other : userId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: actor === "viewer" ? "viewer" : "owner", status: "active" }] };
    next();
  });
  app.use(dotRunnerRoutes(db));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ error: error.message });
  });
  const api = request(app);
  const invited = await api.post(`/companies/${companyId}/dot-invitations`).send({}).expect(200);
  const path = `/companies/${companyId}/agents/${invited.body.agent.id}/dot-binding`;
  const original = await api.post(path).send({}).expect(201);
  const pending = (await api.get(path).expect(200)).body.binding;
  expect(pending).toMatchObject({ id: original.body.bindingId, status: "pairing", pairingOperatorId: userId });
  expect(pending).not.toHaveProperty("pairingCode");
  for (const actor of ["viewer", "other", "local", "support"]) {
    const state = (await api.get(path).set("x-test-actor", actor).expect(200)).body.binding;
    expect(state.id).toBe(original.body.bindingId);
    expect(state).not.toHaveProperty("pairingOperatorId");
  }
  const replacement = await api.post(path).send({ replaceBindingId: original.body.bindingId }).expect(201);
  await api.delete(path).query({ expectedBindingId: original.body.bindingId }).expect(409);
  expect((await api.get(path).expect(200)).body.binding).toMatchObject({ id: replacement.body.bindingId, status: "pairing" });
  await api.delete(path).query({ expectedBindingId: replacement.body.bindingId }).expect(204);
  expect((await api.get(path).expect(200)).body.binding).toBeNull();

  await api.post(path).send({}).expect(201);
  await api.delete(path).expect(204);
  expect((await api.get(path).expect(200)).body.binding).toBeNull();
});

it("limits Dot verification and subsequent chat pickup to the authenticated pairing operator", async () => {
  const { companyId, userId } = await fixture();
  const { userId: otherUserId } = await fixture();
  await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: otherUserId, membershipRole: "owner", status: "active" });
  const bindingId = randomUUID();
  const clientId = randomUUID();
  const now = new Date();
  const deadline = new Date(now.getTime() + 60_000);
  const [agent] = await db.insert(agents).values({ companyId, name: "Dot", adapterType: "paperclip_runner",
    status: "paused", lifecycleState: "verifying", adapterConfig: { provider: "openai_dot", dotBindingId: bindingId } }).returning();
  const resource = "https://paperclip.example/mcp/runner";
  await db.insert(mcpOauthClients).values({ id: clientId, name: "Dot QA", redirectUris: ["https://example.test/callback"] });
  const [grant] = await db.insert(mcpOauthGrants).values({ companyId, userId, clientId, resource,
    purpose: "agent", agentId: agent.id, scopes: ["paperclip:agent"] }).returning();
  const [binding] = await db.insert(dotAgentBindings).values({ id: bindingId, companyId, agentId: agent.id, operatorId: userId,
    providerKind: "openai_dot", status: "connected", grantId: grant.id }).returning();
  const app = express();
  app.use((req, _res, next) => {
    const actor = req.headers["x-test-actor"];
    req.actor = { type: "board", source: actor === "local" ? "local_implicit" : actor === "support" ? "cloud_tenant" : "session",
      supportSession: actor === "support",
      userId: actor === "anonymous" ? undefined : actor === "other" ? otherUserId : userId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: actor === "viewer" ? "viewer" : "owner", status: "active" }] };
    next();
  });
  app.use(dotRunnerRoutes(db, resource));
  const read = async (actor = "operator") => (await request(app)
    .get(`/companies/${companyId}/agents/${agent.id}/dot-binding`).set("x-test-actor", actor).expect(200)).body.binding;
  const verifying = await read();
  expect(verifying).not.toHaveProperty("pairingOperatorId");
  await db.update(mcpOauthGrants).set({ revokedAt: now }).where(eq(mcpOauthGrants.id, grant.id));
  expect(await read()).toMatchObject({ connected: true, setupVerification: "reconnect" });
  expect((await read("other")).setupVerification).toBe("operator_required");
  await db.update(mcpOauthGrants).set({ revokedAt: null }).where(eq(mcpOauthGrants.id, grant.id));
  await db.update(dotAgentBindings).set({ grantId: null }).where(eq(dotAgentBindings.id, bindingId));
  expect(await read()).toMatchObject({ connected: false, setupVerification: "reconnect" });
  await db.update(dotAgentBindings).set({ grantId: grant.id }).where(eq(dotAgentBindings.id, bindingId));
  expect(verifying).toMatchObject({ setupVerification: "available", subscriptionVerified: false });
  expect(verifying.chatOperatorId).toBeUndefined();
  const changed = await dotRunnerBroker(db).bindingForAgent(companyId, agent.id,
    { operatorId: userId, bindingId: randomUUID(), agentReady: false, idle: false });
  expect(changed?.setupVerification).toBeUndefined();
  for (const actor of ["other", "viewer", "local", "support", "anonymous"]) {
    const teammate = await read(actor);
    expect(teammate).toMatchObject({ status: "connected", connected: true });
    expect(teammate.setupVerification).toBe(actor === "other" ? "operator_required" : undefined);
    expect(JSON.stringify(teammate)).not.toContain(userId);
  }
  await db.insert(mcpEventSubscriptions).values({ id: randomUUID(), companyId, grantId: grant.id, bindingId,
    name: "paperclip.dot.mailbox_updated", arguments: {}, deliveryMaterial: {}, verifiedAt: now, expiresAt: deadline });
  expect(await read()).toMatchObject({ setupVerification: "available", subscriptionVerified: true });
  const [issue] = await db.insert(issues).values({ companyId, title: "Dot chat", conversationUserId: userId,
    conversationAgentId: agent.id, conversationState: "active", assigneeAgentId: agent.id, status: "in_progress" }).returning();
  const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, issueId: issue.id, nativeIssueId: issue.id,
    status: "running", runtimeMode: "native", driverKind: "openai_dot_mcp" }).returning();
  const [assignment] = await db.insert(dotRunnerAssignments).values({ companyId, agentId: agent.id, bindingId,
    bindingGeneration: binding.generation, runId: run.id, normalizedSessionId: randomUUID(), turnId: randomUUID(),
    controllerGeneration: 1, catalogDigest: "synthetic", status: "offered", projection: {},
    acceptBy: deadline, expiresAt: deadline }).returning();
  expect((await read()).setupVerification).toBeUndefined();
  expect((await read("other")).setupVerification).toBeUndefined();
  await db.update(dotAgentBindings).set({ status: "ready", readyAt: now }).where(eq(dotAgentBindings.id, bindingId));
  await db.update(agents).set({ status: "running", lifecycleState: "ready" }).where(eq(agents.id, agent.id));
  const live = await read();
  expect(live.setupVerification).toBeUndefined();
  expect(live.chatOperatorId).toBeUndefined();
  expect(live.pickupOffer).toMatchObject({ assignmentId: assignment.id, runId: run.id, operatorId: userId });
  expect(live.pickupOffer.expiresInMs).toBeGreaterThan(0);
  expect(live.pickupOffer.expiresInMs).toBeLessThanOrEqual(60_000);
  for (const actor of ["other", "viewer", "local", "support"]) expect((await read(actor)).pickupOffer).toBeUndefined();

  await db.update(dotRunnerAssignments).set({ acceptBy: new Date(0) }).where(eq(dotRunnerAssignments.id, assignment.id));
  expect((await read()).pickupOffer).toBeUndefined();
  await db.update(dotRunnerAssignments).set({ acceptBy: deadline }).where(eq(dotRunnerAssignments.id, assignment.id));
  const [operation] = await db.insert(dotRunnerOperations).values({ companyId, assignmentId: assignment.id, requestId: randomUUID(),
    digest: "synthetic", command: { action: "accept" }, status: "admitted" }).returning();
  expect((await read()).pickupOffer).toBeUndefined();
  await db.update(dotRunnerOperations).set({ status: "rejected" }).where(eq(dotRunnerOperations.id, operation.id));
  expect((await read()).pickupOffer?.assignmentId).toBe(assignment.id);
  await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
  expect((await read()).pickupOffer).toBeUndefined();

  await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignment.id));
  expect((await read()).chatOperatorId).toBeUndefined();
  await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agent.id));
  expect((await read()).chatOperatorId).toBe(userId);
  for (const actor of ["other", "viewer", "local", "support"]) expect((await read(actor)).chatOperatorId).toBeUndefined();
  await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, grant.id));
  expect((await read()).chatOperatorId).toBeUndefined();
});

it("keeps Duet opt-in, resumes one named invitation and fences stale and cross-provider disconnects", async () => {
  const f = await fixture();
  const settings = instanceSettingsService(db);
  const initial = await settings.getExperimental();
  expect(initial.enableClaudeDuet).toBe(false);
  const other = randomUUID();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const mode = req.headers["x-test-actor"];
    req.actor = mode === "agent" ? { type: "agent", agentId: randomUUID(), companyId: f.companyId }
      : { type: "board", source: mode === "support" ? "cloud_tenant" : "session", supportSession: mode === "support",
        userId: mode === "other" ? other : f.userId, companyIds: [f.companyId],
        memberships: [{ companyId: f.companyId, membershipRole: mode === "viewer" ? "viewer" : "owner", status: "active" }] };
    next();
  });
  const resource = "https://paperclip.example/mcp/runner";
  app.use(dotRunnerRoutes(db, resource));
  let currentResource = resource;
  app.use(claudeDuetRoutes(db, () => currentResource));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ error: error.message });
  });
  const path = `/companies/${f.companyId}/duet-invitations`;
  const name = "Research Duet";
  await request(app).post(path).send({ name }).expect(422);
  await settings.updateExperimental({ enableClaudeDuet: true, enableNativeRunner: true });
  try {
    for (const actor of ["viewer", "agent"]) await request(app).post(path).set("x-test-actor", actor).send({ name }).expect(403);
    await request(app).post(`/companies/${randomUUID()}/duet-invitations`).send({ name }).expect(403);
    const invite = await request(app).post(path).send({ name }).expect(201);
    const agentId = invite.body.agent.id;
    expect(invite.body.agent.name).toBe(name);
    expect((await request(app).get(path)).body.agent.id).toBe(agentId);
    expect((await request(app).post(path).send({ name })).body.agent.id).toBe(agentId);
    const bindingPath = `/companies/${f.companyId}/agents/${agentId}/duet-binding`;
    // Hiring permission alone does not confer control over this agent.
    expect((await request(app).get(bindingPath).expect(200)).body.canManageBinding).toBe(false);
    await request(app).post(bindingPath).send({}).expect(403);
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "user",
      principalId: f.userId, permissionKey: "agents:configure" });
    currentResource = "https://paperclip.example:8443/mcp/runner";
    expect((await request(app).get(bindingPath).expect(200)).body.resourceUrl).toBeNull();
    await request(app).post(bindingPath).send({}).expect(422);
    currentResource = resource;
    expect((await request(app).get(bindingPath).expect(200)).body.canManageBinding).toBe(true);
    const first = await request(app).post(bindingPath).send({}).expect(201);
    await db.insert(authUsers).values({ id: other, name: "Private owner", email: other + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user",
      principalId: other, membershipRole: "owner", status: "active" });
    await db.insert(principalPermissionGrants).values(["agents:create", "agents:configure"].map(permissionKey => ({
      companyId: f.companyId, principalType: "user", principalId: other, permissionKey,
    })));
    const editor = await request(app).get(bindingPath).set("x-test-actor", "other").expect(200);
    expect(editor.body).toMatchObject({ canManageBinding: true, canConfigureConnection: true,
      binding: { id: first.body.bindingId, status: "pairing" } });
    expect(editor.body.binding).not.toHaveProperty("pairingOperatorId");
    expect(JSON.stringify(editor.body)).not.toContain(f.userId);
    expect(JSON.stringify(editor.body)).not.toContain(first.body.pairingCode);
    await request(app).post(bindingPath).set("x-test-actor", "other").send({ replaceBindingId: first.body.bindingId }).expect(409);
    expect((await request(app).get(bindingPath).expect(200)).body.binding)
      .toMatchObject({ id: first.body.bindingId, pairingOperatorId: f.userId });
    expect((await request(app).get(path).expect(200)).body.binding).not.toHaveProperty("pairingOperatorId");
    const support = await request(app).get(bindingPath).set("x-test-actor", "support").expect(200);
    expect(support.body.binding).not.toHaveProperty("pairingOperatorId");
    await request(app).post(bindingPath).set("x-test-actor", "support").send({ replaceBindingId: first.body.bindingId }).expect(403);
    await db.update(agents).set({ visibility: "private", privacyOwnerUserId: other }).where(eq(agents.id, agentId));
    expect((await request(app).get(path).expect(200)).body).toBeNull();
    await request(app).get(bindingPath).expect(404);
    await request(app).post(bindingPath).send({ replaceBindingId: first.body.bindingId }).expect(404);
    await request(app).delete(bindingPath).send({ bindingId: first.body.bindingId }).expect(404);
    await db.update(agents).set({ visibility: "open", privacyOwnerUserId: null }).where(eq(agents.id, agentId));
    await db.delete(principalPermissionGrants).where(and(eq(principalPermissionGrants.companyId, f.companyId),
      eq(principalPermissionGrants.principalId, f.userId), eq(principalPermissionGrants.permissionKey, "agents:configure")));
    await request(app).delete(bindingPath).send({ bindingId: first.body.bindingId }).expect(403);
    const readOnly = await request(app).get(bindingPath).expect(200);
    expect(readOnly.body.binding.id).toBe(first.body.bindingId);
    expect(readOnly.body.binding).not.toHaveProperty("pairingOperatorId");
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "user",
      principalId: f.userId, permissionKey: "agents:configure" });
    const svc = agentService(db);
    const toDot = () => svc.update(agentId, { adapterConfig: { provider: "openai_dot", allowUnmeteredProvider: true } });
    await expect(toDot()).rejects.toMatchObject({ status: 409 });
    await expect(svc.update(agentId, { adapterConfig: { provider: "claude_duet", allowUnmeteredProvider: true,
      externalBindingId: first.body.bindingId } })).rejects.toMatchObject({ status: 409 });
    await db.update(dotAgentBindings).set({ pairingExpiresAt: new Date(0) }).where(eq(dotAgentBindings.id, first.body.bindingId));
    expect((await request(app).get(bindingPath).expect(200)).body.binding.pairingOperatorId).toBe(f.userId);
    await request(app).post(bindingPath).set("x-test-actor", "other").send({ replaceBindingId: first.body.bindingId }).expect(409);
    const second = await request(app).post(bindingPath).send({ replaceBindingId: first.body.bindingId }).expect(201);
    expect(second.body.bindingId).not.toBe(first.body.bindingId);
    await request(app).delete(bindingPath).send({ bindingId: first.body.bindingId }).expect(409);
    const dotPath = bindingPath.replace("duet-binding", "dot-binding");
    await request(app).get(dotPath).expect(404);
    await request(app).delete(dotPath).expect(404);
    const connection = await request(app).get(bindingPath).expect(200);
    expect(connection.body).toMatchObject({ enabled: true, resourceUrl: resource, canConfigureConnection: true,
      binding: { id: second.body.bindingId, providerKind: "claude_duet", wakeVerified: false, status: "pairing" } });
    expect(JSON.stringify(connection.body)).not.toContain(second.body.pairingCode);
    await db.update(dotAgentBindings).set({ status: "connected" }).where(eq(dotAgentBindings.id, second.body.bindingId));
    expect((await request(app).get(bindingPath).expect(200)).body.binding).not.toHaveProperty("pairingOperatorId");
    await request(app).post(bindingPath).send({ replaceBindingId: second.body.bindingId }).expect(409);
    await settings.updateExperimental({ enableClaudeDuet: false });
    await request(app).post(bindingPath).send({ replaceBindingId: second.body.bindingId }).expect(422);
    await request(app).delete(bindingPath).set("x-test-actor", "other").send({ bindingId: second.body.bindingId }).expect(200, { ok: true });
    expect((await request(app).get(bindingPath)).body.binding).toBeNull();
    await expect(toDot()).resolves.toMatchObject({ adapterConfig: { provider: "openai_dot" } });
    await settings.updateExperimental({ enableClaudeDuet: true });
    const dot = await dotRunnerBroker(db).createPairing({ companyId: f.companyId, agentId, operatorId: f.userId });
    await expect(svc.update(agentId, { adapterConfig: { provider: "claude_duet", allowUnmeteredProvider: true } }))
      .rejects.toMatchObject({ status: 409 });
    await dotRunnerBroker(db).revoke(f.companyId, agentId, f.userId, undefined, dot.bindingId, "openai_dot");
    const logs = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));
    expect(JSON.stringify(logs)).not.toContain(second.body.pairingCode);
  } finally {
    await settings.updateExperimental({ enableClaudeDuet: initial.enableClaudeDuet, enableNativeRunner: initial.enableNativeRunner });
  }
});

it("does not trust editable agent metadata as an invitation ownership receipt", async () => {
  const f = await fixture();
  const [spoof] = await db.insert(agents).values({ companyId: f.companyId, name: "Unrelated agent", adapterType: "paperclip_runner",
    adapterConfig: { provider: "openai_dot" }, metadata: { dotInvitation: { operatorId: f.userId } } }).returning();
  const service = dotInvitationService(db);
  expect(await service.resume(f.companyId, f.userId)).toBeNull();
  expect((await service.create(f.companyId, f.userId)).agent.id).not.toBe(spoof!.id);
});

it("reports connection setup authority separately from compatibility status", async () => {
  const f = await fixture();
  const invite = await dotInvitationService(db).create(f.companyId, f.userId);
  const app = express();
  app.use((req, _res, next) => {
    req.actor = { type: "board", source: "session", userId: f.userId, companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }] };
    next();
  });
  app.use(dotRunnerRoutes(db, "https://paperclip.example/mcp/runner"));
  const path = `/companies/${f.companyId}/agents/${invite.agent.id}/dot-binding`;
  const cases = [
    { lifecycleState: "preparing", status: "paused", allowed: true },
    { lifecycleState: "verifying", status: "paused", allowed: true },
    { lifecycleState: "ready", status: "idle", allowed: true },
    { lifecycleState: "paused", status: "paused", allowed: false },
    { lifecycleState: "pending_approval", status: "pending_approval", allowed: false },
    { lifecycleState: "terminating", status: "terminated", allowed: false },
    { lifecycleState: "cleaning_up", status: "terminated", allowed: false },
    { lifecycleState: "terminated", status: "terminated", allowed: false },
  ] as const;
  for (const state of cases) {
    await db.update(agents).set({ lifecycleState: state.lifecycleState, status: state.status }).where(eq(agents.id, invite.agent.id));
    const result = await request(app).get(path);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ agentStatus: state.status, agentLifecycleState: state.lifecycleState,
      canConfigureConnection: state.allowed });
  }
});
