import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { agents, companies, companySkills, createDb, environments, pluginCompanySettings, plugins, resourceLifecycleEvents, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import express from "express";
import request from "supertest";
import { environmentSkillConfig } from "../services/environment-skills.js";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginAgentRuntimeState } from "../services/plugin-agent-runtime-state.js";
import { companySkillService } from "../services/company-skills.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { withSkillActor } from "../services/skill-access.js";
import { getStorageService } from "../storage/index.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { buildNativeRuntimeContext } from "../services/native-runtime/runtime-context.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
describeDatabase("environment managed skills", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let companyId: string;
  let pluginId: string;
  let manifest: PaperclipPluginManifestV1;
  let environment: { driver: string; config: Record<string, unknown> };
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-environment-skills-"); db = createDb(database.connectionString);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-environment-skills-"));
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); if (home) {
    const release = async (directory: string): Promise<void> => {
      await fs.chmod(directory, 0o700);
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) if (entry.isDirectory()) await release(path.join(directory, entry.name));
    };
    await release(home); await fs.rm(home, { recursive: true, force: true });
  } });
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    vi.stubEnv("PAPERCLIP_HOME", home);
    companyId = randomUUID(); pluginId = randomUUID();
    manifest = { id: `fixture.${pluginId}`, apiVersion: 1, version: "1.0.0", displayName: "Desktop", description: "Fixture", author: "Tests", categories: ["automation"],
      capabilities: ["environment.drivers.register", "skills.managed", "agents.lifecycle.manage", "events.subscribe"],
      resourceLifecycle: ["agent_runtime"], entrypoints: { worker: "worker.js" },
      environmentDrivers: [{ driverKey: "desktop", displayName: "Desktop", skillKeys: ["computer-use"], configSchema: {} }],
      skills: [{ skillKey: "computer-use", displayName: "Computer use", slug: "computer-use",
        markdown: "---\nname: computer-use\ndescription: Use the installed desktop tools.\n---\n\nRead references/linux.md.",
        files: [{ path: "references/linux.md", content: "Use the installed cua-driver." }] }] };
    await db.insert(companies).values({ id: companyId, name: "Environment skills", issuePrefix: `E${companyId.slice(0, 6)}` });
    await db.insert(plugins).values({ id: pluginId, pluginKey: manifest.id, packageName: "fixture", version: "1.0.0", status: "ready", manifestJson: manifest });
    environment = { driver: "plugin", config: { pluginKey: manifest.id, driverKey: "desktop", driverConfig: {} } };
  });
  it("installs the company skill and delivers its versioned files through runtime sync and the native snapshot", async () => {
    const config = { paperclipSkillSync: { desiredSkills: [] } };
    const [selection, concurrent] = await Promise.all([environmentSkillConfig(db, companyId, environment, config), environmentSkillConfig(db, companyId, environment, config)]);
    expect(concurrent).toEqual(selection);
    const selected = selection.config;
    const [skill] = await db.select().from(companySkills).where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));
    expect(selected).toMatchObject({ paperclipSkillSync: { desiredSkills: [skill.key] } });
    expect(config.paperclipSkillSync.desiredSkills).toEqual([]);
    const [env] = await db.insert(environments).values({ name: "Desktop", ...environment }).returning();
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", adapterType: "paperclip_runner", defaultEnvironmentId: env.id,
      lifecycleRequiredPluginIds: [pluginId], adapterConfig: config }).returning();
    const state = await pluginAgentRuntimeState(db, pluginId, companyId, agent.id);
    expect(state!.skills).toEqual([expect.objectContaining({ key: skill.key, runtimeName: expect.stringMatching(/^plugin-.*-computer-use--/), versionId: expect.any(String) })]);
    await withSkillActor({ type: "agent", agentId: agent.id, companyId, source: "agent_key" }, async () => {
      await companySkillService(db).withRuntimeSkillEntries(companyId, { selectionConfig: selected }, async entries => {
        const context = await buildNativeRuntimeContext({ db, agent, runId: randomUUID(), runtimeConfig: selected, runtimeSkillEntries: entries });
        expect(context.skills).toEqual([expect.objectContaining({ key: skill.key, runtimeName: state!.skills[0].runtimeName, versionId: state!.skills[0].versionId })]);
        expect(await fs.readFile(path.join(context.skills[0].bundle.rootPath, "references/linux.md"), "utf8")).toContain("cua-driver");
      });
    });
    await db.update(agents).set({ defaultEnvironmentId: null }).where(eq(agents.id, agent.id));
    await instanceSettingsService(db).update({ defaultEnvironmentId: env.id });
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id))!.skills).toEqual(state!.skills);
    await instanceSettingsService(db).update({ defaultEnvironmentId: null });
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id))!.skills).toEqual([]);
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, env.id))!.skills).toEqual(state!.skills);
    await expect(pluginAgentRuntimeState(db, pluginId, companyId, agent.id, randomUUID())).rejects.toMatchObject({ status: 422 });
    const invalidSkill = { skillKey: "new-invalid", displayName: "New invalid skill", markdown: "---\nname: new-invalid\nmetadata:\n  sources:\n    - kind: github-dir\n      repo: fixture/skills\n---\nUnpinned." };
    const changedManifest = { ...manifest, skills: [...manifest.skills!, invalidSkill], environmentDrivers: manifest.environmentDrivers!.map(driver => ({ ...driver, skillKeys: [...driver.skillKeys!, "new-invalid"] })) };
    await db.update(plugins).set({ manifestJson: changedManifest }).where(eq(plugins.id, pluginId));
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, env.id))!.skills).toEqual(state!.skills);
    await expect(environmentSkillConfig(db, companyId, environment, config)).rejects.toThrow(/pinned Git commit/);
    await db.update(plugins).set({ manifestJson: manifest }).where(eq(plugins.id, pluginId));
    const pinned = { paperclipSkillSync: { desiredSkills: [{ key: skill.key, versionId: state!.skills[0].versionId }] } };
    expect((await environmentSkillConfig(db, companyId, environment, pinned)).config).toEqual(pinned);
    await db.update(companySkills).set({ markdown: "Agent customization" }).where(eq(companySkills.id, skill.id));
    await environmentSkillConfig(db, companyId, environment, config);
    expect((await db.select().from(companySkills).where(eq(companySkills.id, skill.id)))[0].markdown).toBe("Agent customization");
  });
  it("binds installed environment versions in one query and publishes from empty storage directories", async () => {
    vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(home, "durable"));
    const extra = { skillKey: "handbook", displayName: "Handbook", markdown: "# A handbook" };
    const other = { skillKey: "welcome", displayName: "Welcome", markdown: "# Welcome" };
    const updated = { ...manifest, skills: [...manifest.skills!, extra, other], environmentDrivers:
      manifest.environmentDrivers!.map(driver => ({ ...driver, skillKeys: ["computer-use", extra.skillKey, other.skillKey] })) };
    await db.update(plugins).set({ manifestJson: updated }).where(eq(plugins.id, pluginId));
    await expect(environmentSkillConfig(db, companyId, environment, {}, false, true)).rejects.toMatchObject({
      code: "configuration_incomplete", resultJson: { configurationIncomplete: { reason: "skill_unavailable" } },
    });
    await environmentSkillConfig(db, companyId, environment, {});
    const empty = path.join(home, randomUUID());
    vi.stubEnv("PAPERCLIP_HOME", empty);
    const reads = vi.spyOn(getStorageService(), "getObject");
    const selects = vi.spyOn(db, "select");
    const prepare = async () => {
      const selection = await environmentSkillConfig(db, companyId, environment, {}, false, true);
      return companySkillService(db).listRuntimeSkillEntries(companyId, {
        selectionConfig: selection.config, environmentRows: selection.environmentRows,
      });
    };
    try {
      const entries = await prepare();
      // One selection plus a single cold query for small SKILL.md candidates.
      expect(selects).toHaveBeenCalledTimes(2);
      expect(entries).toHaveLength(3);
      expect(entries.every(entry => entry.sourceStatus === "available" && entry.versionId)).toBe(true);
      expect(reads).toHaveBeenCalledTimes(2);
      const desktop = entries.find(entry => entry.key.endsWith("/computer-use"))!;
      expect(await fs.readFile(path.join(desktop.source, "references/linux.md"), "utf8")).toBe("Use the installed cua-driver.");
      const handbook = entries.find(entry => entry.key.endsWith("/handbook"))!;
      const original = await fs.readFile(path.join(handbook.source, "SKILL.md"), "utf8");
      expect(original).toContain("# A handbook");
      expect(await prepare()).toEqual(entries);
      expect(selects).toHaveBeenCalledTimes(3);
      expect(reads).toHaveBeenCalledTimes(2);
      // A mutable copy with the right length must never override pinned bytes.
      await db.update(companySkills).set({ markdown: original.replace("handbook", "handboox") })
        .where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, handbook.key)));
      await removeRuntimeAssetTree(handbook.source);
      const repaired = (await prepare()).find(entry => entry.key === handbook.key)!;
      expect(await fs.readFile(path.join(repaired.source, "SKILL.md"), "utf8")).toEqual(original);
      expect(reads).toHaveBeenCalledTimes(3);
      // A fresh instance cannot reuse the in-memory manifest. Reject the
      // same-size catalog edit and use that package's manifest and archive.
      vi.stubEnv("PAPERCLIP_HOME", path.join(empty, "fresh"));
      const fresh = (await prepare()).find(entry => entry.key === handbook.key)!;
      expect(await fs.readFile(path.join(fresh.source, "SKILL.md"), "utf8")).toEqual(original);
      expect(reads).toHaveBeenCalledTimes(7);
      await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, pluginId));
      await expect(prepare()).rejects.toMatchObject({ status: 422 });
    } finally {
      selects.mockRestore();
      reads.mockRestore();
      await removeRuntimeAssetTree(empty);
    }
  });
  it("installs and refreshes environment skills through lifecycle reconciliation before any run", async () => {
    const [env] = await db.insert(environments).values({ name: randomUUID(), ...environment }).returning();
    const [agent] = await db.insert(agents).values({ companyId, name: "Background worker", adapterType: "paperclip_runner", defaultEnvironmentId: env.id,
      lifecycleRequiredPluginIds: [pluginId], adapterConfig: { paperclipSkillSync: { desiredSkills: [] } } }).returning();
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id))!.skills).toEqual([]);
    const states = await Promise.all([1, 2].map(() => pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true)));
    expect(states[0]!.skills).toEqual(states[1]!.skills);
    const [skill] = await db.select().from(companySkills).where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));
    expect(skill.slug).toMatch(/^plugin-.*-computer-use$/);
    const runtime = states[0]!.skills[0];
    expect(await fs.readFile(path.join(runtime.source, "SKILL.md"), "utf8")).toContain(`name: "${skill.slug}"`);
    const events = () => db.select().from(resourceLifecycleEvents).where(and(eq(resourceLifecycleEvents.companyId, companyId), eq(resourceLifecycleEvents.resourceType, "agent_runtime")));
    const before = (await events()).length;
    const edited = skill.markdown + "\nCompany edit.";
    await companySkillService(db).updateFile(companyId, skill.id, "SKILL.md", edited);
    expect((await events()).slice(before).map(event => event.resourceId)).toEqual([agent.id]);
    const refreshed = (await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true))!.skills[0];
    expect(refreshed.versionId).not.toBe(runtime.versionId);
    expect(await fs.readFile(path.join(refreshed.source, "SKILL.md"), "utf8")).toContain("Company edit.");
    const settled = (await events()).length;
    await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true);
    expect(await events()).toHaveLength(settled);
    const changedManifest = { ...manifest, skills: [...manifest.skills!, { skillKey: "extra", displayName: "Extra" }],
      environmentDrivers: manifest.environmentDrivers!.map(driver => ({ ...driver, skillKeys: [...driver.skillKeys!, "extra"] })) };
    await db.update(plugins).set({ manifestJson: changedManifest }).where(eq(plugins.id, pluginId));
    expect((await events()).slice(settled).map(event => event.resourceId)).toEqual([agent.id]);
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true))!.skills).toHaveLength(2);
    const saved = await db.select().from(agents).where(eq(agents.id, agent.id));
    expect(saved[0].adapterConfig).toEqual(agent.adapterConfig);
    await db.delete(companySkills).where(eq(companySkills.id, skill.id));
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true))!.skills).toHaveLength(2);
  });
  it("queues background delivery for inherited defaults and changed environment requirements", async () => {
    const [env] = await db.insert(environments).values({ name: randomUUID(), ...environment }).returning();
    const [agent] = await db.insert(agents).values({ companyId, name: "Inherited worker", adapterType: "paperclip_runner", lifecycleRequiredPluginIds: [pluginId] }).returning();
    const events = () => db.select().from(resourceLifecycleEvents).where(and(eq(resourceLifecycleEvents.companyId, companyId), eq(resourceLifecycleEvents.resourceType, "agent_runtime")));
    let before = (await events()).length;
    await instanceSettingsService(db).update({ defaultEnvironmentId: env.id });
    expect((await events()).slice(before).map(event => event.resourceId)).toEqual([agent.id]);
    await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true);
    before = (await events()).length;
    const [settings] = await db.insert(pluginCompanySettings).values({ companyId, pluginId, enabled: true }).returning();
    for (let change = 0; change < 3; change++) {
      await db.update(pluginCompanySettings).set({ settingsJson: { localFolders: { path: `fixture-${change}` } } }).where(eq(pluginCompanySettings.id, settings.id));
    }
    expect(await events()).toHaveLength(before);
    await db.update(pluginCompanySettings).set({ enabled: false }).where(eq(pluginCompanySettings.id, settings.id));
    expect((await events()).slice(before).map(event => event.resourceId)).toEqual([agent.id]);
    await db.update(pluginCompanySettings).set({ enabled: true }).where(eq(pluginCompanySettings.id, settings.id));
    expect((await events()).slice(before).map(event => event.resourceId)).toEqual([agent.id, agent.id]);
    before = (await events()).length;
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.id, settings.id));
    expect(await events()).toHaveLength(before);
    await expect(db.transaction(async tx => {
      await tx.update(environments).set({ config: { ...environment.config, driverKey: "unrelated" } }).where(eq(environments.id, env.id));
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await events()).toHaveLength(before);
    await db.update(environments).set({ config: { ...environment.config, driverKey: "unrelated" } }).where(eq(environments.id, env.id));
    expect((await events()).slice(before).map(event => event.resourceId)).toEqual([agent.id]);
    expect((await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true))!.skills).toEqual([]);
    before = (await events()).length;
    await instanceSettingsService(db).update({ defaultEnvironmentId: null });
    expect((await events()).slice(before).map(event => event.resourceId)).toEqual([agent.id]);
  });
  it("delivers the required plugin skill and reports a same-name company assignment as shadowed", async () => {
    const name = `plugin-${pluginId}-computer-use`;
    const original = await companySkillService(db).createLocalSkill(companyId, { name, markdown: `---\nname: ${name}\n---\nCompany instructions.\n` });
    const config = { paperclipSkillSync: { desiredSkills: [original.key] } };
    const [env] = await db.insert(environments).values({ name: randomUUID(), ...environment }).returning();
    const [agent] = await db.insert(agents).values({ companyId, name: "Conflicting worker", adapterType: "paperclip_runner", defaultEnvironmentId: env.id,
      lifecycleRequiredPluginIds: [pluginId], adapterConfig: config }).returning();
    const state = await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true);
    const key = `plugin/fixture-${pluginId}/computer-use`;
    expect(state!.skills.map(skill => skill.key)).toEqual([key]);
    expect(state!.shadowedSkills).toEqual([{ key: original.key, shadowedBy: key }]);
    for (const reference of [name, original.key.toUpperCase(), `${name}--${createHash("sha256").update(original.key).digest("hex").slice(0, 10)}`]) {
      const aliased = await environmentSkillConfig(db, companyId, environment, { paperclipSkillSync: { desiredSkills: [reference] } });
      expect(aliased.config).toMatchObject({ paperclipSkillSync: { desiredSkills: [key] } });
      expect(aliased.shadowedSkills).toEqual(state!.shadowedSkills);
    }
    expect((await db.select().from(companySkills).where(eq(companySkills.id, original.id)))[0]).toMatchObject({ markdown: original.markdown, slug: original.slug });
    expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0].adapterConfig).toEqual(config);
    await db.update(agents).set({ defaultEnvironmentId: null }).where(eq(agents.id, agent.id));
    const restored = await pluginAgentRuntimeState(db, pluginId, companyId, agent.id, undefined, true);
    expect(restored!.skills.map(skill => skill.key)).toEqual([original.key]);
    expect(restored!.shadowedSkills).toBeUndefined();
  });
  it("installs plugin skills without discovering bundled skills", async () => {
    const skills = ["second", "third"].map(skillKey => ({ skillKey, displayName: skillKey }));
    await db.update(plugins).set({ manifestJson: { ...manifest, skills: [...manifest.skills!, ...skills],
      environmentDrivers: manifest.environmentDrivers!.map(driver => ({ ...driver, skillKeys: ["computer-use", "second", "third"] })) } }).where(eq(plugins.id, pluginId));
    const readFile = vi.spyOn(fs, "readFile");
    const bundledChecks = () => readFile.mock.calls.filter(([file]) => String(file).endsWith(path.join("skills", "first-task", "SKILL.md"))).length;
    try {
      expect((await environmentSkillConfig(db, companyId, environment, {})).skillKeys).toHaveLength(3);
      expect(bundledChecks()).toBe(0);
      await environmentSkillConfig(db, companyId, environment, {});
      expect(bundledChecks()).toBe(0);
    } finally { readFile.mockRestore(); }
  });
  it("imports the skills in the background when a setup draft is created", async () => {
    const [env] = await db.insert(environments).values({ name: randomUUID(), ...environment, status: "active" }).returning();
    await instanceSettingsService(db).update({ defaultEnvironmentId: env.id });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId: "owner", isInstanceAdmin: true, companyIds: [companyId] }; next(); });
    app.use("/api", agentRoutes(db)); app.use(errorHandler);
    const create = (name: string) => request(app).post(`/api/companies/${companyId}/agents`).send({ name, adapterType: "process", setupId: randomUUID() });
    const installed = () => db.select().from(companySkills).where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));
    try {
      await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, pluginId));
      expect((await create("Unavailable")).status).toBe(201);
      expect(await installed()).toHaveLength(0);
      await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, pluginId));
      const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const lock = db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`environment-skill:${companyId}:${pluginId}:computer-use`}, 0))`);
        held.resolve();
        await release.promise;
      });
      try {
        await held.promise;
        let status: number | undefined;
        void create("Draft").then(response => { status = response.status; });
        await vi.waitFor(() => expect(status).toBe(201), { timeout: 15_000, interval: 50 });
        expect(await installed()).toHaveLength(0);
      } finally { release.resolve(); await lock; }
      await vi.waitFor(async () => expect(await installed()).toHaveLength(1), { timeout: 20_000, interval: 50 });
    } finally { await instanceSettingsService(db).update({ defaultEnvironmentId: null }); }
  });
  it("imports environment skills before returning from direct hire, direct create, and environment update", async () => {
    const [env] = await db.insert(environments).values({ name: randomUUID(), ...environment, status: "active" }).returning();
    await instanceSettingsService(db).update({ defaultEnvironmentId: env.id });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId: "owner", isInstanceAdmin: true, companyIds: [companyId] }; next(); });
    app.use("/api", agentRoutes(db)); app.use(errorHandler);
    const installed = () => db.select().from(companySkills).where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));
    const expectRouteAwaitsSkillInstall = async (
      targetCompanyId: string,
      send: () => Promise<request.Response>,
      expectedStatus: number,
    ) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const lockKey = `environment-skill:${targetCompanyId}:${pluginId}:computer-use`;
      const lock = db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        held.resolve();
        await release.promise;
      });
      let response: request.Response | undefined;
      try {
        await held.promise;
        const pending = send().then(res => {
          response = res;
          return res;
        });
        await vi.waitFor(async () => {
          const waiters = await db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and granted = false`);
          expect(waiters.length).toBeGreaterThan(0);
        }, { timeout: 15_000, interval: 25 });
        expect(response).toBeUndefined();
        release.resolve();
        await lock;
        const res = await pending;
        expect(res.status).toBe(expectedStatus);
        return res;
      } finally {
        release.resolve();
        await lock.catch(() => {});
      }
    };
    try {
      // 1. Direct hire without a prior setup draft awaits skill install before 201.
      await expectRouteAwaitsSkillInstall(
        companyId,
        () => request(app).post(`/api/companies/${companyId}/agent-hires`).send({
          name: "Direct Hire",
          adapterType: "process",
        }),
        201,
      );
      expect(await installed()).toHaveLength(1);
      const runtimeSelection = await environmentSkillConfig(db, companyId, environment, {}, false, true);
      expect(runtimeSelection.skillKeys).toEqual([`plugin/fixture-${pluginId}/computer-use`]);

      // 2. Direct agent creation without setupId awaits skill install before 201,
      //    and still succeeds (201) if the provider plugin is temporarily disabled.
      const peerCompanyId = randomUUID();
      await db.insert(companies).values({ id: peerCompanyId, name: "Peer Direct", issuePrefix: `D${peerCompanyId.slice(0, 6)}` });
      const peerApp = express(); peerApp.use(express.json());
      peerApp.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId: "owner", isInstanceAdmin: true, companyIds: [peerCompanyId] }; next(); });
      peerApp.use("/api", agentRoutes(db)); peerApp.use(errorHandler);
      const peerInstalled = () => db.select().from(companySkills).where(and(eq(companySkills.companyId, peerCompanyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));

      await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, pluginId));
      const disabledRes = await request(peerApp).post(`/api/companies/${peerCompanyId}/agents`).send({
        name: "Disabled Plugin Agent",
        adapterType: "process",
      });
      expect(disabledRes.status).toBe(201);
      expect(await peerInstalled()).toHaveLength(0);

      await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, pluginId));
      await expectRouteAwaitsSkillInstall(
        peerCompanyId,
        () => request(peerApp).post(`/api/companies/${peerCompanyId}/agents`).send({
          name: "Direct Create",
          adapterType: "process",
        }),
        201,
      );
      expect(await peerInstalled()).toHaveLength(1);

      // 3. PATCH /agents/:id changing defaultEnvironmentId to a plugin environment
      //    (and clearing back to an instance default plugin environment) awaits skill install before 200.
      const patchCompanyId = randomUUID();
      await db.insert(companies).values({ id: patchCompanyId, name: "Patch Env", issuePrefix: `P${patchCompanyId.slice(0, 6)}` });
      const [localEnv] = await db.select().from(environments).where(eq(environments.driver, "local"));
      expect(localEnv).toBeTruthy();
      await instanceSettingsService(db).update({ defaultEnvironmentId: null });
      const patchApp = express(); patchApp.use(express.json());
      patchApp.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId: "owner", isInstanceAdmin: true, companyIds: [patchCompanyId] }; next(); });
      patchApp.use("/api", agentRoutes(db)); patchApp.use(errorHandler);
      const patchInstalled = () => db.select().from(companySkills).where(and(eq(companySkills.companyId, patchCompanyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));

      const [switchAgent] = await db.insert(agents).values({
        companyId: patchCompanyId,
        name: "Switch Env Agent",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: localEnv.id,
      }).returning();
      expect(await patchInstalled()).toHaveLength(0);

      await expectRouteAwaitsSkillInstall(
        patchCompanyId,
        () => request(patchApp).patch(`/api/agents/${switchAgent.id}`).send({
          defaultEnvironmentId: env.id,
        }),
        200,
      );
      expect(await patchInstalled()).toHaveLength(1);

      // Clearing defaultEnvironmentId back to null (inheriting instance default) also awaits install.
      const inheritCompanyId = randomUUID();
      await db.insert(companies).values({ id: inheritCompanyId, name: "Inherit Env", issuePrefix: `I${inheritCompanyId.slice(0, 6)}` });
      await instanceSettingsService(db).update({ defaultEnvironmentId: env.id });
      const inheritApp = express(); inheritApp.use(express.json());
      inheritApp.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId: "owner", isInstanceAdmin: true, companyIds: [inheritCompanyId] }; next(); });
      inheritApp.use("/api", agentRoutes(db)); inheritApp.use(errorHandler);
      const inheritInstalled = () => db.select().from(companySkills).where(and(eq(companySkills.companyId, inheritCompanyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));

      const [inheritAgent] = await db.insert(agents).values({
        companyId: inheritCompanyId,
        name: "Inherit Env Agent",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: localEnv.id,
      }).returning();
      expect(await inheritInstalled()).toHaveLength(0);

      await expectRouteAwaitsSkillInstall(
        inheritCompanyId,
        () => request(inheritApp).patch(`/api/agents/${inheritAgent.id}`).send({
          defaultEnvironmentId: null,
        }),
        200,
      );
      expect(await inheritInstalled()).toHaveLength(1);
    } finally { await instanceSettingsService(db).update({ defaultEnvironmentId: null }); }
  });
  it("keeps installations company-scoped and rejects disabled providers", async () => {
    const peerId = randomUUID();
    await db.insert(companies).values({ id: peerId, name: "Peer", issuePrefix: `P${peerId.slice(0, 6)}` });
    await environmentSkillConfig(db, companyId, environment, {});
    await environmentSkillConfig(db, peerId, environment, {});
    const peerSkills = await db.select().from(companySkills).where(and(eq(companySkills.companyId, peerId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));
    expect(peerSkills).toHaveLength(1);
    const skills = await db.select().from(companySkills).where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, `plugin/fixture-${pluginId}/computer-use`)));
    expect(peerSkills[0].id).not.toBe(skills[0].id);
    await db.insert(pluginCompanySettings).values({ companyId, pluginId, enabled: false });
    await expect(environmentSkillConfig(db, companyId, environment, {})).rejects.toMatchObject({ status: 422 });
    expect(await environmentSkillConfig(db, companyId, { driver: "local", config: null }, {})).toEqual({ config: {}, skillKeys: [] });
    expect(await environmentSkillConfig(db, companyId, { ...environment, config: { ...environment.config, driverKey: "unrelated" } }, {})).toEqual({ config: {}, skillKeys: [] });
  });
});
