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
  assignedCatalogCacheStats,
  assignedRetainedCatalogCacheStats,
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
});
