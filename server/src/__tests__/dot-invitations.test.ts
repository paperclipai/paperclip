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
import { createDb, agents, approvals, principalPermissionGrants, authUsers, companies, companyMemberships, dotAgentBindings, dotRunnerAssignments, dotMailboxItems, activityLog, environments, heartbeatRuns, issues, nativeRunFinalizations, mcpOauthClients, mcpOauthGrants, plugins, builtInManagedResources } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { dotInvitationService } from "../services/dot-invitations.js";
import { museInvitationService } from "../services/muse-invitations.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { dotRunnerRoutes } from "../routes/dot-runner.js";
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
it.each(["openai_dot", "grok_bot", "muse"] as const)("invites %s into the managed sandbox when the default computer cannot run it", async provider => {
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
  await settings.updateExperimental({ enableGrokBot: true, enableMuse: true, enableNativeRunner: true });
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
    await settings.updateExperimental({ enableGrokBot: flags.enableGrokBot, enableMuse: flags.enableMuse, enableNativeRunner: flags.enableNativeRunner });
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
it("honors hiring approval before issuing a pairing capability", async () => {
  const f = await fixture(true);
  const invite = await dotInvitationService(db).create(f.companyId, f.userId);
  expect(invite.agent.status).toBe("pending_approval");
  expect(invite.approvalId).toBeTruthy();
  const [approval] = await db.select().from(approvals).where(eq(approvals.id, invite.approvalId!));
  expect(approval).toMatchObject({ status: "pending", type: "hire_agent", payload: { agentId: invite.agent.id } });
  await expect(dotRunnerBroker(db).createPairing({ ...f, operatorId: f.userId, agentId: invite.agent.id })).rejects.toThrow("approved");
  expect((await dotInvitationService(db).create(f.companyId, f.userId)).approvalId).toBe(invite.approvalId);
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
