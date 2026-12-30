import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { agents, authUsers, companyMemberships, builtInManagedResources, companies, createDb, environments, instanceSettings, plugins, userCompanyPreferences } from "@paperclipai/db";
import { projectEnvironmentOptions, withDefaultProjectStorage } from "../services/project-environments.js";
import { assertProjectStorageEnvironment, projectStorageForEnvironment } from "../services/project-workspace-provider.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { applyDefaultIsolatedExecutionWorkspacePolicy, gateProjectExecutionWorkspacePolicy, parseProjectExecutionWorkspacePolicy, resolveExecutionWorkspaceMode, buildExecutionWorkspaceAdapterConfig, resolveEffectiveWorkspaceStrategyType } from "../services/execution-workspace-policy.js";
import { projectService } from "../services/projects.js";
import { preparePluginWorkspace } from "../services/plugin-workspaces.js";
import { projectRoutes } from "../routes/projects.js";
import { errorHandler } from "../middleware/index.js";
import { createPluginWorkspaceFixture } from "./helpers/plugin-workspaces.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { invalidateInstanceSettingsCache } from "../services/instance-settings-cache.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("project environment compatibility", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("project-environments");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
  }, 120_000);
  afterAll(async () => { meter?.uninstall(); await db?.$client.end(); await database?.cleanup(); });
  beforeEach(async () => { await db.execute(sql`truncate companies, plugins, environments, instance_settings cascade`); });

  async function fixture() {
    const f = await createPluginWorkspaceFixture(db);
    const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
    plugin.manifestJson = { ...plugin.manifestJson,
      capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
      environmentDrivers: [{ driverKey: "tasks", supportsTasks: true, displayName: "Computers", configSchema: { type: "object", properties: {} } }],
      workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, defaultForProjects: { mode: "isolated_workspace", strategy: "git_worktree" } },
    };
    await db.update(plugins).set({ manifestJson: plugin.manifestJson }).where(eq(plugins.id, plugin.id));
    const [computer, local, sandbox, ssh] = await db.insert(environments).values([
      { name: "Computers", driver: "plugin", config: { pluginKey: plugin.pluginKey, driverKey: "tasks", driverConfig: {} } },
      { name: "Local", driver: "local" },
      { name: "Sandbox", driver: "sandbox", config: { provider: "daytona" } },
      { name: "Build host", driver: "ssh", config: { host: "build.example.com" } },
    ]).returning();
    await db.insert(instanceSettings).values({ defaultEnvironmentId: sandbox.id });
    invalidateInstanceSettingsCache();
    return { ...f, plugin, computer, local, sandbox, ssh };
  }

  it("advertises Git consent only for providers that declare project credential access", async () => {
    const f = await fixture();
    expect((await projectEnvironmentOptions(db, f.companyId)).groups.find(group => group.storageProviderPluginId === f.pluginId)?.requiresGitAuthorization).toBe(false);
    expect((await projectService(db).getById(f.input.projectId))?.workspaceProvider?.requiresGitAuthorization).toBe(false);
    await db.update(plugins).set({ manifestJson: { ...f.plugin.manifestJson,
      capabilities: [...f.plugin.manifestJson.capabilities, "projects.git-credentials"] } }).where(eq(plugins.id, f.pluginId));
    expect((await projectEnvironmentOptions(db, f.companyId)).groups.find(group => group.storageProviderPluginId === f.pluginId)?.requiresGitAuthorization).toBe(true);
    expect((await projectService(db).getById(f.input.projectId))?.workspaceProvider?.requiresGitAuthorization).toBe(true);
    expect((await projectEnvironmentOptions(db, f.companyId)).groups.find(group => group.storageProviderPluginId === null)?.requiresGitAuthorization).toBe(false);
  });

  it("groups by repository storage, across driver types and provider configurations", async () => {
    const f = await fixture();
    const [otherComputer] = await db.insert(environments).values({ name: "Other computers", driver: "plugin",
      config: { ...f.computer.config, driverConfig: { profile: "other" } } }).returning();
    const [otherSandbox] = await db.insert(environments).values({ name: "Other sandbox", driver: "sandbox", config: { provider: "modal" } }).returning();
    const options = await projectEnvironmentOptions(db, f.companyId);
    expect(options.error).toBeNull();
    expect(options.defaultEnvironmentId).toBe(f.sandbox.id);
    expect(options.groups).toHaveLength(2);
    expect(options.groups.find(group => group.storageProviderPluginId === null)?.environments.map(value => value.id).sort())
      .toEqual([f.local.id, f.sandbox.id, f.ssh.id, otherSandbox.id].sort());
    expect(options.groups.find(group => group.storageProviderPluginId === f.pluginId)?.environments.map(value => value.id).sort())
      .toEqual([f.computer.id, otherComputer.id].sort());
    expect(JSON.stringify(options)).not.toContain("driverConfig");
    expect(JSON.stringify(options)).not.toContain("build.example.com");
  });

  it("does not equate two plugin drivers with different storage owners", async () => {
    const f = await fixture();
    const other = await createPluginWorkspaceFixture(db, f.companyId);
    await db.update(plugins).set({ manifestJson: { ...f.plugin.manifestJson, id: `test.${other.pluginId}` } }).where(eq(plugins.id, other.pluginId));
    await db.insert(environments).values({ name: "Separate computers", driver: "plugin", config: { pluginKey: `test.${other.pluginId}`, driverKey: "tasks" } });
    expect((await projectEnvironmentOptions(db, f.companyId)).groups).toHaveLength(3);
    expect(projectStorageForEnvironment({ driver: "plugin", config: { pluginKey: f.plugin.pluginKey, driverKey: "unknown" } }, [f.plugin])).toBeNull();
    expect(projectStorageForEnvironment({ driver: "sandbox", config: { provider: "fake" } }, [f.plugin])).toBeNull();
  });

  it("uses the instance default regardless of creating agent or primary agent, and pins the default first", async () => {
    const f = await fixture();
    await db.update(agents).set({ defaultEnvironmentId: f.computer.id }).where(eq(agents.id, f.input.agentId));
    await db.insert(userCompanyPreferences).values({ companyId: f.companyId, userId: "person", primaryAgentId: f.input.agentId });
    const defaultOptions = await projectEnvironmentOptions(db, f.companyId);
    expect(defaultOptions.defaultEnvironmentId).toBe(f.sandbox.id);
    expect(defaultOptions.groups[0]?.storageProviderPluginId).toBeNull();
    expect(defaultOptions.groups[0]?.environments.map(value => value.name)).toEqual(["Sandbox", "Build host", "Local"]);
    expect((await projectEnvironmentOptions(db, f.companyId, { userId: "person" })).defaultEnvironmentId).toBe(f.sandbox.id);
    expect((await projectEnvironmentOptions(db, f.companyId, { agentId: f.input.agentId })).defaultEnvironmentId).toBe(f.sandbox.id);
    expect(await withDefaultProjectStorage(db, f.companyId, null)).toBeNull();
    expect(await withDefaultProjectStorage(db, f.companyId, null, { userId: "person" })).toBeNull();
    expect(await withDefaultProjectStorage(db, f.companyId, null, { agentId: f.input.agentId })).toBeNull();
    // Pinning the instance default to the top must override alphabetical ordering ("Build host" < "Computers").
    await db.update(instanceSettings).set({ defaultEnvironmentId: f.computer.id });
    invalidateInstanceSettingsCache();
    const computerDefault = await projectEnvironmentOptions(db, f.companyId, { userId: "person" });
    expect(computerDefault.defaultEnvironmentId).toBe(f.computer.id);
    expect(computerDefault.groups.map(group => group.storageProviderPluginId)).toEqual([f.pluginId, null]);
    expect(computerDefault.groups[0]?.environments[0]?.id).toBe(f.computer.id);
    // Falling back to local when instance default is unset still pins Local first.
    await db.update(instanceSettings).set({ defaultEnvironmentId: null });
    invalidateInstanceSettingsCache();
    const localFallback = await projectEnvironmentOptions(db, f.companyId);
    expect(localFallback.defaultEnvironmentId).toBe(f.local.id);
    expect(localFallback.groups[0]?.environments[0]?.id).toBe(f.local.id);
  });

  it("does not query agents or user_company_preferences when resolving project environment options", async () => {
    const f = await fixture();
    await db.update(agents).set({ defaultEnvironmentId: f.computer.id }).where(eq(agents.id, f.input.agentId));
    await db.insert(userCompanyPreferences).values({ companyId: f.companyId, userId: "person", primaryAgentId: f.input.agentId });

    // Control: prove the database statement meter captures reads against the agents table.
    meter.startLog();
    await db.select({ id: agents.id }).from(agents).where(eq(agents.id, f.input.agentId));
    const controlStatements = meter.stopLog();
    expect(controlStatements.some((entry) => /\bfrom\s+"?agents"?\b/i.test(entry.sql))).toBe(true);

    for (const actor of [{ userId: "person" }, { agentId: f.input.agentId }]) {
      meter.startLog();
      const options = await projectEnvironmentOptions(db, f.companyId, actor);
      const statements = meter.stopLog();
      expect(options.defaultEnvironmentId).toBe(f.sandbox.id);
      expect(statements.length).toBeGreaterThan(0);
      expect(statements.some((entry) => /\b(agents|user_company_preferences)\b/i.test(entry.sql))).toBe(false);
    }
  });

  it("pins the selected storage, preserves explicit API choices, and rejects conflicting choices", async () => {
    const f = await fixture();
    const svc = projectService(db);
    const sandboxProject = await svc.createWithRepositories(f.companyId, { name: "Sandbox project" }, [
      { id: "42", fullName: "example/repo", url: "https://github.com/example/repo", connections: [] },
    ]);
    expect(sandboxProject.workspaceProvider?.pluginId).toBeNull();
    const computerProject = await svc.create(f.companyId, { name: "Computer project" }, { environmentId: f.computer.id });
    expect(computerProject.workspaceProvider?.pluginId).toBe(f.pluginId);
    const explicit = { enabled: true, storageProviderPluginId: null };
    expect(await withDefaultProjectStorage(db, f.companyId, explicit)).toEqual(explicit);
    await expect(withDefaultProjectStorage(db, f.companyId, explicit, { environmentId: f.computer.id })).rejects.toMatchObject({ status: 409 });
    await db.update(instanceSettings).set({ defaultEnvironmentId: f.computer.id });
    invalidateInstanceSettingsCache();
    expect((await svc.getById(sandboxProject.id))?.workspaceProvider?.pluginId).toBeNull();
  });

  it("saves storage, not a run environment, and keeps that storage after creation", async () => {
    const f = await fixture();
    const svc = projectService(db);
    const core = await svc.create(f.companyId, { name: "Core project" }, { environmentId: f.ssh.id, expectedStorageProviderPluginId: null });
    const managed = await svc.create(f.companyId, { name: "Managed project" }, { environmentId: f.computer.id });
    expect(core).not.toHaveProperty("environmentId");
    expect(core).not.toHaveProperty("legacyEnvironmentId");
    expect(core.workspaceProvider?.pluginId).toBeNull();
    expect(managed.workspaceProvider?.pluginId).toBe(f.pluginId);
    await expect(svc.update(core.id, { executionWorkspacePolicy: { enabled: true, storageProviderPluginId: f.pluginId } }))
      .rejects.toMatchObject({ status: 409, details: { code: "project_storage_locked" } });
    await expect(svc.update(managed.id, { executionWorkspacePolicy: { enabled: true, storageProviderPluginId: null } }))
      .rejects.toMatchObject({ status: 409, details: { code: "project_storage_locked" } });
    expect((await svc.getById(core.id))?.workspaceProvider?.pluginId).toBeNull();
    expect((await svc.getById(managed.id))?.workspaceProvider?.pluginId).toBe(f.pluginId);
  });

  it("drops a legacy policy environment instead of saving it", async () => {
    const f = await fixture();
    const svc = projectService(db);
    const created = await svc.create(f.companyId, { name: "Legacy create", executionWorkspacePolicy: { enabled: false, environmentId: f.ssh.id } });
    expect(created.executionWorkspacePolicy).toEqual({ enabled: false });
    const updated = await svc.update(created.id, { executionWorkspacePolicy: { enabled: false, environmentId: f.local.id } });
    expect(updated?.executionWorkspacePolicy).toEqual({ enabled: false });
    expect(updated).not.toHaveProperty("environmentId");
  });

  it("preserves inherited task isolation when checking the observed core storage owner", async () => {
    const f = await fixture();
    const { experimental: settings } = await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true, enableIsolatedWorkspacesByDefault: true });
    const project = await projectService(db).createWithRepositories(f.companyId, { name: "Inherited isolation" }, [
      { id: "42", fullName: "example/repo", url: "https://github.com/example/repo", connections: [] },
    ], { environmentId: f.sandbox.id, expectedStorageProviderPluginId: null });
    expect(project.executionWorkspacePolicy).toBeNull();
    const projectPolicy = applyDefaultIsolatedExecutionWorkspacePolicy({
      projectPolicy: gateProjectExecutionWorkspacePolicy(parseProjectExecutionWorkspacePolicy(project.executionWorkspacePolicy), settings.enableIsolatedWorkspaces),
      defaultIsolatedWorkspacesEnabled: settings.enableIsolatedWorkspacesByDefault,
      hasProjectWorkspace: project.workspaces.length > 0,
    });
    const mode = resolveExecutionWorkspaceMode({ projectPolicy, issueSettings: null, legacyUseProjectWorkspace: null });
    const config = buildExecutionWorkspaceAdapterConfig({ agentConfig: {}, projectPolicy, issueSettings: null, mode, legacyUseProjectWorkspace: null });
    expect(mode).toBe("isolated_workspace");
    expect(resolveEffectiveWorkspaceStrategyType(mode, config)).toBe("git_worktree");
  });

  it("fails before a provider operation when managed storage cannot serve the selected environment", async () => {
    const f = await fixture();
    expect(() => assertProjectStorageEnvironment(f.plugin, { ...f.sandbox, driver: "sandbox" })).toThrow('does not support the environment "Sandbox"');
    await expect(preparePluginWorkspace(db, f.workers, { ...f.input, environment: { ...f.sandbox, driver: "sandbox" } }))
      .rejects.toMatchObject({ status: 409, details: { code: "project_environment_incompatible", retryable: false } });
    expect(f.calls).toHaveLength(0);
    expect(() => assertProjectStorageEnvironment(f.plugin, { ...f.computer, driver: "plugin" })).not.toThrow();
  });

  it("excludes archived, company-inaccessible, and disabled plugin environments", async () => {
    const f = await fixture();
    const [otherCompany] = await db.insert(companies).values({ name: "Other", issuePrefix: "OTHER" }).returning();
    await db.insert(builtInManagedResources).values({ companyId: otherCompany.id, bundleKey: "test", resourceKind: "environment",
      resourceKey: "environment", resourceId: f.ssh.id, stockVersion: "1", stockHash: "test" });
    await db.update(environments).set({ status: "archived" }).where(eq(environments.id, f.local.id));
    await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, f.pluginId));
    const options = await projectEnvironmentOptions(db, f.companyId);
    expect(options.groups.flatMap(group => group.environments).map(value => value.id)).toEqual([f.sandbox.id]);
    for (const environmentId of [f.local.id, f.ssh.id, f.computer.id, randomUUID()]) {
      await expect(withDefaultProjectStorage(db, f.companyId, null, { environmentId })).rejects.toMatchObject({ status: 409 });
    }
  });

  it("keeps a cold worker's storage identity, and uses the only storage left after its default is archived", async () => {
    const f = await fixture();
    await db.update(instanceSettings).set({ defaultEnvironmentId: f.computer.id });
    invalidateInstanceSettingsCache();
    await db.update(plugins).set({ status: "error" }).where(eq(plugins.id, f.pluginId));
    expect(await withDefaultProjectStorage(db, f.companyId, null)).toMatchObject({ storageProviderPluginId: f.pluginId });
    await db.update(environments).set({ status: "archived" }).where(eq(environments.id, f.computer.id));
    expect(await projectEnvironmentOptions(db, f.companyId)).toMatchObject({ defaultEnvironmentId: f.ssh.id, error: null });
    expect(await withDefaultProjectStorage(db, f.companyId, null)).toBeNull();
  });

  it("refuses to guess storage when the default is unavailable and several storage options remain", async () => {
    const f = await fixture();
    const [fake] = await db.insert(environments).values({ name: "Fake", driver: "sandbox", config: { provider: "fake" } }).returning();
    await db.update(instanceSettings).set({ defaultEnvironmentId: fake.id });
    invalidateInstanceSettingsCache();
    const options = await projectEnvironmentOptions(db, f.companyId);
    expect(options.groups).toHaveLength(2);
    expect(options.defaultEnvironmentId).toBeNull();
    expect(options.error).toBeTruthy();
    await expect(withDefaultProjectStorage(db, f.companyId, null)).rejects.toMatchObject({ status: 409 });
  });

  it("uses agent computer storage without a choice when managed-only leaves no other environment", async () => {
    const f = await fixture();
    await db.update(environments).set({ status: "archived" }).where(inArray(environments.id, [f.sandbox.id, f.ssh.id]));
    await db.update(instanceSettings).set({ experimental: { enableManagedSandboxOnly: true } });
    invalidateInstanceSettingsCache();
    const options = await projectEnvironmentOptions(db, f.companyId);
    expect(options).toEqual({
      groups: [{ storageProviderPluginId: f.pluginId, requiresGitAuthorization: false, environments: [{ id: f.computer.id, name: f.computer.name }] }],
      defaultEnvironmentId: f.computer.id,
      error: null,
    });
    expect(await withDefaultProjectStorage(db, f.companyId, null)).toMatchObject({ storageProviderPluginId: f.pluginId });
  });

  it.each(["instance", "primary"] as const)("creates repository-free private tasks despite an archived %s default", async source => {
    const f = await fixture();
    const userId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({ id: userId, name: "Person", email: `${userId}@example.com`, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "operator" });
    await db.update(environments).set({ status: "archived" }).where(eq(environments.id, f.computer.id));
    if (source === "instance") {
      await db.update(instanceSettings).set({ defaultEnvironmentId: f.computer.id });
      invalidateInstanceSettingsCache();
    } else {
      await db.update(agents).set({ defaultEnvironmentId: f.computer.id }).where(eq(agents.id, f.input.agentId));
      await db.insert(userCompanyPreferences).values({ companyId: f.companyId, userId, primaryAgentId: f.input.agentId });
    }
    const task = await issueService(db).create(f.companyId, { title: "Private note", visibility: "private", createdByUserId: userId });
    expect(task.visibility).toBe("private");
    const project = await projectService(db).getById(task.projectId!);
    expect(project?.name).toBe("My private tasks");
    expect(project?.executionWorkspacePolicy).toBeNull();
    expect(project?.workspaces).toEqual([]);
  });

  it("honors managed-only and forced Kubernetes execution policy", async () => {
    const f = await fixture();
    await db.update(environments).set({ metadata: { managedByPaperclip: true, managedKubernetesSandbox: true } }).where(eq(environments.id, f.sandbox.id));
    await db.update(instanceSettings).set({ defaultEnvironmentId: f.local.id, experimental: { enableManagedSandboxOnly: true } });
    invalidateInstanceSettingsCache();
    const managed = await projectEnvironmentOptions(db, f.companyId);
    expect(managed.defaultEnvironmentId).toBe(f.sandbox.id);
    expect(managed.groups.flatMap(group => group.environments).map(value => value.id)).not.toContain(f.local.id);
    await db.update(instanceSettings).set({ general: { executionMode: "kubernetes" } });
    invalidateInstanceSettingsCache();
    const forced = await projectEnvironmentOptions(db, f.companyId);
    expect(forced.groups).toEqual([{ storageProviderPluginId: null, requiresGitAuthorization: false, environments: [{ id: f.sandbox.id, name: f.sandbox.name }] }]);
    await expect(withDefaultProjectStorage(db, f.companyId, null, { environmentId: f.computer.id })).rejects.toMatchObject({ status: 409 });
  });

  it("prefers active platform-managed plugin environments over legacy managed sandbox when instance default is unset under managed-only", async () => {
    const f = await fixture();
    await db.update(environments)
      .set({ name: "Paperclip Sandbox (Legacy)", metadata: { managedByPaperclip: true, managedSandboxProvider: "daytona" } })
      .where(eq(environments.id, f.sandbox.id));
    await db.update(environments)
      .set({
        name: "Paperclip Computer",
        metadata: { managedByPaperclip: true, managedPluginEnvironment: `${f.plugin.pluginKey}:tasks` },
      })
      .where(eq(environments.id, f.computer.id));
    await db.update(instanceSettings).set({ defaultEnvironmentId: null, experimental: { enableManagedSandboxOnly: true } });
    invalidateInstanceSettingsCache();
    const options = await projectEnvironmentOptions(db, f.companyId);
    expect(options.defaultEnvironmentId).toBe(f.computer.id);
    expect(await withDefaultProjectStorage(db, f.companyId, null)).toMatchObject({ storageProviderPluginId: f.pluginId });
  });

  it("exposes safe groups and saves a validated choice through the normal API", async () => {
    const f = await fixture();
    function app(actor: Express.Request["actor"]) {
      const result = express(); result.use(express.json());
      result.use((req, _res, next) => { req.actor = actor; next(); });
      result.use("/api", projectRoutes(db)); result.use(errorHandler); return result;
    }
    const board = app({ type: "board", userId: "person", source: "session", companyIds: [f.companyId] });
    const url = `/api/companies/${f.companyId}`;
    const options = await request(board).get(`${url}/project-environments`);
    expect(options.status).toBe(200);
    expect(options.body.groups).toHaveLength(2);
    const created = await request(board).post(`${url}/projects`).send({ name: "Selected", environmentId: f.computer.id });
    expect(created.status).toBe(201);
    expect(created.body.executionWorkspacePolicy).toMatchObject({ storageProviderPluginId: f.pluginId });
    expect(created.body).not.toHaveProperty("environmentId");
    const denied = app({ type: "agent", agentId: f.input.agentId, companyId: randomUUID() });
    expect((await request(denied).get(`${url}/project-environments`)).status).toBe(403);
    expect((await request(app({ type: "none" })).get(`${url}/project-environments`)).status).toBe(401);
    const agent = app({ type: "agent", agentId: f.input.agentId, companyId: f.companyId });
    expect((await request(agent).get(`${url}/project-environments`)).status).toBe(200);
    await db.update(environments).set({ driver: "plugin", config: f.computer.config }).where(eq(environments.id, f.ssh.id));
    const changed = await request(board).post(`${url}/projects`).send({ name: "Changed storage", environmentId: f.ssh.id,
      expectedStorageProviderPluginId: null });
    expect(changed.status).toBe(409);
    expect(changed.body.details.code).toBe("project_environment_incompatible");
    const invalid = await request(board).post(`${url}/projects`).send({ name: "Invalid", environmentId: randomUUID() });
    expect(invalid.status).toBe(409);
  });
});
