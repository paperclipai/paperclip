import { randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../../middleware/logger.js";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../tool-gateway.js";
import {
  ASSIGNED_CATALOG_CACHE_BYTES,
  ASSIGNED_CATALOG_CACHE_ENTRIES,
  ASSIGNED_CATALOG_RETAIN_BYTES,
  ASSIGNED_CATALOG_RETAIN_ENTRIES,
  ASSIGNED_CATALOG_RETAIN_TTL_MS,
  ASSIGNED_CATALOG_WARNING_DEDUP_MS,
  ASSIGNED_RAW_SCHEMA_CACHE_BYTES,
  ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES,
  ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES,
  ASSIGNED_TOOL_NAME_CACHE_ENTRIES,
  RUNNER_TOOL_DESCRIPTION_MAX_BYTES,
  assignedCatalogCacheStats,
  assignedRawSchemaCacheStats,
  assignedRetainedCatalogCacheStats,
  assignedSchemaCacheStats,
  assignedToolName,
  assignedToolNameCacheSize,
  createAssignedMcpTools,
} from "./assigned-mcp-tools.js";

function sizedSchema(bytes: number): Record<string, unknown> {
  const marker = randomUUID();
  return { type: "object", description: `${marker}${"x".repeat(Math.max(0, bytes - 80))}`, properties: { name: { type: "string" } } };
}

function descriptor(name: string, risk: ToolGatewayDescriptor["risk"] = "read"): ToolGatewayDescriptor {
  return { name, displayName: name, description: `Use ${name}`, parametersSchema: { type: "object", properties: { query: { type: "string" } } }, pluginId: "fixture", providerType: "mcp_remote_http", risk };
}

describe("shared assigned tool catalogs", () => {
  const searchName = "paperclip_search_assigned_tools";

  function catalog(prefix: string, count: number, schemaBytes = 400): ToolGatewayDescriptor[] {
    return Array.from({ length: count }, (_, index) => {
      const properties: Record<string, unknown> = {};
      for (let field = 0; JSON.stringify(properties).length < schemaBytes; field += 1) {
        properties[`field_${field}`] = { type: "string", description: `${prefix} field ${field} of tool ${index}` };
      }
      return { ...descriptor(`${prefix}:tool_${index}`), parametersSchema: { type: "object", properties, required: ["field_0"] } };
    });
  }

  function session(listing: () => ToolGatewayDescriptor[], companyId?: string, workMode?: "standard" | "ask") {
    const gateway = { listToolsForNamedGateway: async () => listing() } as unknown as ToolGatewayService;
    return createAssignedMcpTools({ gateway, gatewayPublicId: "gateway-fixture", bearerToken: "token", ...(companyId ? { companyId } : {}), ...(workMode ? { workMode } : {}) });
  }

  function schemas(tools: Awaited<ReturnType<typeof createAssignedMcpTools>>) {
    return tools.definitions().map(definition => definition.inputSchema);
  }

  function collectGarbage(): () => void {
    setFlagsFromString("--expose-gc");
    return runInNewContext("gc") as () => void;
  }

  it("expires warm retained catalogs via the scheduled timer and bypasses retention when tools change", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);

      const company = `company-ttl-${randomUUID()}`;
      let current = catalog("ttl", 2);
      const listing = () => current.map(tool => structuredClone(tool));
      const first = await session(listing, company);
      const firstSchemas = schemas(first);
      first.close();
      expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      const reused = await session(listing, company);
      schemas(reused).forEach((schema, index) => expect(schema).toBe(firstSchemas[index]));
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);
      reused.close();

      current = current.slice(1);
      const changed = await session(listing, company);
      expect(changed.definitions()).toHaveLength(1);
      expect(schemas(changed)[0]).not.toBe(firstSchemas[0]);
      changed.close();
      expect(assignedRetainedCatalogCacheStats().entries).toBe(2);
      expect(vi.getTimerCount()).toBe(2);

      vi.advanceTimersByTime(ASSIGNED_CATALOG_RETAIN_TTL_MS + 1);
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);

      const rebuilt = await session(listing, company);
      expect(schemas(rebuilt)[0]).not.toBe(schemas(changed)[0]);
      rebuilt.close();
      expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      vi.setSystemTime(Date.now() + ASSIGNED_CATALOG_RETAIN_TTL_MS + 1);
      const lazilyRebuilt = await session(listing, company);
      expect(schemas(lazilyRebuilt)[0]).not.toBe(schemas(rebuilt)[0]);
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);
      lazilyRebuilt.close();
      vi.advanceTimersByTime(ASSIGNED_CATALOG_RETAIN_TTL_MS + 1);
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps FinalizationRegistry catalog registrations bounded across repeated sequential warm reuses", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const catalogRegistrations = new Map<WeakKey, number>();
    const origRegister = FinalizationRegistry.prototype.register;
    const origUnregister = FinalizationRegistry.prototype.unregister;
    const registerSpy = vi.spyOn(FinalizationRegistry.prototype, "register").mockImplementation(function (this: FinalizationRegistry<unknown>, target, heldValue, unregisterToken) {
      if (heldValue && typeof heldValue === "object" && "catalog" in heldValue && "key" in heldValue) {
        expect(unregisterToken).toBe(target);
        catalogRegistrations.set(target, (catalogRegistrations.get(target) ?? 0) + 1);
      }
      return origRegister.call(this, target, heldValue, unregisterToken);
    });
    const unregisterSpy = vi.spyOn(FinalizationRegistry.prototype, "unregister").mockImplementation(function (this: FinalizationRegistry<unknown>, unregisterToken) {
      catalogRegistrations.delete(unregisterToken);
      return origUnregister.call(this, unregisterToken);
    });
    try {
      const company = `company-reuse-${randomUUID()}`;
      const listing = () => catalog("reuse", 2);
      const first = await session(listing, company);
      const firstSchemas = schemas(first);
      expect([...catalogRegistrations.values()]).toEqual([1]);
      first.close();
      expect(catalogRegistrations.size).toBe(0);

      for (let cycle = 0; cycle < 50; cycle += 1) {
        const next = await session(listing, company);
        schemas(next).forEach((schema, index) => expect(schema).toBe(firstSchemas[index]));
        expect([...catalogRegistrations.values()]).toEqual([1]);
        next.close();
        expect(catalogRegistrations.size).toBe(0);
      }
      vi.advanceTimersByTime(ASSIGNED_CATALOG_RETAIN_TTL_MS + 1);
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      registerSpy.mockRestore();
      unregisterSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("deduplicates compile-budget and uncompilable schema warnings per gateway and catalog within the dedup window", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    try {
      const company = `company-warn-${randomUUID()}`;
      const oversized = { ...descriptor("warn:oversized"), parametersSchema: sizedSchema(600 * 1024) };
      const uncompilable = { ...descriptor("warn:broken"), parametersSchema: { type: "object", properties: { a: { type: "text" } } } };
      const gateway = { listToolsForNamedGateway: async () => [oversized, uncompilable] } as unknown as ToolGatewayService;
      const gatewayA = `gw-a-${randomUUID()}`;
      const gatewayB = `gw-b-${randomUUID()}`;

      const first = await createAssignedMcpTools({ gateway, gatewayPublicId: gatewayA, bearerToken: "token", companyId: company });
      expect(warn).toHaveBeenCalledTimes(2);
      first.close();

      const sequential = await createAssignedMcpTools({ gateway, gatewayPublicId: gatewayA, bearerToken: "token", companyId: company });
      expect(warn).toHaveBeenCalledTimes(2);

      const concurrent = await createAssignedMcpTools({ gateway, gatewayPublicId: gatewayA, bearerToken: "token", companyId: company });
      expect(warn).toHaveBeenCalledTimes(2);

      const otherGateway = await createAssignedMcpTools({ gateway, gatewayPublicId: gatewayB, bearerToken: "token", companyId: company });
      expect(warn).toHaveBeenCalledTimes(4);

      const changedGateway = { listToolsForNamedGateway: async () => [oversized, uncompilable, descriptor("warn:extra")] } as unknown as ToolGatewayService;
      const changed = await createAssignedMcpTools({ gateway: changedGateway, gatewayPublicId: gatewayA, bearerToken: "token", companyId: company });
      expect(warn).toHaveBeenCalledTimes(6);

      sequential.close();
      concurrent.close();
      otherGateway.close();
      changed.close();

      vi.advanceTimersByTime(ASSIGNED_CATALOG_WARNING_DEDUP_MS + 1);
      const afterWindow = await createAssignedMcpTools({ gateway, gatewayPublicId: gatewayA, bearerToken: "token", companyId: company });
      expect(warn).toHaveBeenCalledTimes(8);
      afterWindow.close();
      vi.advanceTimersByTime(ASSIGNED_CATALOG_RETAIN_TTL_MS + 1);
      expect(assignedRetainedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps one catalog in memory for many sessions of the same company and admitted tools", async () => {
    const gc = collectGarbage();
    const company = `company-${randomUUID()}`;
    const listing = () => catalog(`heap-${company}`, 60, 4096);
    const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
    await session(() => catalog("heap-warm-up", 60, 4096), `company-${randomUUID()}`);
    const before = heap();
    const held = [await session(listing, company)];
    const one = heap() - before;
    for (let index = 1; index < 20; index += 1) held.push(await session(listing, company));
    const nineteenMore = heap() - before - one;
    expect(one).toBeGreaterThan(0);
    expect(nineteenMore).toBeLessThan(one * 2);
    const first = schemas(held[0]!);
    for (const tools of held) schemas(tools).forEach((schema, index) => expect(schema).toBe(first[index]));
  }, 30_000);

  it("shares deeply frozen schemas between sessions, including sessions that start together", async () => {
    const company = `company-${randomUUID()}`;
    const listing = () => catalog("together", 3);
    const sessions = await Promise.all([1, 2, 3, 4].map(() => session(listing, company)));
    const first = schemas(sessions[0]!);
    for (const tools of sessions) schemas(tools).forEach((schema, index) => expect(schema).toBe(first[index]));
    for (const definition of sessions[0]!.definitions()) {
      expect(Object.isFrozen(definition)).toBe(true);
      expect(Object.isFrozen((definition.inputSchema as { properties: object }).properties)).toBe(true);
    }
  });

  it("never shares a catalog between companies or without a company", async () => {
    const listing = () => catalog("identical", 3);
    const a = await session(listing, `company-a-${randomUUID()}`);
    const b = await session(listing, `company-b-${randomUUID()}`);
    const unscoped = await session(listing);
    expect(a.definitions()).toEqual(b.definitions());
    schemas(b).forEach((schema, index) => expect(schema).not.toBe(schemas(a)[index]));
    schemas(unscoped).forEach((schema, index) => expect(schema).not.toBe(schemas(a)[index]));
  });

  it("never shares between sessions that were admitted different tools, schemas, descriptions, or risks", async () => {
    const company = `company-${randomUUID()}`;
    const full = await session(() => catalog("differs", 3), company);
    const fewer = await session(() => catalog("differs", 3).slice(1), company);
    const edited = await session(() => catalog("differs", 3).map((tool, index) => index === 0
      ? { ...tool, parametersSchema: { ...tool.parametersSchema, required: ["field_1"] } } : tool), company);
    const described = await session(() => catalog("differs", 3).map(tool => ({ ...tool, description: `${tool.description} now` })), company);
    const riskier = await session(() => catalog("differs", 3).map(tool => ({ ...tool, risk: "write" as const })), company, "ask");
    const fullSchemas = schemas(full);
    expect(fewer.definitions()).toHaveLength(2);
    expect(full.has(String(full.definitions()[0]!.name))).toBe(true);
    expect(fewer.has(String(full.definitions()[0]!.name))).toBe(false);
    for (const schema of schemas(fewer)) expect(fullSchemas).not.toContain(schema);
    expect((edited.definitions()[0]!.inputSchema as { required: string[] }).required).toEqual(["field_1"]);
    expect((full.definitions()[0]!.inputSchema as { required: string[] }).required).toEqual(["field_0"]);
    for (const schema of schemas(edited)) expect(fullSchemas).not.toContain(schema);
    expect(described.definitions().map(tool => tool.description)).toEqual(full.definitions().map(tool => `${tool.description} now`));
    for (const schema of schemas(described)) expect(fullSchemas).not.toContain(schema);
    expect(riskier.definitions()).toEqual([]);
    expect(full.definitions()).toHaveLength(3);
  });

  it("serves a revoked or edited tool from fresh discovery, never from a cached catalog", async () => {
    const company = `company-${randomUUID()}`;
    let current = catalog("revocable", 3);
    const listing = () => current.map(tool => structuredClone(tool));
    const before = await session(listing, company);
    const revokedName = String(before.definitions()[0]!.name);
    current = current.slice(1);
    const after = await session(listing, company);
    expect(after.has(revokedName)).toBe(false);
    expect(after.definitions().map(tool => tool.name)).not.toContain(revokedName);
    const page = await before.execute({ tool: searchName, arguments: { query: "", limit: 20 } }) as { tools: Array<{ name: string }> };
    expect(page.tools.map(tool => tool.name)).not.toContain(revokedName);
    current = current.map(tool => ({ ...tool, parametersSchema: { type: "object", properties: { replaced: { type: "boolean" } } } }));
    const edited = await session(listing, company);
    for (const definition of edited.definitions()) expect(definition.inputSchema).toEqual({ type: "object", properties: { replaced: { type: "boolean" } } });
  });

  it("keeps one session's mutation attempts invisible to every other session", async () => {
    const company = `company-${randomUUID()}`;
    const source = catalog("mutation", 2);
    const listing = () => source;
    const first = await session(listing, company);
    const second = await session(listing, company);
    const snapshot = structuredClone(second.definitions());
    const [definition] = first.definitions() as Array<{ description: string; inputSchema: { properties: Record<string, unknown>; required: string[] } }>;
    expect(() => { definition!.description = "changed"; }).toThrow(TypeError);
    expect(() => { definition!.inputSchema.properties.injected = { type: "string" }; }).toThrow(TypeError);
    expect(() => { definition!.inputSchema.required.push("injected"); }).toThrow(TypeError);
    expect(() => { delete definition!.inputSchema.properties.field_0; }).toThrow(TypeError);
    first.definitions().length = 0;
    (source[0]!.parametersSchema as { properties: Record<string, unknown> }).properties.injected = { type: "string" };
    source[0]!.description = "changed at the source";
    const page = await first.execute({ tool: searchName, arguments: { query: "", limit: 20 } }) as { tools: Array<{ inputSchema: { properties: Record<string, unknown> } }> };
    page.tools[0]!.inputSchema.properties.injected = { type: "string" };
    expect(second.definitions()).toEqual(snapshot);
    expect(first.definitions()).toEqual(snapshot);
  });

  it("releases the hold of a session that is dropped without close, such as a failed or cancelled start", async () => {
    const gc = collectGarbage();
    const company = `company-${randomUUID()}`;
    const listing = () => catalog("dropped", 2);
    const kept = await session(listing, company);
    schemas(await session(listing, company)).forEach((schema, index) => expect(schema).toBe(schemas(kept)[index]));
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      gc();
    }
    const beforeClose = assignedCatalogCacheStats();
    kept.close();
    expect(assignedCatalogCacheStats().entries).toBe(beforeClose.entries - 1);
    expect(assignedCatalogCacheStats().bytes).toBeLessThan(beforeClose.bytes);
    const abandonedCompany = `company-abandoned-${randomUUID()}`;
    const abandonedListing = () => catalog("abandoned", 2);
    const beforeAbandoned = assignedCatalogCacheStats();
    const firstAbandonedSchemas = new WeakRef(schemas(await session(abandonedListing, abandonedCompany))[0]!);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      gc();
    }
    expect(assignedCatalogCacheStats().entries).toBeLessThanOrEqual(beforeAbandoned.entries);
    const freshAbandoned = await session(abandonedListing, abandonedCompany);
    expect(schemas(freshAbandoned)[0]).not.toBe(firstAbandonedSchemas.deref());
    freshAbandoned.close();
  }, 30_000);

  it("retains released catalogs in a bounded warm cache for sequential runs and bounds active catalogs", async () => {
    const company = `company-${randomUUID()}`;
    const start = assignedCatalogCacheStats();
    const listing = () => catalog("released", 2);
    const first = await session(listing, company);
    const second = await session(listing, company);
    expect(assignedCatalogCacheStats().entries).toBe(start.entries + 1);
    expect(assignedCatalogCacheStats().bytes).toBeGreaterThan(start.bytes);
    first.close();
    first.close();
    expect(assignedCatalogCacheStats().entries).toBe(start.entries + 1);
    second.close();
    expect(assignedCatalogCacheStats()).toEqual(start);
    expect(assignedRetainedCatalogCacheStats().entries).toBeGreaterThanOrEqual(1);
    expect(second.definitions()).toHaveLength(2);
    const third = await session(listing, company);
    schemas(third).forEach((schema, index) => expect(schema).toBe(schemas(first)[index]));
    expect(assignedCatalogCacheStats().entries).toBe(start.entries + 1);
    third.close();
    const held = [];
    for (let index = 0; index < ASSIGNED_CATALOG_CACHE_ENTRIES + 5; index += 1) {
      held.push(await session(() => catalog("bounded", 1), `company-bounded-${index}-${randomUUID()}`));
    }
    expect(assignedCatalogCacheStats().entries).toBeLessThanOrEqual(ASSIGNED_CATALOG_CACHE_ENTRIES);
    expect(assignedCatalogCacheStats().bytes).toBeLessThanOrEqual(ASSIGNED_CATALOG_CACHE_BYTES);
    for (const tools of held) tools.close();
    expect(assignedCatalogCacheStats()).toEqual({ entries: 0, bytes: 0 });
    expect(assignedRetainedCatalogCacheStats().entries).toBeLessThanOrEqual(ASSIGNED_CATALOG_RETAIN_ENTRIES);
    expect(assignedRetainedCatalogCacheStats().bytes).toBeLessThanOrEqual(ASSIGNED_CATALOG_RETAIN_BYTES);
  }, 30_000);

  it("reuses deeply frozen canonical nested schemas across catalog misses while isolating top-level identity and blocking mutations", async () => {
    const nestedSource = {
      $schema: "https://json-schema.org/draft/2020-12/schema#",
      type: "object",
      properties: {
        filter: {
          type: "object",
          properties: {
            tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
          },
          required: ["tags"],
        },
      },
      required: ["filter"],
    };
    const makeListing = () => [{
      ...descriptor("shared-nested:query"),
      parametersSchema: structuredClone(nestedSource),
    }];
    const companyA = await session(makeListing, `company-nested-a-${randomUUID()}`);
    const companyB = await session(makeListing, `company-nested-b-${randomUUID()}`);
    const schemaA = schemas(companyA)[0] as {
      $schema: string;
      properties: { filter: { properties: { tags: { items: { enum: string[] } } }; required: string[] } };
      required: string[];
    };
    const schemaB = schemas(companyB)[0] as typeof schemaA;
    expect(schemaA).not.toBe(schemaB);
    expect(schemaA).toEqual(schemaB);
    expect(schemaA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schemaA.properties).toBe(schemaB.properties);
    expect(Object.isFrozen(schemaA)).toBe(true);
    expect(Object.isFrozen(schemaB)).toBe(true);
    expect(Object.isFrozen(schemaA.properties)).toBe(true);
    expect(Object.isFrozen(schemaA.properties.filter)).toBe(true);
    expect(Object.isFrozen(schemaA.properties.filter.properties.tags.items.enum)).toBe(true);
    expect(() => { schemaA.required.push("x"); }).toThrow(TypeError);
    expect(() => { schemaB.properties.filter.properties.tags.items.enum.push("c"); }).toThrow(TypeError);
    companyA.close();
    companyB.close();
  });

  it("handles missing parametersSchema with a deeply frozen default schema and preserves work-mode overlong description filtering", async () => {
    const overlongDescription = "d".repeat(RUNNER_TOOL_DESCRIPTION_MAX_BYTES + 64);
    const listing = () => [
      { ...descriptor("default-schema:read", "read"), parametersSchema: undefined } as unknown as ToolGatewayDescriptor,
      { ...descriptor("overlong:write", "write"), description: overlongDescription },
    ];
    const company = `company-overlong-${randomUUID()}`;
    const standard = await session(listing, company, "standard");
    const ask = await session(listing, company, "ask");
    expect(standard.definitions().map(tool => tool.name)).toEqual(["paperclip_search_assigned_tools", "paperclip_call_assigned_tool"]);
    expect(ask.definitions()).toHaveLength(1);
    const defaultSchema = ask.definitions()[0]!.inputSchema as { type: string; properties: Record<string, unknown> };
    expect(defaultSchema).toEqual({ type: "object", properties: {} });
    expect(Object.isFrozen(defaultSchema)).toBe(true);
    expect(Object.isFrozen(defaultSchema.properties)).toBe(true);
    standard.close();
    ask.close();
  });

  it("keeps assignedToolName, schema admission, and raw schema caches strictly bounded", async () => {
    const sampleName = `mcp.app-gallery-github:list_issues_${randomUUID()}`;
    const firstProjected = assignedToolName(sampleName);
    expect(assignedToolName(sampleName)).toBe(firstProjected);
    const oversizedName = `mcp:${"a".repeat(600)}:${randomUUID()}`;
    expect(assignedToolName(oversizedName)).toBe(assignedToolName(oversizedName));
    for (let index = 0; index < ASSIGNED_TOOL_NAME_CACHE_ENTRIES + 128; index += 1) {
      assignedToolName(`bounded-name-provider-${index}:action_${index}`);
    }
    expect(assignedToolNameCacheSize()).toBeLessThanOrEqual(ASSIGNED_TOOL_NAME_CACHE_ENTRIES);

    const canonicalBatch = Array.from({ length: 36 }, (_, index) => ({
      ...descriptor(`canonical-bounded:tool_${index}`),
      parametersSchema: sizedSchema(500 * 1024),
    }));
    for (let index = 0; index < canonicalBatch.length; index += 1) {
      const entrySession = await session(() => [canonicalBatch[index]!], `company-canonical-${index}-${randomUUID()}`);
      entrySession.close();
    }
    const schemaStats = assignedSchemaCacheStats();
    expect(schemaStats.entries).toBeLessThanOrEqual(ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES);
    expect(schemaStats.bytes).toBeGreaterThan(0);
    expect(schemaStats.bytes).toBeLessThanOrEqual(ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES);

    const rebuiltFirst = await session(() => [structuredClone(canonicalBatch[0]!)], `company-canonical-rebuilt-${randomUUID()}`);
    const rebuiltSchema = schemas(rebuiltFirst)[0] as { description: string; properties: Record<string, unknown> };
    expect(rebuiltSchema).toEqual(canonicalBatch[0]!.parametersSchema);
    expect(Object.isFrozen(rebuiltSchema)).toBe(true);
    expect(Object.isFrozen(rebuiltSchema.properties)).toBe(true);
    rebuiltFirst.close();

    const oversizedListing = Array.from({ length: 16 }, (_, index) => ({
      ...descriptor(`raw-bounded:tool_${index}`),
      parametersSchema: sizedSchema(600 * 1024),
    }));
    const rawSession = await session(() => oversizedListing, `company-raw-${randomUUID()}`);
    const rawStats = assignedRawSchemaCacheStats();
    expect(rawStats.entries).toBeLessThanOrEqual(ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES);
    expect(rawStats.entries).toBeLessThan(oversizedListing.length);
    expect(rawStats.bytes).toBeGreaterThan(0);
    expect(rawStats.bytes).toBeLessThanOrEqual(ASSIGNED_RAW_SCHEMA_CACHE_BYTES);
    rawSession.close();

    const rebuiltRaw = await session(() => [structuredClone(oversizedListing[0]!)], `company-raw-rebuilt-${randomUUID()}`);
    const firstChunk = await rebuiltRaw.execute({
      tool: searchName,
      arguments: { query: "", schemaTool: "raw-bounded:tool_0", schemaOffset: 0 },
    }) as { schemaJson: string; nextSchemaOffset: number | null };
    expect(firstChunk.schemaJson).toContain(String(oversizedListing[0]!.parametersSchema.description).slice(0, 36));
    expect(firstChunk.nextSchemaOffset).not.toBeNull();
    rebuiltRaw.close();
  }, 30_000);
});
