import { createLiveAssignedMcpTools } from "../services/native-runtime/live-assigned-mcp-tools.js";
import { CALL_TOOL, SEARCH_TOOL } from "../services/native-runtime/assigned-mcp-tools.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { runAppCatalog } from "../services/native-runtime/run-app-catalog.js";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  connectionGrants, createDb, issues, issueThreadInteractions, toolActionRequests, toolInvocations, toolCatalogEntries, toolConnectionInstalls, toolConnections, toolPolicies, toolProfiles,
} from "@paperclipai/db";
import { grantLegacyPluginTools } from "./helpers/legacy-plugin-tools.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { assignedToolName } from "../services/native-runtime/assigned-mcp-tools.js";
import { orderedRunCandidates, type RunSearchInput } from "../services/run-tool-search.js";
import { discoveryCodec } from "../services/run-tool-reference.js";
import { hashToolValue } from "../services/tool-content-guards.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createListingFixture, recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const secret = "run-search-test";

(support.supported ? describe : describe.skip)("run-scoped app search", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-run-search-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => { await temp?.cleanup(); });

  async function fixture(size = 12, connectionCount = 1, pluginToolDispatcher?: PluginToolDispatcher) {
    const f = await createListingFixture(db, size, { connectionCount });
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const binding = { companyId, agentId, runId: f.run.id, issueId: f.issue.id };
    const connections = await db.select().from(toolConnections).where(eq(toolConnections.companyId, companyId));
    await db.insert(toolConnectionInstalls).values(connections.map(({ id }) => ({
      companyId, connectionId: id, targetType: "company" as const, targetId: companyId,
    })));
    await db.insert(connectionGrants).values(connections.map(({ id }) => ({
      companyId, connectionId: id, kind: "organization" as const, isDefault: true,
    })));
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, companyId));
    await db.delete(toolPolicies).where(eq(toolPolicies.companyId, companyId));
    const recorder = recordingDb(db);
    const calls: unknown[] = [];
    const gateway = createToolGatewayService(recorder.db, {
      pluginToolDispatcher,
      toolActionSigningSecret: secret,
      remoteHttpRequest: async (_url, init) => {
        const { id, method, params } = JSON.parse(String(init.body));
        if (method === "tools/call") calls.push(params);
        return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "done" }] } });
      },
    });
    const session = await gateway.createSession(binding);
    const auth = { ...binding, sessionToken: session.token };
    const search = (args: Partial<RunSearchInput> = {}) => gateway.searchRunTools({ ...auth, query: "", ...args });
    return { ...f, auth, search, recorder, gateway, session, connections, calls };
  }

  it("keeps live connections searchable alongside granted plugins and checks access again on calls", async () => {
    const plugin = {
      name: "fixture:read_status", displayName: "Status", description: "Read a status.", pluginId: "fixture",
      risk: "read" as const, parametersSchema: { type: "object" },
    };
    const listToolsForAgent = vi.fn(() => [plugin]);
    const executeTool = vi.fn(async () => ({ pluginId: "fixture", toolName: "read_status", result: { content: "ready" } }));
    const f = await fixture(3, 1, { listToolsForAgent, executeTool } as unknown as PluginToolDispatcher);
    const connection = await grantLegacyPluginTools(db, f.company.id, "fixture");
    await db.insert(toolPolicies).values({
      companyId: f.company.id, name: "Allow plugin", policyType: "allow", selectors: { toolNames: [plugin.name] },
    });
    const first = await f.search({ limit: 3 });
    expect(first.tools.map(t => t.description)).toEqual(f.entries.map(entry => entry.description));
    expect(first.nextCursor).toBeTruthy();
    const second = await f.search({ cursor: first.nextCursor!, limit: 1 });
    expect(second.tools.map(t => t.name)).toEqual([plugin.name]);
    expect(second.nextCursor).toBeNull();
    const ref = second.tools[0]!.ref;
    const call = { sessionToken: f.auth.sessionToken, runTarget: { ...f.auth, ref }, parameters: {} };
    expect(await f.gateway.isRunToolReadOnly({ ...f.auth, ref })).toBe(true);
    await expect(f.gateway.executeTool(call)).resolves.toMatchObject({ status: "completed" });
    expect(executeTool).toHaveBeenCalledTimes(1);
    listToolsForAgent.mockImplementationOnce(() => { throw new Error("Discovery unavailable"); });
    expect((await f.search()).tools.map(t => t.name)).toEqual(first.tools.map(t => t.name));
    expect((await f.search({ query: "read status" })).tools.map(t => t.name)).toEqual([plugin.name]);
    await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, f.issue.id));
    expect((await f.search({ query: plugin.name })).tools).toEqual([]);
    await expect(f.gateway.executeTool(call)).rejects.toMatchObject({ reasonCode: "run_tool_unavailable" });
    await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, f.issue.id));
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connection.id));
    await expect(f.gateway.executeTool(call)).rejects.toMatchObject({ reasonCode: "run_tool_unavailable" });
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect((await f.search()).tools.map(t => t.name)).toEqual(first.tools.map(t => t.name));
  });

  it("survives deletion of both a previous result and the cursor row, with live insertions on both sides", async () => {
    const f = await fixture();
    const first = await f.search();
    expect(first.tools).toHaveLength(5);
    const cursor = first.nextCursor!;
    expect(cursor).not.toContain("tool_0004");
    await db.delete(toolCatalogEntries).where(inArray(toolCatalogEntries.id, [f.entries[0]!.id, f.entries[4]!.id]));
    const add = (name: string) => ({ ...f.entries[0]!, id: randomUUID(), name, toolName: name, description: name });
    await db.insert(toolCatalogEntries).values([add("aaa"), add("zzz")]);
    const next = await f.search({ cursor, limit: 20 });
    expect(next.tools.map(t => t.description)).toEqual([...f.entries.slice(5).map(row => row.description), "zzz"]);
    expect(next.nextCursor).toBeNull();
    expect((await f.search()).tools[0]?.description).toBe("aaa");
  });

  it("can resume after a long escaped sort key without exposing the key", async () => {
    const f = await fixture();
    const toolName = '"'.repeat(2000);
    await db.update(toolCatalogEntries).set({ toolName }).where(eq(toolCatalogEntries.id, f.entries[0]!.id));
    const first = await f.search({ limit: 1 });
    expect(first.nextCursor!.length).toBeGreaterThan(4096);
    expect(first.nextCursor).not.toContain(toolName);
    expect((await f.search({ cursor: first.nextCursor! })).tools[0]!.description).toBe("Fixture tool 1");
  });

  it("rejects mismatched, malformed and expired cursors and authenticates empty searches", async () => {
    const f = await fixture();
    const { nextCursor: cursor } = await f.search({ query: "   FIXTURE tool " });
    expect((await f.search({ query: "tool Fixture", cursor: cursor! })).tools[0]?.description).toBe("Fixture tool 5");
    const expired = discoveryCodec(secret, f.session, "cursor").seal({ query: hashToolValue([]), expires: 0, position: {} });
    for (const args of [{ cursor: cursor! }, { cursor: "no" }, { cursor: expired }, { cursor: cursor! + "!", query: "fixture tool" }]) {
      await expect(f.search(args)).rejects.toMatchObject({ reasonCode: "run_search_cursor_invalid" });
    }
    const other = await fixture();
    await expect(other.search({ cursor: cursor!, query: "fixture tool" })).rejects.toMatchObject({ reasonCode: "run_search_cursor_invalid" });
    await expect(f.search({ query: "nothing", sessionToken: randomUUID() })).rejects.toMatchObject({ status: 401 });
    await expect(f.search({ query: "nothing", limit: 21 })).rejects.toMatchObject({ status: 400 });
    await expect(f.search({ query: "nothing" })).resolves.toEqual({ tools: [], nextCursor: null });
  });

  it("finds an app action by its gateway suffix, upstream name or words", async () => {
    const f = await fixture();
    await db.update(toolCatalogEntries).set({ toolName: "pull_request_read" })
      .where(eq(toolCatalogEntries.id, f.entries[0]!.id));
    for (const query of ["pull-request-read", "pull_request_read", "pull request read"]) {
      const page = await f.search({ query });
      expect(page.tools.map(tool => tool.name), query).toEqual([expect.stringMatching(/:pull-request-read$/)]);
    }
    expect((await f.search({ query: "---" })).tools).toEqual([]);
  });

  it("finds the exact gateway name and direct alias without treating the alias as a grant", async () => {
    const f = await fixture(30);
    const [direct] = await f.gateway.resolveRunTools({ ...f.auth, catalogEntryIds: [f.entries[29]!.id] });
    const query = assignedToolName(direct!.name);
    const directToolRefs = new Map([[query, direct!.ref]]);
    const byName = await f.search({ query: direct!.name });
    expect(byName.tools.map(tool => tool.name)).toEqual([direct!.name]);
    const byAlias = await f.search({ query, directToolRefs });
    expect(byAlias.tools.map(tool => tool.name)).toEqual([query]);
    expect(byAlias.tools[0]!.description).toBe(byName.tools[0]!.description);
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.companyId, f.company.id));
    expect((await f.search({ query, directToolRefs })).tools).toEqual([]);
  });

  it("continues after a bounded empty page without exposing denied names", async () => {
    const f = await fixture(25);
    await db.insert(toolPolicies).values({
      companyId: f.company.id, name: "Block first page", priority: 1, policyType: "block",
      selectors: { catalogEntryIds: f.entries.slice(0, 20).map(row => row.id) },
    });
    const first = await f.search();
    expect(first.tools).toEqual([]);
    expect(first.nextCursor).toBeTruthy();
    expect(first).toHaveProperty("guidance", expect.stringContaining("nextCursor as cursor"));
    expect(JSON.stringify(first)).not.toContain("tool_0019");
    const next = await f.search({ cursor: first.nextCursor! });
    expect(next.tools.map(t => t.description)).toEqual(f.entries.slice(20).map(row => row.description));
    expect(next.nextCursor).toBeNull();
    expect(next).not.toHaveProperty("guidance");
  });

  it("keeps equal names on two connections distinct and prevents a stale call after revocation", async () => {
    const f = await fixture(6, 2);
    await db.update(toolCatalogEntries).set({ toolName: "same" })
      .where(inArray(toolCatalogEntries.id, f.entries.slice(0, 2).map(t => t.id)));
    const first = await f.search({ query: "same", limit: 1 });
    const second = await f.search({ query: "same", cursor: first.nextCursor!, limit: 1 });
    expect(second.tools[0]!.name).not.toBe(first.tools[0]!.name);
    expect(second.nextCursor).toBeNull();
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.companyId, f.company.id));
    await expect(f.gateway.executeTool({
      sessionToken: f.auth.sessionToken, runTarget: { ...f.auth, ref: first.tools[0]!.ref }, parameters: {},
    })).rejects.toMatchObject({ reasonCode: "run_tool_unavailable" });
  });

  it("does not skip an unconsumed match at the byte limit and binds large schema chunks to the result", async () => {
    const f = await fixture();
    await db.update(toolCatalogEntries).set({ inputSchema: { type: "object", description: "🌿".repeat(5000) } })
      .where(eq(toolCatalogEntries.id, f.entries[0]!.id));
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.search({ maxBytes: 4096, cursor, limit: 20 });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
      if (cursor === undefined) {
        const first = page.tools[0]!;
        expect(first.inputSchemaRef).toBe(first.ref);
        const chunk = { ...f.auth, ref: first.ref, schemaOffset: 0, maxCharacters: 64 };
        expect((await f.gateway.readRunToolSchema(chunk)).nextSchemaOffset).toBe(64);
        await db.update(toolCatalogEntries).set({ inputSchema: {} }).where(eq(toolCatalogEntries.id, f.entries[0]!.id));
        await expect(f.gateway.readRunToolSchema({ ...chunk, schemaOffset: 64 }))
          .rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
      }
      names.push(...page.tools.map(tool => tool.description));
      expect(names.length).toBeLessThanOrEqual(12);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(names).toEqual(f.entries.map(row => row.description));
  });

  it("approves and audits the exact on-demand write before dispatching it once", async () => {
    const f = await fixture();
    const companyId = f.company.id;
    await db.update(toolConnections).set({ config: { ...f.connection.config, onDemandTools: { enabled: true } } })
      .where(eq(toolConnections.id, f.connection.id));
    await db.insert(toolPolicies).values({
      companyId, name: "Review writes", policyType: "require_approval", selectors: { riskLevel: "write" },
    });
    const page = await f.search({ query: "tool_0000" });
    expect(page.tools).toHaveLength(1);
    const [target] = page.tools;
    expect(target!.description).toContain("Requires human approval");
    const call = {
      sessionToken: f.auth.sessionToken, runTarget: { ...f.auth, ref: target!.ref }, parameters: { query: "reviewed" },
    };
    await expect(f.gateway.executeTool(call)).rejects.toMatchObject({ reasonCode: "approval_required" });
    expect(f.calls).toEqual([]);
    const [request] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, companyId));
    await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByUserId: "board-user", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, request!.interactionId!));
    await expect(f.gateway.executeTool({ ...call, approvedActionRequestId: request!.id })).resolves.toMatchObject({ status: "completed" });
    expect(f.calls).toMatchObject([{ name: "tool_0000", arguments: { query: "reviewed" } }]);
    const [audit] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, request!.invocationId));
    expect(audit).toMatchObject({
      toolName: target!.name, connectionId: f.connection.id, catalogEntryId: f.entries[0]!.id, status: "succeeded",
    });
  });

  it("renews one scoped credential for concurrent callers without invalidating references", async () => {
    const f = await fixture();
    const catalog = runAppCatalog(db, f.gateway, f.auth);
    const revoke = vi.spyOn(f.gateway, "revokeSession");
    const first = await catalog.authenticate();
    const [tool] = await f.gateway.resolveRunTools({ ...first, catalogEntryIds: [f.entries[1]!.id] });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.advanceTimersByTime(61 * 60_000);
      const [next, other] = await Promise.all([catalog.authenticate(), catalog.authenticate()]);
      expect(next).toEqual(other);
      expect(next.sessionToken).not.toBe(first.sessionToken);
      expect(revoke).toHaveBeenCalledTimes(1);
      await revoke.mock.results[0]!.value;
      expect(await f.gateway.readRunToolSchema({ ...next, ref: tool!.ref, schemaOffset: 0 })).toMatchObject({ name: tool!.name });
      await expect(f.gateway.searchRunTools({ ...first, query: "" })).rejects.toMatchObject({ reasonCode: "session_revoked" });
    } finally {
      vi.useRealTimers();
      catalog.close();
      revoke.mockRestore();
    }
  });

  it("resolves ranked explicit candidates in batches and skips candidates excluded by policy", async () => {
    const f = await fixture(42);
    await db.insert(toolConnectionInstalls).values({
      companyId: f.company.id, connectionId: f.connection.id, targetType: "agent", targetId: f.agent.id,
    });
    await db.insert(toolPolicies).values({
      companyId: f.company.id, name: "Block the first action", priority: 1, policyType: "block",
      selectors: { catalogEntryId: f.entries[0]!.id },
    });
    const catalog = runAppCatalog(f.recorder.db, f.gateway, f.auth);
    const reserved = [{ name: "reserved" }];
    const first = await catalog.select({ toolCatalog: { maxOperations: 25 } }, reserved);
    expect(first.actions.size).toBeGreaterThan(20);
    expect(first.actions.size).toBeLessThan(25);
    expect([...first.actions.values()].map(t => t.catalogEntryId))
      .toEqual(f.entries.slice(1, first.actions.size + 1).map(t => t.id));
    expect(first.definitions.map(d => d.name)).toEqual([...first.actions.keys()]);
    expect(JSON.stringify(first.definitions)).not.toContain("operationDigest");
    const token = await catalog.authenticate();
    expect(await catalog.authenticate()).toEqual(token);
    catalog.close();
    await expect(catalog.authenticate()).rejects.toThrow("run_tool_session_closed");
  });

  it("advertises both routes, calls directly and retains searchable overflow after fallback", async () => {
    const f = await fixture(10);
    await db.insert(toolConnectionInstalls).values({
      companyId: f.company.id, connectionId: f.connection.id, targetType: "agent", targetId: f.agent.id,
    });
    const binding = { companyId: f.company.id, agentId: f.agent.id, runId: f.run.id, issueId: f.issue.id };
    const apps = createLiveAssignedMcpTools({ db, binding, gateway: f.gateway, budget: { toolCatalog: undefined } });
    const authority = new PaperclipRunnerToolAuthority(db, { ...binding, assignedMcpTools: apps });
    const reserved = authority.definitions().map(d => d.name);
    expect(reserved).toEqual(expect.arrayContaining([SEARCH_TOOL, CALL_TOOL]));
    await authority.prepareDirectTools();
    const names = apps.directToolNames!;
    expect(names).toHaveLength(10);
    expect(authority.definitions().map(d => d.name)).toEqual(expect.arrayContaining([...reserved, ...names]));
    await apps.execute({ tool: names[1]!, arguments: { query: "direct" } });
    expect(f.calls).toMatchObject([{ name: "tool_0001", arguments: { query: "direct" } }]);
    const original = f.entries[1]!;
    await db.update(toolCatalogEntries).set({ versionHash: randomUUID() }).where(eq(toolCatalogEntries.id, original.id));
    await expect(apps.execute({ tool: names[1]!, arguments: {} })).rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    const digest = apps.catalogDigest;
    const refreshed = createLiveAssignedMcpTools({ db, binding, gateway: f.gateway, budget: { toolCatalog: undefined } });
    await refreshed.prepareDirectTools!([]);
    expect(refreshed.catalogDigest).not.toBe(digest);
    expect(refreshed.has(names[1]!)).toBe(false);
    expect(refreshed.has(names[0]!)).toBe(true);
    refreshed.close?.();
    apps.deferDirectTools!();
    expect(apps.catalogDigest).not.toBe(digest);
    expect(authority.definitions().map(d => d.name)).toEqual(reserved);
    expect(apps.has(names[1]!)).toBe(false);
    const page = await apps.execute({ tool: SEARCH_TOOL, arguments: { query: "", limit: 1 } }) as Page;
    expect(page.nextCursor).toBeTruthy();
    expect(page).toHaveProperty("guidance", expect.stringContaining("refine your search"));
    const next = await apps.execute({ tool: SEARCH_TOOL, arguments: { query: "", cursor: page.nextCursor } }) as Page;
    const call = (item: Page["tools"][number]) => ({
      tool: CALL_TOOL, arguments: { name: item.name, ref: item.ref, arguments: { query: "deferred" } },
    });
    const mismatched = call({ ...next.tools[0]!, name: page.tools[0]!.name });
    await expect(apps.execute(mismatched)).rejects.toMatchObject({
      status: 403, reasonCode: "run_tool_unavailable", message: expect.stringContaining("paperclip_search_assigned_tools"),
    });
    expect(f.calls).toHaveLength(1);
    const fresh = await apps.execute({ tool: SEARCH_TOOL, arguments: { query: "tool_0001" } }) as Page;
    const read = call(fresh.tools[0]!);
    expect(await apps.isReadOnlyCall!(read)).toBe(true);
    expect(await apps.isReadOnlyCall!(call(page.tools[0]!))).toBe(false);
    await apps.execute(read);
    expect(f.calls).toHaveLength(2);
    await expect(apps.execute({ tool: CALL_TOOL, arguments: { ...read.arguments, ref: undefined } })).rejects.toThrow();
    await expect(apps.execute({ tool: SEARCH_TOOL, arguments: { query: "", offset: 1 } })).rejects.toThrow();
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.companyId, f.company.id));
    await expect(apps.execute(read)).rejects.toMatchObject({ status: 403 });
    expect(f.calls).toHaveLength(2);
    authority.close();
  });

  type Page = Awaited<ReturnType<ReturnType<typeof createToolGatewayService>["searchRunTools"]>>;

  it("explains conflicting search fields before a corrected lookup", async () => {
    const f = await fixture();
    const apps = createLiveAssignedMcpTools({
      db, binding: f.auth, gateway: f.gateway, budget: { toolCatalog: { appToolDelivery: "deferred" } },
    });
    const search = (args: Record<string, unknown>) => apps.execute({ tool: SEARCH_TOOL, arguments: args });
    const definition = apps.definitions().find(tool => tool.name === SEARCH_TOOL)!;
    expect(definition.description).toMatch(/omit cursor.*first page/i);
    expect(definition.inputSchema).toMatchObject({
      properties: { cursor: { minLength: 1, description: expect.stringMatching(/omit cursor.*nextCursor/i) } },
    });
    await expect(search({ query: "tool", cursor: "" })).rejects.toThrow(/omit cursor/i);
    for (const field of ["query", "cursor", "limit"]) {
      const args = { query: "", schemaTool: "private-ref", [field]: field === "limit" ? 5 : "private-value" };
      await expect(search(args)).rejects.toThrow(
        `assigned_mcp_tool_invalid_arguments: With schemaTool, ${field === "query" ? 'set query to ""' : 'omit ' + field}.`,
      );
    }
    await expect(search({ query: "tool", schemaOffset: 0 })).rejects.toThrow("schemaOffset requires schemaTool");
    expect((await search({ query: "tool_0001" }) as Page).tools).toHaveLength(1);
  });

  it("finds a first grant and rejects stale references across OpenCode schema chunks", async () => {
    const f = await fixture();
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.companyId, f.company.id));
    const apps = createLiveAssignedMcpTools({
      db, binding: f.auth, gateway: f.gateway, budget: { toolCatalog: { appToolDelivery: "deferred" } },
    });
    await apps.prepareDirectTools!(apps.definitions());
    const lookup = () => apps.execute({ tool: SEARCH_TOOL, arguments: { query: "tool_0001" } }) as Promise<Page>;
    expect((await lookup()).tools).toEqual([]);
    await db.insert(toolConnectionInstalls).values({
      companyId: f.company.id, connectionId: f.connection.id, targetType: "agent", targetId: f.agent.id,
    });
    const entry = eq(toolCatalogEntries.id, f.entries[1]!.id);
    await db.update(toolCatalogEntries).set({ inputSchema: { type: "object", description: "x".repeat(40000) } }).where(entry);
    const [item] = (await lookup()).tools;
    expect(item!.inputSchemaRef).toBe(item!.ref);
    const chunk = (schemaOffset: number) => apps.execute({
      tool: SEARCH_TOOL, arguments: { query: "", schemaTool: item!.inputSchemaRef, schemaOffset },
    });
    expect(await chunk(0)).toMatchObject({ nextSchemaOffset: 16384 });
    await db.update(toolCatalogEntries).set({ schemaHash: randomUUID() }).where(entry);
    await expect(chunk(16384)).rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    await expect(apps.execute({ tool: CALL_TOOL, arguments: { name: item!.name, ref: item!.ref, arguments: {} } }))
      .rejects.toMatchObject({ reasonCode: "tool_definition_changed" });
    expect(f.calls).toEqual([]);
    apps.close();
  });

  it("uses an ordered metadata window, including on-demand targets without nested search or name dispatch", async () => {
    const f = await fixture(1969);
    f.recorder.statements.length = 0;
    const catalog = runAppCatalog(f.recorder.db, f.gateway, f.auth);
    expect((await catalog.select({ toolCatalog: undefined }, [])).definitions).toEqual([]);
    expect(f.recorder.statements).toHaveLength(1);
    expect(f.recorder.statements[0]).not.toMatch(/input_schema|output_schema|tool_gateway_sessions/);
    catalog.close();
    await db.update(toolConnections).set({ config: { ...f.connection.config, onDemandTools: { enabled: true } } })
      .where(eq(toolConnections.id, f.connection.id));
    await db.$client.unsafe("analyze tool_catalog_entries");
    const query = orderedRunCandidates(db, f.auth, [], undefined);
    const { sql, params } = query.toSQL();
    expect(sql).not.toContain("input_schema");
    const plan = await db.$client.unsafe("explain (analyze, format json) " + sql, params as string[]);
    expect(plan[0]!["QUERY PLAN"][0].Plan["Actual Rows"]).toBe(21);
    expect(await query).toHaveLength(21);
    const result = await f.search({ query: "MCP tool_1249" });
    expect(result.tools.map(t => t.description)).toEqual(["Fixture tool 1249"]);
    expect(result.nextCursor).toBeNull();
    const reads = f.recorder.statements.filter(s => s.includes('"input_schema"') && s.includes('from "tool_catalog_entries"'));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(s => s.includes("limit"))).toBe(true);
    const target = result.tools[0]!;
    const call = (ref: string) => f.gateway.executeTool({
      sessionToken: f.auth.sessionToken, runTarget: { ...f.auth, ref }, parameters: {},
    });
    await expect(call(target.name)).rejects.toMatchObject({ reasonCode: "run_tool_reference_invalid" });
    await db.insert(toolPolicies).values({
      companyId: f.company.id, name: "Revoke target", priority: 1, policyType: "block",
      selectors: { catalogEntryId: f.entries[1249]!.id },
    });
    expect((await f.search({ query: "tool_1249" })).tools).toEqual([]);
    await expect(call(target.ref)).rejects.toMatchObject({ status: 403 });
    expect(f.calls).toEqual([]);
  });
});
