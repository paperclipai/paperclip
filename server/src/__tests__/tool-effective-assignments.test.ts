import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  agents, applyPendingMigrations, companies, createDb, heartbeatRuns, toolApplications, toolCatalogEntries,
  toolConnections, toolProfileBindings, toolProfileEntries, toolProfiles, type Db,
} from "@paperclipai/db";
import type { ToolProfileEffectiveSummary, ToolProfileEffectiveSummaryView } from "@paperclipai/shared";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "./helpers/full-database-response-capture.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";
import { heartbeatService } from "../services/heartbeat.js";
import { toolAccessService } from "../services/tool-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("effective tool assignments", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("effective-tool-assignments-");
    db = createDb(database.connectionString, { maxConnections: 1 });
  });
  afterEach(async () => { await db.execute(sql`TRUNCATE TABLE companies CASCADE`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Assignments", issuePrefix: `AT${randomUUID().slice(0, 6)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Assigned agent" }).returning();
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, name: "Fixture app", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: company.id, applicationId: application.id,
      name: "Fixture connection", uid: randomUUID(), transport: "mcp_remote", status: "active", enabled: true }).returning();
    const payload = "schema payload ".repeat(4096);
    const entries = await db.insert(toolCatalogEntries).values([
      { name: "read_item", riskLevel: "read" as const },
      { name: "write_item", riskLevel: "write" as const },
      { name: "removed_item", riskLevel: "read" as const, status: "removed" as const },
    ].map(entry => ({ companyId: company.id, applicationId: application.id, connectionId: connection.id,
      ...entry, toolName: entry.name, versionHash: entry.name, inputSchema: { type: "object", description: payload },
      outputSchema: { description: payload }, annotations: { description: payload },
      firstSeenAt: new Date(Date.now() - 86_400_000) }))).returning();
    const [profile] = await db.insert(toolProfiles).values({ companyId: company.id, profileKey: "fixture", name: "Fixture", defaultAction: "deny" }).returning();
    await db.insert(toolProfileBindings).values({ companyId: company.id, profileId: profile.id, targetType: "agent", targetId: agent.id });
    const [read, write, removed] = entries;
    return { company, agent, application, connection, profile, read, write, removed };
  }

  async function compare(f: Awaited<ReturnType<typeof fixture>>) {
    const service = toolAccessService(db);
    const full = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const assignments = await service.getEffectiveToolAssignmentsForAgent(f.company.id, f.agent.id);
    expect(assignments).toEqual({ ...full, allowedTools: full.allowedTools.map(
      ({ id, applicationId, connectionId, toolName }) => ({ id, applicationId, connectionId, toolName }),
    ) });
    const connections = await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id]);
    expect(connections).toEqual({
      installedConnections: full.installedConnections,
      allowedConnectionIds: [...new Set(full.allowedTools.filter(tool => tool.connectionId === f.connection.id).map(tool => tool.connectionId))],
    });
    return { service, full, assignments };
  }

  it.each(["application", "connection", "catalog_entry", "tool_name", "risk_level"] as const)("preserves %s selectors and exclusions", async selectorType => {
    const f = await fixture();
    await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id, selectorType, effect: "include",
      ...(selectorType === "application" ? { applicationId: f.application.id } : {}),
      ...(selectorType === "connection" ? { connectionId: f.connection.id } : {}),
      ...(selectorType === "catalog_entry" ? { catalogEntryId: f.read.id } : {}),
      ...(selectorType === "tool_name" ? { toolName: f.read.toolName } : {}),
      ...(selectorType === "risk_level" ? { riskLevel: "read" as const } : {}),
    });
    await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id,
      selectorType: "catalog_entry", effect: "exclude", catalogEntryId: f.write.id });
    const { full, assignments } = await compare(f);
    expect(assignments.allowedTools.map(tool => tool.id)).toEqual([f.read.id]);
    expect(full.allowedTools[0].inputSchema).toEqual(f.read.inputSchema);
    expect(full.allowedTools[0].outputSchema).toEqual(f.read.outputSchema);
    expect(full.allowedTools[0].annotations).toEqual(f.read.annotations);
  });

  it("keeps exclusions local to each profile when effective profiles grant the same tool", async () => {
    const f = await fixture();
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id,
      selectorType: "catalog_entry", effect: "exclude", catalogEntryId: f.read.id });
    const [second] = await db.insert(toolProfiles).values({ companyId: f.company.id, profileKey: "second", name: "Second", defaultAction: "deny" }).returning();
    await db.insert(toolProfileBindings).values({ companyId: f.company.id, profileId: second.id, targetType: "agent", targetId: f.agent.id });
    const [include] = await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: second.id,
      selectorType: "catalog_entry", effect: "include", catalogEntryId: f.read.id }).returning();
    expect((await compare(f)).assignments.allowedTools.map(tool => tool.id)).toEqual([f.read.id, f.write.id]);
    await db.delete(toolProfileEntries).where(eq(toolProfileEntries.id, include.id));
    expect((await compare(f)).assignments.allowedTools.map(tool => tool.id)).toEqual([f.write.id]);
  });

  it("keeps unresolved exact names and observes changed catalog, profile and binding state", async () => {
    const f = await fixture();
    await db.insert(toolProfileEntries).values([
      { companyId: f.company.id, profileId: f.profile.id, selectorType: "risk_level", effect: "include", riskLevel: "read" },
      { companyId: f.company.id, profileId: f.profile.id, selectorType: "tool_name", effect: "include", toolName: "not_discovered_yet" },
    ]);
    expect((await compare(f)).assignments.allowedToolNames).toEqual(["not_discovered_yet", "read_item"]);
    await db.update(toolCatalogEntries).set({ riskLevel: "write" }).where(eq(toolCatalogEntries.id, f.read.id));
    expect((await compare(f)).assignments.allowedTools).toEqual([]);
    await db.update(toolProfiles).set({ status: "archived" }).where(eq(toolProfiles.id, f.profile.id));
    expect((await compare(f)).assignments.profiles).toEqual([]);
    await db.update(toolProfiles).set({ status: "active", defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    expect((await compare(f)).assignments.allowedTools.map(tool => tool.id)).toEqual([f.read.id, f.write.id]);
    await db.delete(toolProfileBindings).where(eq(toolProfileBindings.profileId, f.profile.id));
    expect((await compare(f)).assignments.allowedTools).toEqual([]);
  });

  it("preserves company bindings and rejects an agent from another company", async () => {
    const f = await fixture();
    await db.update(toolProfileBindings).set({ targetType: "company", targetId: f.company.id }).where(eq(toolProfileBindings.profileId, f.profile.id));
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    expect((await compare(f)).assignments.allowedToolNames).toEqual(["read_item", "write_item"]);
    const [other] = await db.insert(companies).values({ name: "Other", issuePrefix: `OT${randomUUID().slice(0, 6)}` }).returning();
    const [foreign] = await db.insert(agents).values({ companyId: other.id, name: "Foreign" }).returning();
    await expect(toolAccessService(db).getEffectiveToolAssignmentsForAgent(f.company.id, foreign.id)).rejects.toThrow("same company");
    expect((await toolAccessService(db).getEffectiveToolAssignmentsForAgent(other.id, foreign.id)).allowedTools).toEqual([]);
  });

  it("reads small catalog rows from real PostgreSQL while preserving complete public definitions", async () => {
    const f = await fixture();
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    const observed: Array<{ rows: number; bytes: number }> = [];
    const measuredDb = new Proxy(db, { get(target, key) {
      if (key !== "select") return Reflect.get(target, key);
      return (...fields: Parameters<Db["select"]>) => {
        const builder = target.select(...fields), from = builder.from.bind(builder);
        builder.from = ((...args: Parameters<typeof from>) => {
          const selection = from(...args);
          if (args[0] === toolCatalogEntries) {
            const execute = selection.execute.bind(selection);
            selection.execute = async () => {
              const rows = await execute();
              observed.push({ rows: rows.length, bytes: Buffer.byteLength(JSON.stringify(rows)) });
              return rows;
            };
          }
          return selection;
        }) as typeof builder.from;
        return builder;
      };
    } });
    const service = toolAccessService(measuredDb);
    const full = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const summary = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" });
    const assignments = await service.getEffectiveToolAssignmentsForAgent(f.company.id, f.agent.id);
    expect(assignments.allowedTools.map(tool => tool.id)).toEqual(full.allowedTools.map(tool => tool.id));
    expect(summary.allowedTools.map(tool => tool.id)).toEqual(full.allowedTools.map(tool => tool.id));
    expect(observed).toHaveLength(5);
    expect(observed[0].rows).toBe(2);
    expect(observed[0].bytes).toBeLessThan(observed[1].bytes / 100);
    expect(observed[2].rows).toBe(2);
    expect(observed[2].bytes).toBeLessThan(observed[1].bytes / 100);
    expect(observed[3].rows).toBe(2);
    expect(observed[3].bytes).toBeLessThan(observed[1].bytes / 50);
    expect(observed[4].rows).toBe(observed[0].rows);
    expect(observed[4].bytes).toBeLessThan(observed[1].bytes / 100);
    expect(full.allowedTools[0].inputSchema).toEqual(f.read.inputSchema);
  });

  it("hydrates only allowed catalog rows in full mode, skips hydration when zero tools are allowed, and avoids duplicate agent checks", async () => {
    const f = await fixture();
    const unallowedMarker = `unallowed_schema_${randomBytes(32 * 1024).toString("base64")}`;
    await db.insert(toolCatalogEntries).values(
      Array.from({ length: 80 }, (_, index) => ({
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: f.connection.id,
        name: `extra_${index}`,
        toolName: `extra_${index}`,
        versionHash: `extra_${index}`,
        riskLevel: "write" as const,
        description: unallowedMarker,
        inputSchema: { type: "object", description: unallowedMarker },
        outputSchema: { description: unallowedMarker },
        annotations: { description: unallowedMarker },
      })),
    );
    const service = toolAccessService(db);

    {
      const events: Array<Record<string, unknown>> = [], now = Date.now();
      const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
      installDatabaseResponseCapture(db, { toolCatalogEntries, agents }, capture);
      let emptyEffective: Awaited<ReturnType<typeof service.getEffectiveProfilesForAgent>>;
      try {
        emptyEffective = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
      } finally {
        capture.flush();
      }
      expect(emptyEffective!.allowedTools).toEqual([]);
      const catalogSelects = events.filter(
        event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "tool_catalog_entries",
      );
      expect(catalogSelects).toHaveLength(1);
      expect(Number(catalogSelects[0].responseValueBytes)).toBeLessThan(32 * 1024);
      expect(JSON.stringify(events)).not.toContain(unallowedMarker.slice(0, 64));
      const agentSelects = events.filter(
        event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "agents",
      );
      const totalAgentCalls = agentSelects.reduce((sum, entry) => sum + Number(entry.calls ?? 0), 0);
      expect(totalAgentCalls).toBeLessThanOrEqual(2);
    }

    await db.insert(toolProfileEntries).values({
      companyId: f.company.id,
      profileId: f.profile.id,
      selectorType: "catalog_entry",
      effect: "include",
      catalogEntryId: f.read.id,
    });
    {
      const events: Array<Record<string, unknown>> = [], now = Date.now();
      const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
      installDatabaseResponseCapture(db, { toolCatalogEntries }, capture);
      let singleEffective: ToolProfileEffectiveSummary;
      try {
        singleEffective = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
      } finally {
        capture.flush();
      }
      expect(singleEffective!.allowedTools.map(tool => tool.id)).toEqual([f.read.id]);
      expect(singleEffective!.allowedTools[0].inputSchema).toEqual(f.read.inputSchema);
      expect(JSON.stringify(events)).not.toContain(unallowedMarker.slice(0, 64));
    }
  });

  it("serves ?view=summary without reading TOASTed schemas or descriptions while preserving ToolCatalogEntry scalar metadata", async () => {
    const f = await fixture();
    const allowedMarker = `allowed_toast_${randomBytes(48 * 1024).toString("base64")}`;
    await db
      .update(toolCatalogEntries)
      .set({
        title: "Read Item Title",
        description: allowedMarker,
        inputSchema: { type: "object", description: allowedMarker },
        outputSchema: { description: allowedMarker },
        annotations: { description: allowedMarker },
        isReadOnly: true,
      })
      .where(eq(toolCatalogEntries.id, f.read.id));
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));

    const [{ default: express }, { default: request }, { toolAccessRoutes }, { errorHandler }] = await Promise.all([
      import("express"),
      import("supertest"),
      import("../routes/tool-access.js"),
      import("../middleware/error-handler.js"),
    ]);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "local-board",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [f.company.id],
      };
      next();
    });
    app.use("/api", toolAccessRoutes(db));
    app.use(errorHandler);

    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { toolCatalogEntries }, capture);
    let summaryRes: Awaited<ReturnType<ReturnType<typeof request>["get"]>>;
    try {
      summaryRes = await request(app).get(
        `/api/companies/${f.company.id}/tools/profiles/effective/agents/${f.agent.id}?view=summary`,
      );
    } finally {
      capture.flush();
    }

    expect(summaryRes!.status).toBe(200);
    expect(JSON.stringify(events)).not.toContain(allowedMarker.slice(0, 64));
    const readTool = summaryRes!.body.allowedTools.find((tool: { id: string }) => tool.id === f.read.id);
    expect(readTool).toEqual({
      id: f.read.id,
      connectionId: f.connection.id,
      toolName: "read_item",
      title: "Read Item Title",
      riskLevel: "read",
      isReadOnly: true,
      isWrite: false,
      isDestructive: false,
    });
    expect("description" in readTool).toBe(false);
    expect("inputSchema" in readTool).toBe(false);
    expect("versionHash" in readTool).toBe(false);
    expect("schemaHash" in readTool).toBe(false);
    expect(summaryRes!.body.profiles[0]?.entries).toEqual([]);
    expect(summaryRes!.body.profiles[0]?.bindings).toEqual([]);

    const fullRes = await request(app).get(
      `/api/companies/${f.company.id}/tools/profiles/effective/agents/${f.agent.id}`,
    );
    expect(fullRes.status).toBe(200);
    const fullReadTool = fullRes.body.allowedTools.find((tool: { id: string }) => tool.id === f.read.id);
    expect(fullReadTool.description).toBe(allowedMarker);
    expect(fullReadTool.inputSchema).toEqual({ type: "object", description: allowedMarker });
  });
  it("scopes catalog reads, omits rule payloads, and keeps current full definitions", async () => {
    const f = await fixture();
    const bulk = randomBytes(128 * 1024).toString("base64");
    const [rule] = await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id,
      selectorType: "application", effect: "include", applicationId: f.application.id, conditions: { savedRuleMetadata: bulk } }).returning();
    const [unrelated] = await db.insert(toolConnections).values({ companyId: f.company.id, applicationId: f.application.id,
      name: "Other connection", uid: randomUUID(), transport: "mcp_remote", status: "active", enabled: true }).returning();
    await db.insert(toolCatalogEntries).values(Array.from({ length: 100 }, (_, index) => ({ companyId: f.company.id,
      applicationId: f.application.id, connectionId: unrelated.id, name: `other_${index}`, toolName: `other_${index}`, versionHash: `v${index}` })));
    const service = toolAccessService(db);
    const before = await service.getEffectiveToolAssignmentsForAgent(f.company.id, f.agent.id);
    expect(before.allowedTools).toHaveLength(102);
    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { toolCatalogEntries, toolProfileEntries }, capture);
    let scoped: Awaited<ReturnType<typeof service.getConnectionAssignmentsForAgent>>;
    try { scoped = await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id]); }
    finally { capture.flush(); }
    expect(Number(events.at(-1)?.completedQueries)).toBeGreaterThan(0);
    expect(Number(events.at(-1)?.responseValueBytes)).toBeLessThan(16 * 1024);
    const catalogQueries = events.filter(event => event.event === "paperclip.test_db_response_capture.entry.v1"
      && event.table === "tool_catalog_entries" && event.operation === "select");
    expect(catalogQueries).toHaveLength(1);
    expect(catalogQueries[0]).toMatchObject({ calls: 1, rows: 2 });
    expect(scoped!).toEqual({ allowedConnectionIds: [f.connection.id], installedConnections: before.installedConnections });
    expect(JSON.stringify(events)).not.toContain(bulk.slice(0, 64));
    expect((await db.select().from(toolProfileEntries).where(eq(toolProfileEntries.id, rule.id)))[0]).toEqual(rule);
    expect(await service.getEffectiveToolAssignmentsForAgent(f.company.id, f.agent.id)).toEqual(before);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [])).allowedConnectionIds).toEqual([]);
    await db.delete(toolProfileBindings).where(eq(toolProfileBindings.profileId, f.profile.id));
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
  });

  it("omits unrelated rules and bindings while retaining current connection decisions", async () => {
    const f = await fixture();
    const [otherApplication] = await db.insert(toolApplications).values({ companyId: f.company.id, name: "Other app", type: "mcp_http" }).returning();
    const [otherConnection] = await db.insert(toolConnections).values({ companyId: f.company.id, applicationId: otherApplication.id,
      name: "Other connection", uid: randomUUID(), transport: "mcp_remote" }).returning();
    const [otherTool] = await db.insert(toolCatalogEntries).values({ companyId: f.company.id, applicationId: otherApplication.id,
      connectionId: otherConnection.id, name: "other", toolName: "other", versionHash: "other", riskLevel: "destructive" }).returning();
    await db.insert(toolProfileEntries).values(Array.from({ length: 200 }, (_, index) => [
      { selectorType: "application" as const, applicationId: otherApplication.id },
      { selectorType: "connection" as const, connectionId: otherConnection.id },
      { selectorType: "catalog_entry" as const, catalogEntryId: otherTool.id },
      { selectorType: "tool_name" as const, toolName: `unrelated_${index}` },
      { selectorType: "risk_level" as const, riskLevel: "destructive" as const },
    ].map(entry => ({ companyId: f.company.id, profileId: f.profile.id, effect: index % 2 ? "include" as const : "exclude" as const, ...entry }))).flat());
    await db.insert(toolProfileBindings).values(Array.from({ length: 200 }, () => ({ companyId: f.company.id,
      profileId: f.profile.id, targetType: "agent" as const, targetId: randomUUID() })));
    const [include, exclude] = await db.insert(toolProfileEntries).values([
      { companyId: f.company.id, profileId: f.profile.id, selectorType: "connection", effect: "include", connectionId: f.connection.id },
      { companyId: f.company.id, profileId: f.profile.id, selectorType: "catalog_entry", effect: "exclude", catalogEntryId: f.write.id },
    ]).returning();
    const service = toolAccessService(db), before = await compare(f);
    const savedRules = await db.select().from(toolProfileEntries);
    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { toolProfileEntries, toolProfileBindings }, capture);
    try {
      const scoped = await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id]);
      capture.flush();
      const rules = events.filter(event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "tool_profile_entries");
      const bindings = events.filter(event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "tool_profile_bindings");
      expect(rules).toHaveLength(1);
      expect(Number(rules[0].responseValueBytes)).toBeLessThan(4096);
      expect(rules[0]).toMatchObject({ calls: 1, rows: 2 });
      expect(bindings).toHaveLength(1);
      expect(bindings[0]).toMatchObject({ calls: 1, rows: 1 });
      expect(scoped).toEqual({ allowedConnectionIds: [f.connection.id], installedConnections: before.full.installedConnections });
      expect(await db.select().from(toolProfileEntries)).toEqual(savedRules);
      await db.update(toolProfileEntries).set({ effect: "exclude" }).where(eq(toolProfileEntries.id, include.id));
      expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
      await db.delete(toolProfileEntries).where(eq(toolProfileEntries.id, include.id));
      expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
      expect((await db.select().from(toolProfileEntries).where(eq(toolProfileEntries.id, exclude.id)))[0]).toEqual(exclude);
    } finally { capture.flush(); }
  });

  it("preserves null application matches and exact special-character tool names", async () => {
    const f = await fixture(), toolName = "quoted' path\\tool_🙂";
    await db.update(toolCatalogEntries).set({ status: "removed" }).where(eq(toolCatalogEntries.id, f.write.id));
    await db.update(toolCatalogEntries).set({ applicationId: null, toolName }).where(eq(toolCatalogEntries.id, f.read.id));
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    const [rule] = await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id,
      selectorType: "application", applicationId: null, effect: "exclude" }).returning();
    const service = toolAccessService(db);
    expect((await compare(f)).assignments.allowedTools).toEqual([]);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
    await db.update(toolProfileEntries).set({ selectorType: "tool_name", toolName }).where(eq(toolProfileEntries.id, rule.id));
    expect((await compare(f)).assignments.allowedTools).toEqual([]);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
    await db.update(toolProfileEntries).set({ toolName: `${toolName}different` }).where(eq(toolProfileEntries.id, rule.id));
    expect((await compare(f)).assignments.allowedTools.map(tool => tool.id)).toEqual([f.read.id]);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([f.connection.id]);
  });

  it.each(["application", "connection", "catalog_entry", "tool_name", "risk_level"] as const)("denies the connection when a %s exclusion blocks its only active tool", async selectorType => {
    const f = await fixture();
    await db.update(toolCatalogEntries).set({ status: "removed" }).where(eq(toolCatalogEntries.id, f.write.id));
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    const [rule] = await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id, selectorType, effect: "exclude",
      ...(selectorType === "application" ? { applicationId: f.application.id } : {}),
      ...(selectorType === "connection" ? { connectionId: f.connection.id } : {}),
      ...(selectorType === "catalog_entry" ? { catalogEntryId: f.read.id } : {}),
      ...(selectorType === "tool_name" ? { toolName: f.read.toolName } : {}),
      ...(selectorType === "risk_level" ? { riskLevel: "read" as const } : {}),
    }).returning();
    const service = toolAccessService(db);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
    expect((await compare(f)).assignments.allowedTools).toEqual([]);
    await db.delete(toolProfileEntries).where(eq(toolProfileEntries.id, rule.id));
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([f.connection.id]);
  });

  it("filters rules against the catalog rows being evaluated when the catalog changes during the read", async () => {
    const f = await fixture();
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    await db.update(toolCatalogEntries).set({ status: "removed" }).where(eq(toolCatalogEntries.id, f.write.id));
    await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: f.profile.id,
      selectorType: "tool_name", toolName: f.read.toolName, effect: "exclude" });
    let changed = false;
    const changingDb = new Proxy(db, { get(target, key) {
      if (key !== "select") return Reflect.get(target, key);
      return (...fields: Parameters<Db["select"]>) => {
        const builder = target.select(...fields), from = builder.from.bind(builder);
        builder.from = ((...args: Parameters<typeof from>) => {
          const selection = from(...args);
          if (args[0] === toolCatalogEntries) {
            const execute = selection.execute.bind(selection);
            selection.execute = async () => {
              const rows = await execute();
              if (!changed) {
                changed = true;
                await db.update(toolCatalogEntries).set({ toolName: "changed-after-read" }).where(eq(toolCatalogEntries.id, f.read.id));
              }
              return rows;
            };
          }
          return selection;
        }) as typeof builder.from;
        return builder;
      };
    } });
    const service = toolAccessService(changingDb);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([]);
    expect(changed).toBe(true);
    expect((await service.getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [f.connection.id])).allowedConnectionIds).toEqual([f.connection.id]);
  });

  it("keeps other companies' catalog rows out of scoped assignments", async () => {
    const f = await fixture();
    const other = await fixture();
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id));
    expect((await toolAccessService(db).getConnectionAssignmentsForAgent(f.company.id, f.agent.id, [other.connection.id])).allowedConnectionIds).toEqual([]);
    await expect(toolAccessService(db).getConnectionAssignmentsForAgent(f.company.id, other.agent.id, [f.connection.id])).rejects.toThrow("same company");
  });

  it("uses narrow two-step summary hydration, skips company-wide agents scan for agent-only bindings, and overlaps installed-connections resolution", async () => {
    const f = await fixture();
    await db.insert(agents).values(
      Array.from({ length: 15 }, (_, index) => ({
        companyId: f.company.id,
        name: `Peer agent ${index}`,
      })),
    );
    const unallowedSummaryMarker = `unallowed_summary_scalar_${randomBytes(512).toString("hex")}`;
    await db.insert(toolCatalogEntries).values(
      Array.from({ length: 200 }, (_, index) => ({
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: f.connection.id,
        name: `summary_extra_${index}`,
        toolName: `summary_extra_${index}`,
        title: `${unallowedSummaryMarker}_${index}`,
        versionHash: `${unallowedSummaryMarker}_vh_${index}`,
        schemaHash: `${unallowedSummaryMarker}_sh_${index}`,
        quarantineReason: unallowedSummaryMarker,
        riskLevel: "write" as const,
      })),
    );
    const service = toolAccessService(db);

    // 1) Zero allowed tools in ?view=summary: 1 narrow 7-col scan, 0 summary hydration queries, 1 single agent ownership check
    {
      const events: Array<Record<string, unknown>> = [], now = Date.now();
      const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
      installDatabaseResponseCapture(db, { toolCatalogEntries, agents }, capture);
      let emptySummary: ToolProfileEffectiveSummaryView;
      try {
        emptySummary = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" });
      } finally {
        capture.flush();
      }
      expect(emptySummary!.allowedTools).toEqual([]);
      expect(emptySummary!.profiles).toHaveLength(1);
      expect(emptySummary!.profiles[0]!.summary.appliesToAgentCount).toBe(1);
      expect(emptySummary!.profiles[0]!.summary.isCompanyDefault).toBe(false);

      const catalogSelects = events.filter(
        event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "tool_catalog_entries",
      );
      expect(catalogSelects).toHaveLength(1);
      // 200 rows * 4 summary-only scalar fields of ~1KB each would exceed 700KB if summary columns were scanned;
      // narrow 7-column profileCatalogColumns stays under 40KB.
      expect(Number(catalogSelects[0]!.responseValueBytes)).toBeLessThan(48 * 1024);

      const agentSelects = events.filter(
        event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "agents",
      );
      const totalAgentCalls = agentSelects.reduce((sum, entry) => sum + Number(entry.calls ?? 0), 0);
      expect(totalAgentCalls).toBe(1);
    }

    // 2) Two allowed tools in ?view=summary: hydrates ONLY the 2 allowed IDs in sorted toolName order without reading unallowed scalar columns
    const [alphaAllowed] = await db.insert(toolCatalogEntries).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      connectionId: f.connection.id,
      name: "alpha_allowed",
      toolName: "alpha_allowed",
      title: "Alpha Allowed Title",
      versionHash: "alpha_vh",
      riskLevel: "read",
    }).returning();
    await db.insert(toolProfileEntries).values([
      {
        companyId: f.company.id,
        profileId: f.profile.id,
        selectorType: "catalog_entry",
        effect: "include",
        catalogEntryId: f.write.id,
      },
      {
        companyId: f.company.id,
        profileId: f.profile.id,
        selectorType: "catalog_entry",
        effect: "include",
        catalogEntryId: alphaAllowed!.id,
      },
    ]);
    {
      const events: Array<Record<string, unknown>> = [], now = Date.now();
      const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
      installDatabaseResponseCapture(db, { toolCatalogEntries, agents }, capture);
      let allowedSummary: ToolProfileEffectiveSummaryView;
      try {
        allowedSummary = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" });
      } finally {
        capture.flush();
      }
      expect(allowedSummary!.allowedTools.map(tool => tool.toolName)).toEqual(["alpha_allowed", "write_item"]);
      expect(allowedSummary!.allowedTools[0]!.title).toBe("Alpha Allowed Title");

      const catalogSelects = events.filter(
        event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "tool_catalog_entries",
      );
      expect(catalogSelects).toHaveLength(2);
      const totalCatalogBytes = catalogSelects.reduce((sum, entry) => sum + Number(entry.responseValueBytes ?? 0), 0);
      expect(totalCatalogBytes).toBeLessThan(56 * 1024);
      const hydratedSelect = catalogSelects.find(entry => Number(entry.rows) === 2);
      expect(hydratedSelect).toBeDefined();

      const agentSelects = events.filter(
        event => event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "agents",
      );
      const totalAgentCalls = agentSelects.reduce((sum, entry) => sum + Number(entry.calls ?? 0), 0);
      expect(totalAgentCalls).toBe(1);
    }

    // 3) Company binding still counts all 16 company agents identically
    await db
      .update(toolProfileBindings)
      .set({ targetType: "company", targetId: f.company.id })
      .where(eq(toolProfileBindings.profileId, f.profile.id));
    const companyBoundSummary = await service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" });
    expect(companyBoundSummary.profiles[0]!.summary.isCompanyDefault).toBe(true);
    expect(companyBoundSummary.profiles[0]!.summary.appliesToAgentCount).toBe(16);

    // 4) Overlap proof: resolveInstalledConnectionsForAgent starts before assertOptionalAgent settles
    const { createToolProfileResolver } = await import("../services/tool-access/profiles/resolution.js");
    const order: string[] = [];
    let releaseAgentVerify!: () => void;
    const agentVerifyGate = new Promise<void>(resolve => { releaseAgentVerify = resolve; });
    const resolver = createToolProfileResolver(db, {
      assertOptionalAgent: async () => {
        order.push("assertAgent:start");
        await agentVerifyGate;
        order.push("assertAgent:end");
      },
      resolveInstalledConnectionsForAgent: async () => {
        order.push("resolveInstalls:start");
        return [];
      },
      toCatalogEntry: row => row as never,
    });
    await db.delete(toolProfileBindings).where(eq(toolProfileBindings.profileId, f.profile.id));
    const pending = resolver.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" });
    await Promise.resolve();
    expect(order).toContain("resolveInstalls:start");
    releaseAgentVerify();
    const settled = await pending;
    expect(settled.profiles).toEqual([]);

    // 5) Direct install service overlap proof when agentVerified is omitted:
    //    returns installed connections for a valid agent and rejects foreign/missing agents without leaking rows
    const { toolConnectionInstalls } = await import("@paperclipai/db");
    const { createConnectionInstalls } = await import("../services/tool-access/connections/installs.js");
    const { notFound } = await import("../errors.js");
    await db.insert(toolConnectionInstalls).values({
      companyId: f.company.id,
      connectionId: f.connection.id,
      targetType: "company",
      targetId: f.company.id,
    });
    const installsService = createConnectionInstalls(db, {
      now: () => new Date(),
      getConnectionRow: async () => f.connection,
      assertOptionalAgent: async (companyId, agentId, label) => {
        if (!agentId) return;
        const [found] = await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)))
          .limit(1);
        if (!found) throw notFound(`${label} not found`);
      },
    });
    const validInstalls = await installsService.resolveInstalledConnectionsForAgent(f.company.id, f.agent.id);
    expect(validInstalls).toHaveLength(1);
    expect(validInstalls[0]!.id).toBe(f.connection.id);
    await expect(
      installsService.resolveInstalledConnectionsForAgent(f.company.id, randomUUID()),
    ).rejects.toThrow("Tool connection install agent not found");
  });

  it("replays pinned 0550_lovely_morgan_stark.sql concurrently and selects both new indexes sort-free under force_generic_plan", async () => {
    const expectedIndexes = [
      "heartbeat_runs_company_agent_created_id_idx",
      "tool_catalog_entries_company_active_tool_name_idx",
    ] as const;

    const migrationSql = await readFile(
      new URL("../../../packages/db/src/migrations/0550_lovely_morgan_stark.sql", import.meta.url),
      "utf8",
    );
    const migrationHash = createHash("sha256").update(migrationSql).digest("hex");
    const journalTables = await db.$client<{ schema_name: string }[]>`
      SELECT n.nspname AS schema_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = '__drizzle_migrations' AND c.relkind = 'r'
    `;
    const schemaName = journalTables[0]!.schema_name === "public" ? "public" : "drizzle";
    const deleted = await db.$client.unsafe<{ id: number }[]>(
      `DELETE FROM "${schemaName}"."__drizzle_migrations" WHERE hash = $1 RETURNING id`,
      [migrationHash],
    );
    expect(deleted).toHaveLength(1);

    await applyPendingMigrations(database.connectionString);

    const indexRows = await db.$client<{ relname: string; indisvalid: boolean; indisready: boolean; indexdef: string }[]>`
      SELECT c.relname, i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS indexdef
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY(${[...expectedIndexes]}::text[])
      ORDER BY c.relname
    `;
    expect(indexRows).toHaveLength(expectedIndexes.length);
    for (const name of expectedIndexes) {
      expect(indexRows.find((r) => r.relname === name)).toMatchObject({
        relname: name,
        indisvalid: true,
        indisready: true,
      });
    }
    const runsIndexDef = indexRows.find((r) => r.relname === "heartbeat_runs_company_agent_created_id_idx")!.indexdef;
    expect(runsIndexDef).toContain("(company_id, agent_id, created_at DESC, id DESC)");

    const catalogIndexDef = indexRows.find((r) => r.relname === "tool_catalog_entries_company_active_tool_name_idx")!.indexdef;
    expect(catalogIndexDef).toContain("(company_id, tool_name, connection_id)");
    expect(catalogIndexDef).toContain("status = 'active'::text");

    const f = await fixture();
    // Seed multi-company active + removed/quarantined catalog entries so generic planner sees realistic company selectivity
    await db.$client`
      WITH peer_companies AS (
        INSERT INTO companies (name, issue_prefix)
        SELECT 'Catalog Plan Peer ' || c, 'CP' || lpad(c::text, 4, '0')
        FROM generate_series(1, 30) c
        RETURNING id
      ),
      peer_apps AS (
        INSERT INTO tool_applications (company_id, name, type)
        SELECT id, 'Peer App', 'mcp_http' FROM peer_companies
        RETURNING id, company_id
      ),
      peer_conns AS (
        INSERT INTO tool_connections (company_id, application_id, name, uid, transport, status, enabled)
        SELECT company_id, id, 'Peer Conn', gen_random_uuid()::text, 'mcp_remote', 'active', true
        FROM peer_apps
        RETURNING id AS connection_id, company_id, application_id
      ),
      all_conns AS (
        SELECT ${f.connection.id}::uuid AS connection_id, ${f.company.id}::uuid AS company_id, ${f.application.id}::uuid AS application_id
        UNION ALL
        SELECT connection_id, company_id, application_id FROM peer_conns
      )
      INSERT INTO tool_catalog_entries (
        company_id, application_id, connection_id, name, tool_name, status, risk_level, version_hash
      )
      SELECT
        c.company_id,
        c.application_id,
        c.connection_id,
        'plan_tool_' || g,
        'plan_tool_' || lpad(g::text, 4, '0'),
        CASE WHEN g % 4 = 0 THEN 'active' WHEN g % 2 = 1 THEN 'removed' ELSE 'quarantined' END,
        'read',
        'vh_' || g
      FROM all_conns c
      CROSS JOIN generate_series(1, 32) g
    `;

    const peerAgents = await db.insert(agents).values(
      Array.from({ length: 24 }, (_, idx) => ({
        companyId: f.company.id,
        name: `Peer Run Agent ${idx}`,
      })),
    ).returning({ id: agents.id });
    const allRunAgentIds = [f.agent.id, ...peerAgents.map((a) => a.id)];

    // Seed 1,250 heartbeat_runs across 25 company agents with realistic context_snapshot size
    await db.$client`
      WITH agent_pool AS (
        SELECT id, row_number() OVER () - 1 AS idx
        FROM unnest(${allRunAgentIds}::uuid[]) AS id
      )
      INSERT INTO heartbeat_runs (
        company_id, agent_id, scope_kind, runtime_mode, status, cost_accounting_pending, created_at, finished_at, context_snapshot
      )
      SELECT
        ${f.company.id}::uuid,
        ap.id,
        'company',
        'native',
        'succeeded',
        false,
        now() - ((1500 - g) * interval '1 minute'),
        now() - ((1500 - g) * interval '1 minute') + interval '5 seconds',
        jsonb_build_object('padding', repeat('ctx_', 120), 'seq', g)
      FROM generate_series(1, 1250) g
      JOIN agent_pool ap ON ap.idx = (g % ${allRunAgentIds.length})
    `;

    await db.$client.unsafe("ANALYZE tool_catalog_entries, heartbeat_runs, agents, companies");

    const indexScanTypes = new Set(["Index Scan", "Index Only Scan", "Bitmap Index Scan"]);

    // 1) Effective profile active catalog query uses tool_catalog_entries_company_active_tool_name_idx with 0 filtered inactive rows and no Seq Scan
    const catalogCapture = await captureClientQueries(db, () =>
      toolAccessService(db).getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" }),
    );
    const activeCatalogQuery = catalogCapture.queries.find(
      (q) => q.query.includes('from "tool_catalog_entries"') && q.query.includes("status") && q.query.includes("order by"),
    );
    expect(activeCatalogQuery, "expected active tool_catalog_entries ordered query").toBeDefined();
    const catalogPlan = await explainGenericPlan(db, activeCatalogQuery!);
    expect(
      catalogPlan.some((node) => node.index === "tool_catalog_entries_company_active_tool_name_idx" && indexScanTypes.has(node.type)),
      `expected tool_catalog_entries_company_active_tool_name_idx in generic plan: ${JSON.stringify(catalogPlan)}`,
    ).toBe(true);
    expect(
      catalogPlan.some((node) => node.type === "Seq Scan" && node.relation === "tool_catalog_entries"),
      `unexpected Seq Scan on tool_catalog_entries: ${JSON.stringify(catalogPlan)}`,
    ).toBe(false);
    expect(
      catalogPlan.every((node) => node.removed === 0),
      `expected 0 inactive rows removed by filter when using active partial index: ${JSON.stringify(catalogPlan)}`,
    ).toBe(true);

    // 2) Agent listRuns(companyId, agentId, limit, { summary: true }) uses heartbeat_runs_company_agent_created_id_idx
    //    directly under Limit (eliminating the Top-N heap sort over historical runs) with zero Seq Scan
    const runsCapture = await captureClientQueries(db, () =>
      heartbeatService(db).list(f.company.id, f.agent.id, 20, { summary: true }),
    );
    expect(runsCapture.result).toHaveLength(20);
    const agentRunsQuery = runsCapture.queries.find((q) => q.query.includes('from "heartbeat_runs"'));
    expect(agentRunsQuery, "expected heartbeat_runs list query").toBeDefined();
    const runsPlan = await explainGenericPlan(db, agentRunsQuery!);
    const runsPlanTree = await explainGenericPlanTree(db, agentRunsQuery!);
    expect(
      runsPlan.some((node) => node.index === "heartbeat_runs_company_agent_created_id_idx" && indexScanTypes.has(node.type)),
      `expected heartbeat_runs_company_agent_created_id_idx in generic plan: ${JSON.stringify(runsPlan)}`,
    ).toBe(true);
    expect(
      runsPlan.some((node) => node.type === "Seq Scan" && node.relation === "heartbeat_runs"),
      `unexpected Seq Scan on heartbeat_runs: ${JSON.stringify(runsPlan)}`,
    ).toBe(false);
    function findNodeByType(node: Record<string, unknown>, targetType: string): Record<string, unknown> | null {
      if (node["Node Type"] === targetType) return node;
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans) {
          const found = findNodeByType(child as Record<string, unknown>, targetType);
          if (found) return found;
        }
      }
      return null;
    }
    const pagedLimitNode = findNodeByType(runsPlanTree, "Limit");
    expect(pagedLimitNode, "expected Limit node in listRuns plan").not.toBeNull();
    expect(findNodeByType(pagedLimitNode!, "Sort")).toBeNull();

    // 3) Per-agent latest-run lookup uses heartbeat_runs_company_agent_created_id_idx with zero Sort and zero Seq Scan
    const latestRunCapture = await captureClientQueries(db, () =>
      db
        .select({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          createdAt: heartbeatRuns.createdAt,
        })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.agentId, f.agent.id)))
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
        .limit(1),
    );
    expect(latestRunCapture.result).toHaveLength(1);
    const latestRunPlan = await explainGenericPlan(db, latestRunCapture.queries[0]!);
    expect(
      latestRunPlan.some((node) => node.index === "heartbeat_runs_company_agent_created_id_idx" && indexScanTypes.has(node.type)),
      `expected heartbeat_runs_company_agent_created_id_idx in latest-run plan: ${JSON.stringify(latestRunPlan)}`,
    ).toBe(true);
    expect(
      latestRunPlan.some((node) => node.type === "Sort"),
      `unexpected Sort node on latest-run index scan: ${JSON.stringify(latestRunPlan)}`,
    ).toBe(false);
    expect(
      latestRunPlan.some((node) => node.type === "Seq Scan"),
      `unexpected Seq Scan on latest-run index scan: ${JSON.stringify(latestRunPlan)}`,
    ).toBe(false);
  });

  it("view=connections matches full/summary allowedConnectionIds and installedConnections across tool-level include/exclude rules and skips catalog hydration", async () => {
    const f = await fixture();
    const [secondConnection] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Second Connection",
      uid: "second_connection",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    const [excludedOnlyConnection] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.application.id,
      name: "Excluded Connection",
      uid: "excluded_connection",
      transport: "mcp_remote",
      status: "active",
      enabled: true,
    }).returning();
    const [secondTool, excludedTool] = await db.insert(toolCatalogEntries).values([
      {
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: secondConnection.id,
        name: "second_read",
        toolName: "second_read",
        versionHash: "v_second",
        riskLevel: "read",
      },
      {
        companyId: f.company.id,
        applicationId: f.application.id,
        connectionId: excludedOnlyConnection.id,
        name: "blocked_tool",
        toolName: "blocked_tool",
        versionHash: "v_blocked",
        riskLevel: "write",
      },
    ]).returning();

    const [profile] = await db.insert(toolProfiles).values({
      companyId: f.company.id,
      profileKey: "connections-parity",
      name: "Connections Parity",
      defaultAction: "deny",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.company.id,
      profileId: profile.id,
      targetType: "agent",
      targetId: f.agent.id,
      priority: 1,
    });
    // Include f.connection (read + write), secondTool by catalog_entry, and excludedOnlyConnection by connection,
    // then exclude excludedTool by tool_name so excludedOnlyConnection has 0 allowed tools left.
    await db.insert(toolProfileEntries).values([
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "connection",
        effect: "include",
        connectionId: f.connection.id,
      },
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "catalog_entry",
        effect: "include",
        catalogEntryId: secondTool.id,
      },
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "connection",
        effect: "include",
        connectionId: excludedOnlyConnection.id,
      },
      {
        companyId: f.company.id,
        profileId: profile.id,
        selectorType: "tool_name",
        effect: "exclude",
        toolName: excludedTool.toolName,
      },
    ]);

    const service = toolAccessService(db);
    const [full, summary] = await Promise.all([
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id),
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "summary" }),
    ]);
    const connectionsCapture = await captureClientQueries(db, () =>
      service.getEffectiveProfilesForAgent(f.company.id, f.agent.id, { view: "connections" }),
    );

    const expectedConnectionIds = [
      ...new Set(full.allowedTools.map((tool) => tool.connectionId)),
    ].sort((a, b) => a.localeCompare(b));
    const summaryConnectionIds = [
      ...new Set(summary.allowedTools.map((tool) => tool.connectionId)),
    ].sort((a, b) => a.localeCompare(b));

    expect(expectedConnectionIds).toEqual(
      [f.connection.id, secondConnection.id].sort((a, b) => a.localeCompare(b)),
    );
    expect(connectionsCapture.result.allowedConnectionIds).toEqual(expectedConnectionIds);
    expect(connectionsCapture.result.allowedConnectionIds).toEqual(summaryConnectionIds);
    expect(connectionsCapture.result.allowedConnectionIds).not.toContain(excludedOnlyConnection.id);
    expect(connectionsCapture.result.profileIds).toEqual(full.profiles.map((p) => p.id));
    expect(connectionsCapture.result.installedConnections).toEqual(full.installedConnections);

    // Must read tool_catalog_entries only ONCE (lightweight match columns, no second hydration query)
    const catalogQueries = connectionsCapture.queries.filter((q) => q.query.includes('from "tool_catalog_entries"'));
    expect(catalogQueries).toHaveLength(1);
    expect(catalogQueries[0]!.query).not.toContain("input_schema");
    expect(catalogQueries[0]!.query).not.toContain("order by");
  });

});
