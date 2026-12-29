import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections,
  toolProfileBindings, toolProfileEntries, toolProfiles,
} from "@paperclipai/db";
import { readDirectToolCandidates } from "../services/tool-access/profiles/direct-candidates.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("direct tool candidates", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-direct-tools-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => { await temp?.cleanup(); });

  async function fixture() {
    const [company] = await db.insert(companies).values({
      name: "Direct", issuePrefix: `DT${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning();
    const companyId = company!.id;
    const [agent, other] = await db.insert(agents).values(["A", "B"].map(name => ({
      companyId, name, role: "engineer" as const, adapterType: "process" as const,
    }))).returning();
    const agentId = agent!.id;
    const [application] = await db.insert(toolApplications).values({
      companyId, applicationKey: "direct", name: "Direct", type: "mcp_http",
    }).returning();
    const applicationId = application!.id;
    async function connect(names: string[]) {
      const [connection] = await db.insert(toolConnections).values({
        companyId, applicationId, name: randomUUID(), uid: `test/${randomUUID()}`, transport: "mcp_remote", status: "active",
        enabled: true, config: { url: "https://direct.example.test/mcp" },
      }).returning();
      const connectionId = connection!.id;
      const catalog = await db.insert(toolCatalogEntries).values(names.map(name => ({
        companyId, applicationId, connectionId, name, toolName: name, versionHash: "one", inputSchema: { type: "object" },
      }))).returning();
      const install = async (year: number, targetId = agentId) => {
        const [row] = await db.insert(toolConnectionInstalls).values({
          companyId, connectionId, targetId, targetType: targetId === companyId ? "company" : "agent",
          createdAt: new Date(Date.UTC(year, 0, 1)),
        }).returning();
        return row!.id;
      };
      return { connectionId, catalog, install };
    }
    async function bind(key: string, metadata = {}, targetId = agentId) {
      const [profile] = await db.insert(toolProfiles).values({
        companyId, profileKey: key, name: key, defaultAction: "deny", metadata,
      }).returning();
      const profileId = profile!.id;
      await db.insert(toolProfileBindings).values({
        companyId, targetType: targetId === companyId ? "company" : "agent", targetId, profileId,
      });
      return { companyId, profileId };
    }
    const read = (limit = 100) => readDirectToolCandidates(db, { companyId, agentId, limit });
    const names = async () => (await read()).map(tool => tool.toolName);
    return { companyId, agentId, other: other!.id, connect, bind, read, names };
  }

  it("keeps exact grants first and ignores duplicate, inherited and generated app profile entries", async () => {
    const f = await fixture();
    const older = await f.connect(["old", "exact"]);
    const newer = await f.connect(["z", "a"]);
    const shared = await f.connect(["inherited", "named"]);
    await older.install(2001);
    await newer.install(2002);
    await shared.install(2003, f.companyId);
    const generated = await f.bind(`app:${older.connectionId}`, { source: "app_gallery_finish", connectionId: older.connectionId });
    const intent = await f.bind(`connection-intent:${older.connectionId}:${f.agentId}`, {
      source: "connection_intent", connectionId: older.connectionId, agentId: f.agentId,
    });
    const two = await f.bind("two");
    await db.insert(toolProfileEntries).values([
      { ...generated, selectorType: "catalog_entry", catalogEntryId: older.catalog[0]!.id },
      { ...intent, selectorType: "catalog_entry", catalogEntryId: older.catalog[1]!.id },
      { ...two, selectorType: "tool_name", toolName: "named" },
      { ...two, selectorType: "catalog_entry", catalogEntryId: shared.catalog[1]!.id },
      { ...two, selectorType: "risk_level", riskLevel: "read" },
      { ...await f.bind("company", {}, f.companyId), selectorType: "tool_name", toolName: "inherited" },
    ]);
    expect(await f.names()).toEqual(["exact", "named", "a", "z", "old"]);
    expect(await f.read(1)).toEqual([{
      catalogEntryId: older.catalog[1]!.id, toolName: "exact", connectionId: older.connectionId,
    }]);
    await db.update(toolCatalogEntries).set({ versionHash: "two" }).where(eq(toolCatalogEntries.connectionId, older.connectionId));
    await newer.install(2004, f.other);
    expect(await f.names()).toEqual(["exact", "named", "a", "z", "old"]);
  });

  it("orders tied installs deterministically and observes reinstall and inherited-only transitions", async () => {
    const f = await fixture();
    const a = await f.connect(["first"]);
    const b = await f.connect(["second"]);
    const id = await a.install(2000);
    await b.install(2000);
    expect((await f.read()).map(tool => tool.connectionId)).toEqual([a.connectionId, b.connectionId].sort());
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.id, id));
    const fresh = await a.install(2001);
    expect(await f.names()).toEqual(["first", "second"]);
    await a.install(2002, f.companyId);
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.id, fresh));
    expect(await f.names()).toEqual(["second"]);
  });

  it("limits active metadata and respects profile-local exclusions and company boundaries", async () => {
    const f = await fixture();
    const other = await fixture();
    const shared = await f.connect(["blocked", "allowed", "inactive"]);
    await shared.install(2000, f.companyId);
    await shared.install(2001, f.other);
    const profile = await f.bind("custom");
    await db.insert(toolProfileEntries).values([
      ...shared.catalog.map(entry => ({ ...profile, selectorType: "catalog_entry" as const, catalogEntryId: entry.id })),
      { ...profile, selectorType: "tool_name", toolName: "blocked", effect: "exclude" },
    ]);
    await db.update(toolCatalogEntries).set({ status: "quarantined" }).where(eq(toolCatalogEntries.id, shared.catalog[2]!.id));
    expect(await f.names()).toEqual(["allowed"]);
    expect(await readDirectToolCandidates(db, { companyId: other.companyId, agentId: f.agentId, limit: 5 })).toEqual([]);
    const second = await f.bind("second");
    await db.insert(toolProfileEntries).values({ ...second, selectorType: "tool_name", toolName: "blocked" });
    expect(await f.names()).toEqual(["allowed", "blocked"]);
    await db.update(toolProfiles).set({ status: "disabled" }).where(eq(toolProfiles.id, second.profileId));
    expect(await f.names()).toEqual(["allowed"]);
  });

  it("never requests schemas, even on large installs, and skips all reads with no slots", async () => {
    const f = await fixture();
    const app = await f.connect(Array.from({ length: 1000 }, (_, i) => `lookup_${i}`));
    await app.install(2000, f.companyId);
    const execute = vi.spyOn(db, "execute");
    try {
      expect(await f.read(0)).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      expect(await f.read(10)).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
      const query = execute.mock.calls[0]![0];
      const plan = await db.execute(sql`explain (analyze, verbose, format json) ${query}`);
      type Node = { "Actual Loops": number; "Relation Name"?: string; Plans?: Node[] };
      const scans: Node[] = [];
      function visit(node: Node) {
        if (node["Relation Name"] === "tool_catalog_entries") scans.push(node);
        node.Plans?.forEach(visit);
      }
      visit((plan[0]!["QUERY PLAN"] as { Plan: Node }[])[0]!.Plan);
      expect(scans.length).toBeGreaterThan(0);
      for (const scan of scans) expect(scan["Actual Loops"]).toBe(0);
      expect(JSON.stringify(plan)).not.toMatch(/input_schema|output_schema/);
      await app.install(2001);
      expect(await f.read(10)).toHaveLength(10);
    } finally {
      execute.mockRestore();
    }
  });
});
