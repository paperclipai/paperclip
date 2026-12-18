import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionGrants, toolConnections, toolMcpGatewayTokens, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import {
  CACHE_INVALIDATION_PEER_TOPIC,
  attachCacheInvalidationPeerTransport,
  cacheInvalidationBus,
  receivePeerCacheInvalidation,
  type PeerCacheInvalidationEnvelope,
} from "../cache-invalidation-bus.js";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../tool-gateway.js";
import { freezeRawAssignedSchemaSync } from "./assigned-mcp-schema-cache.js";
import {
  ASSIGNED_CATALOG_CACHE_BYTES,
  ASSIGNED_CATALOG_CACHE_ENTRIES,
  ASSIGNED_CATALOG_MAX_SCOPE_IDS,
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
  invalidateAssignedMcpToolsCache,
  registerAssignedMcpGateway,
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

  it("keeps plugin tools out of read-only shared catalogs with otherwise identical descriptors", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const company = `company-${randomUUID()}`;
      const connected = descriptor("shared:read");
      const plugin = { ...connected, providerType: "paperclip_plugin" as const };
      const connectedSession = await session(() => [connected], company, "ask");
      const pluginSession = await session(() => [plugin], company, "ask");
      try {
        expect(connectedSession.definitions()).toHaveLength(1);
        expect(pluginSession.definitions()).toEqual([]);
        expect(await pluginSession.execute({ tool: searchName, arguments: { query: "" } }))
          .toEqual({ tools: [], nextOffset: null });
        await expect(pluginSession.execute({ tool: connectedSession.definitions()[0]!.name as string, arguments: {} }))
          .rejects.toThrow("paperclip_runner_tool_mode_denied");
      } finally {
        connectedSession.close();
        pluginSession.close();
        vi.advanceTimersByTime(ASSIGNED_CATALOG_RETAIN_TTL_MS + 1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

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

describe("cross-peer assigned MCP tool cache invalidation", () => {
  beforeEach(() => {
    cacheInvalidationBus.resetForTests();
    invalidateAssignedMcpToolsCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    cacheInvalidationBus.resetForTests();
    invalidateAssignedMcpToolsCache();
  });

  function makeDescriptors(prefix: string, count: number): ToolGatewayDescriptor[] {
    return Array.from({ length: count }, (_, index) => ({
      ...descriptor(`${prefix}:tool_${index}`),
      parametersSchema: {
        type: "object",
        properties: { [`arg_${index}`]: { type: "string" } },
      },
    }));
  }

  it("evicts retained and shared catalogs across peers scoped by companyId and agentId without disturbing unrelated entries", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const companyA = `co-peer-a-${randomUUID()}`;
    const companyB = `co-peer-b-${randomUUID()}`;
    const listingA1 = () => makeDescriptors("peer-a1", 2);
    const listingA2 = () => makeDescriptors("peer-a2", 2);
    const listingB = () => makeDescriptors("peer-b", 2);

    const makeSession = (
      listing: () => ToolGatewayDescriptor[],
      companyId: string,
      agentId: string,
    ) => {
      const gateway = {
        listToolsForNamedGateway: async () => listing(),
      } as unknown as ToolGatewayService;
      return createAssignedMcpTools({
        gateway,
        gatewayPublicId: `gw-${agentId}`,
        bearerToken: "token",
        companyId,
        agentId,
      });
    };

    const sA1 = await makeSession(listingA1, companyA, "agent-1");
    const sA2 = await makeSession(listingA2, companyA, "agent-2");
    const sB = await makeSession(listingB, companyB, "agent-1");
    const schemaA1Before = sA1.definitions()[0]!.inputSchema;
    const schemaA2Before = sA2.definitions()[0]!.inputSchema;
    const schemaBBefore = sB.definitions()[0]!.inputSchema;
    sA1.close();
    sA2.close();
    sB.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(3);
    expect(vi.getTimerCount()).toBe(3);

    // Receive remote peer invalidation scoped to (companyA, agent-1).
    const recv = receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-web-remote",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "assigned_mcp_tools",
      companyId: companyA,
      agentId: "agent-1",
    });
    expect(recv.applied).toBe(true);
    // Only agent-1 in companyA is evicted and its retention timer is cancelled.
    expect(assignedRetainedCatalogCacheStats().entries).toBe(2);
    expect(vi.getTimerCount()).toBe(2);

    const rebuiltA1 = await makeSession(listingA1, companyA, "agent-1");
    const reusedA2 = await makeSession(listingA2, companyA, "agent-2");
    const reusedB = await makeSession(listingB, companyB, "agent-1");
    expect(rebuiltA1.definitions()[0]!.inputSchema).not.toBe(schemaA1Before);
    expect(reusedA2.definitions()[0]!.inputSchema).toBe(schemaA2Before);
    expect(reusedB.definitions()[0]!.inputSchema).toBe(schemaBBefore);

    rebuiltA1.close();
    reusedA2.close();
    reusedB.close();

    // Company-wide invalidation evicts both agents in companyA, leaving companyB untouched.
    receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-web-remote",
      originSeq: 2,
      emittedAtMs: Date.now(),
      scope: "assigned_mcp_tools",
      companyId: companyA,
    });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("broadcasts local invalidateAssignedMcpToolsCache over HTTP peer transport", async () => {
    const received: PeerCacheInvalidationEnvelope[] = [];
    let onReceived!: () => void;
    const delivered = new Promise<void>((resolve) => {
      onReceived = resolve;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          topic: string;
          payload: PeerCacheInvalidationEnvelope;
        };
        if (parsed.topic === CACHE_INVALIDATION_PEER_TOPIC) {
          received.push(parsed.payload);
          onReceived();
        }
        res.statusCode = 204;
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    try {
      attachCacheInvalidationPeerTransport({
        localBootId: "boot-web-mcp",
        broadcast: async (envelope) => {
          await fetch(`http://127.0.0.1:${addr.port}/internal/peer/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ topic: CACHE_INVALIDATION_PEER_TOPIC, payload: envelope }),
          });
        },
      });

      invalidateAssignedMcpToolsCache({ companyId: "co-http", agentId: "agent-http" });
      await delivered;

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        version: 1,
        originBootId: "boot-web-mcp",
        originSeq: 1,
        scope: "assigned_mcp_tools",
        companyId: "co-http",
        agentId: "agent-http",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("fences slow pre-invalidation catalog builds so stale snapshots never populate shared or retained caches", async () => {
    const company = `co-fence-${randomUUID()}`;
    const staleTools = makeDescriptors("fence", 2);
    let resolveSlowListing!: (tools: ToolGatewayDescriptor[]) => void;

    const slowGateway = {
      listToolsForNamedGateway: () =>
        new Promise<ToolGatewayDescriptor[]>((resolve) => {
          resolveSlowListing = resolve;
        }),
    } as unknown as ToolGatewayService;

    const slowSessionPromise = createAssignedMcpTools({
      gateway: slowGateway,
      gatewayPublicId: "gw-fence",
      bearerToken: "token",
      companyId: company,
      agentId: "agent-fence",
    });

    // Remote invalidation arrives while slowSessionPromise is waiting on listToolsForNamedGateway.
    receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-web-fence",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "assigned_mcp_tools",
      companyId: company,
      agentId: "agent-fence",
    });

    // Slow pre-invalidation session finishes: must NOT populate shared or retained caches!
    resolveSlowListing(staleTools);
    const slowSession = await slowSessionPromise;
    expect(assignedCatalogCacheStats().entries).toBe(0);
    slowSession.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(0);

    // Subsequent session builds fresh catalog and does NOT reuse the fenced snapshot.
    const freshGateway = {
      listToolsForNamedGateway: async () => staleTools.map((tool) => structuredClone(tool)),
    } as unknown as ToolGatewayService;
    const freshSession = await createAssignedMcpTools({
      gateway: freshGateway,
      gatewayPublicId: "gw-fence",
      bearerToken: "token",
      companyId: company,
      agentId: "agent-fence",
    });
    expect(freshSession.definitions()[0]!.inputSchema).not.toBe(slowSession.definitions()[0]!.inputSchema);
    expect(assignedCatalogCacheStats().entries).toBe(1);
    freshSession.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
  });

  it("preserves fail-closed hasUntaggedAgent when an untagged session joins a tagged pending build", async () => {
    const company = `co-untagged-join-${randomUUID()}`;
    const sharedTools = makeDescriptors("untagged-join", 2);
    const gateway = {
      listToolsForNamedGateway: async () => sharedTools.map((tool) => structuredClone(tool)),
    } as unknown as ToolGatewayService;

    // Session 1 has agentId="agent-1"; Session 2 omits agentId and joins Session 1's pending build.
    const [taggedSession, untaggedSession] = await Promise.all([
      createAssignedMcpTools({
        gateway,
        gatewayPublicId: "gw-join",
        bearerToken: "token",
        companyId: company,
        agentId: "agent-1",
      }),
      createAssignedMcpTools({
        gateway,
        gatewayPublicId: "gw-join",
        bearerToken: "token",
        companyId: company,
      }),
    ]);

    expect(taggedSession.definitions()[0]!.inputSchema).toBe(untaggedSession.definitions()[0]!.inputSchema);
    taggedSession.close();
    untaggedSession.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);

    // Invalidating a different agentId must still fail-closed and evict the shared retained catalog
    // because an untagged session joined the build.
    receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-web-untagged",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "assigned_mcp_tools",
      companyId: company,
      agentId: "agent-2",
    });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(0);
  });

  it("automatically publishes assigned_mcp_tools invalidations on Drizzle tool-table write and transaction settlement", async () => {
    const companyA = `co-db-hook-a-${randomUUID()}`;
    const companyB = `co-db-hook-b-${randomUUID()}`;
    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    attachCacheInvalidationPeerTransport({
      localBootId: "boot-web-drizzle",
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });

    let resolveUpdate!: () => void;
    const mockDb = {
      insert: (_table: unknown) => ({
        values: (_row: unknown) => ({
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            Promise.resolve().then(onFulfilled, onRejected),
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            new Promise<void>((resolve) => {
              resolveUpdate = resolve;
            }).then(onFulfilled, onRejected),
        }),
      }),
      transaction: (callback: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          delete: (_table: unknown) => Promise.resolve(),
          rollback: () => {},
        };
        return callback(tx);
      },
    };
    const gateway = {
      listToolsForNamedGateway: async () => makeDescriptors("db-hook", 2),
    } as unknown as ToolGatewayService;
    registerAssignedMcpGateway(mockDb as unknown as Db, gateway);

    // Warm retained catalogs for companyA and companyB.
    const sA = await createAssignedMcpTools({ gateway, gatewayPublicId: "gw-a", bearerToken: "t", companyId: companyA, agentId: "agent-a" });
    const sB = await createAssignedMcpTools({ gateway, gatewayPublicId: "gw-b", bearerToken: "t", companyId: companyB, agentId: "agent-b" });
    sA.close();
    sB.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(2);

    // 1. Scoped insert into toolConnections with companyId evicts only companyA and broadcasts scoped envelope.
    await mockDb.insert(toolConnections).values({ companyId: companyA });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]).toMatchObject({ scope: "assigned_mcp_tools", companyId: companyA });

    // 2. Pending update on toolConnections must NOT broadcast before settlement, and evicts on settlement.
    const pendingUpdate = mockDb.update(toolConnections).set({ status: "revoked" });
    const updatePromise = Promise.resolve(pendingUpdate);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(broadcasted).toHaveLength(1);
    resolveUpdate();
    await updatePromise;
    expect(assignedRetainedCatalogCacheStats().entries).toBe(0);
    expect(broadcasted).toHaveLength(2);
    expect(broadcasted[1]).toMatchObject({ scope: "assigned_mcp_tools" });

    // 3. Transaction deleting connectionGrants publishes on transaction settlement.
    const sB2 = await createAssignedMcpTools({ gateway, gatewayPublicId: "gw-b", bearerToken: "t", companyId: companyB, agentId: "agent-b" });
    sB2.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
    await mockDb.transaction(async (tx) => {
      await (tx as { delete: (table: unknown) => Promise<void> }).delete(connectionGrants);
    });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(0);
    expect(broadcasted).toHaveLength(3);
  });

  it("ignores lastUsedAt timestamp-only updates during discovery while still invalidating on token revocation", async () => {
    const company = `co-last-used-${randomUUID()}`;
    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    attachCacheInvalidationPeerTransport({
      localBootId: "boot-web-discovery",
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });

    const mockDb = {
      insert: (_table: unknown) => ({
        values: (_row: unknown) => ({
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            Promise.resolve().then(onFulfilled, onRejected),
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            Promise.resolve().then(onFulfilled, onRejected),
        }),
      }),
      transaction: (callback: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          update: (_table: unknown) => ({
            set: (_values: unknown) => Promise.resolve(),
          }),
          rollback: () => {},
        };
        return callback(tx);
      },
    };

    // Simulate real listToolsForNamedGateway updating toolMcpGatewayTokens.lastUsedAt during discovery.
    const gateway = {
      listToolsForNamedGateway: async () => {
        await mockDb.update(toolMcpGatewayTokens).set({ lastUsedAt: new Date(), updatedAt: new Date() });
        return makeDescriptors("discovery", 2);
      },
    } as unknown as ToolGatewayService;
    registerAssignedMcpGateway(mockDb as unknown as Db, gateway);

    // Ephemeral token mint insert must not broadcast or invalidate.
    await mockDb.insert(toolMcpGatewayTokens).values({ companyId: company });
    expect(broadcasted).toHaveLength(0);

    // Discovery's lastUsedAt write must NOT fence its own catalog out of shared/retained caches
    // and must NOT broadcast an invalidation to peers!
    const first = await createAssignedMcpTools({ gateway, gatewayPublicId: "gw-disc", bearerToken: "t", companyId: company, agentId: "agent-1" });
    expect(assignedCatalogCacheStats().entries).toBe(1);
    expect(broadcasted).toHaveLength(0);
    first.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);

    // Sequential run reuses the warm retained catalog even while updating lastUsedAt again.
    const second = await createAssignedMcpTools({ gateway, gatewayPublicId: "gw-disc", bearerToken: "t", companyId: company, agentId: "agent-1" });
    expect(second.definitions()[0]!.inputSchema).toBe(first.definitions()[0]!.inputSchema);
    expect(broadcasted).toHaveLength(0);
    second.close();
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);

    // Transactional lastUsedAt update on connectionGrants must also be ignored.
    await mockDb.transaction(async (tx) => {
      await (tx as { update: (t: unknown) => { set: (v: unknown) => Promise<void> } })
        .update(connectionGrants)
        .set({ lastUsedAt: new Date(), updatedAt: new Date() });
    });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);
    expect(broadcasted).toHaveLength(0);

    // Actual token revocation (revokedAt) MUST still invalidate and broadcast!
    await mockDb.update(toolMcpGatewayTokens).set({ revokedAt: new Date(), updatedAt: new Date() });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(0);
    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]).toMatchObject({ scope: "assigned_mcp_tools" });
  });

  it("caps agentIds and gatewayPublicIds metadata at ASSIGNED_CATALOG_MAX_SCOPE_IDS and falls back fail-closed", async () => {
    const company = `co-scope-cap-${randomUUID()}`;
    const sharedTools = makeDescriptors("scope-cap", 1);
    const gateway = {
      listToolsForNamedGateway: async () => sharedTools.map((tool) => structuredClone(tool)),
    } as unknown as ToolGatewayService;

    // Warm and sequentially reuse the same catalog across more distinct agents/gateways than the cap.
    for (let i = 0; i < ASSIGNED_CATALOG_MAX_SCOPE_IDS + 5; i += 1) {
      const s = await createAssignedMcpTools({
        gateway,
        gatewayPublicId: `gw-cap-${i}`,
        bearerToken: "token",
        companyId: company,
        agentId: `agent-cap-${i}`,
      });
      s.close();
    }
    expect(assignedRetainedCatalogCacheStats().entries).toBe(1);

    // Once capped, the entry falls back to fail-closed company-wide matching, so any agent/gateway
    // invalidation for this company evicts it cleanly.
    receivePeerCacheInvalidation({
      version: 1,
      originBootId: "boot-web-cap",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "assigned_mcp_tools",
      companyId: company,
      agentId: "agent-never-seen",
      gatewayPublicId: "gw-never-seen",
    });
    expect(assignedRetainedCatalogCacheStats().entries).toBe(0);
  });

  it("clones unchecked raw schemas from pre-serialized JSON without structuredClone and reports cache hits", () => {
    const raw = { type: "object", properties: { target: { type: "string" } } };
    const serialized = JSON.stringify(raw);
    const bytes = Buffer.byteLength(serialized, "utf8");
    const key = `raw-json-clone-${randomUUID()}`;
    const cloneSpy = vi.spyOn(globalThis, "structuredClone");
    try {
      const first = freezeRawAssignedSchemaSync(key, raw, bytes, serialized);
      expect(first.cacheHit).toBe(false);
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(Object.isFrozen(first.schema)).toBe(true);
      expect(Object.isFrozen((first.schema as { properties: Record<string, unknown> }).properties)).toBe(true);

      raw.properties.target.type = "mutated";
      expect((first.schema as { properties: { target: { type: string } } }).properties.target.type).toBe("string");

      const second = freezeRawAssignedSchemaSync(key, raw, bytes, serialized);
      expect(second.cacheHit).toBe(true);
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("yields to unrelated event-loop callbacks during listing preparation and unchecked raw-schema misses", async () => {
    const company = `co-yield-${randomUUID()}`;
    const listing = Array.from({ length: 4 }, (_, index) => ({
      ...descriptor(`yield-raw:tool_${index}`),
      parametersSchema: sizedSchema(300 * 1024),
    }));
    const gateway = {
      listToolsForNamedGateway: async () => listing,
    } as unknown as ToolGatewayService;

    let clock = 0;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => {
      clock += 10;
      return clock;
    });
    let callbacksRun = 0;
    let building = true;
    const scheduleTick = () => {
      setImmediate(() => {
        if (!building) return;
        callbacksRun += 1;
        if (callbacksRun < 2) {
          scheduleTick();
        }
      });
    };
    scheduleTick();
    try {
      const built = await createAssignedMcpTools({
        gateway,
        gatewayPublicId: `gw-yield-${randomUUID()}`,
        bearerToken: "token",
        companyId: company,
      });
      building = false;
      expect(callbacksRun).toBeGreaterThanOrEqual(2);
      built.close();
    } finally {
      building = false;
      nowSpy.mockRestore();
    }
  });
});
