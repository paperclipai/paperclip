import { randomUUID } from "node:crypto";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  connectionGrants,
  toolConnectionInstalls,
  createDb,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projects,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  toolMcpGatewayTokens,
} from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { ToolAccessDecisionInput } from "@paperclipai/shared";
import {
  createToolAccessDecisionCache,
  toolAccessPolicyService,
} from "../services/tool-access-policy.js";
import { withRunExecutionTiming } from "../services/execution-preparation-timing.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import * as policyModule from "../services/tool-access-policy.js";
import { assignedToolName, createAssignedMcpTools } from "../services/native-runtime/assigned-mcp-tools.js";
import { startOpenCodeMcpBridge } from "../vendor/paperclip-runner/testing.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

import { createListingFixture, recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

describeEmbeddedPostgres("tool gateway listing memory", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tool-gateway-listing-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function measureNamedGatewayListing(fixture: Awaited<ReturnType<typeof createListingFixture>>) {
    const listing = {
      gatewayId: fixture.namedGateway.id,
      bearerToken: fixture.token.token,
    };
    // Warm module-level state so that both measurements take the same path.
    await createToolGatewayService(db).listToolsForNamedGateway(listing);
    const recorder = recordingDb(db);
    const tools = await createToolGatewayService(recorder.db).listToolsForNamedGateway(listing);
    return { tools, statements: recorder.statements, statementParams: recorder.statementParams };
  }

  it("reads only requested live tools while preserving aliases, policy and the current task mode", async () => {
    const f = await createListingFixture(db, 50);
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const connectionId = f.connection.id;
    await db.insert(toolConnectionInstalls).values({ companyId, connectionId, targetType: "agent", targetId: agentId });
    await db.insert(connectionGrants).values({ companyId, connectionId, kind: "organization", isDefault: true });
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, companyId));
    await db.update(toolCatalogEntries).set({ toolName: "tool-0004" }).where(eq(toolCatalogEntries.id, f.entries[5]!.id));
    const gateway = createToolGatewayService(db);
    const binding = { companyId, agentId, runId: f.run.id, issueId: f.issue.id };
    const session = await gateway.createSession(binding);
    const catalogEntryIds = [0, 2, 4].map(index => f.entries[index]!.id);
    const resolve = () => gateway.resolveRunTools({ ...binding, sessionToken: session.token, catalogEntryIds });
    const aliases = (await gateway.listToolsForSession(session.token)).filter(t => catalogEntryIds.includes(t.catalogEntryId!));
    const live = await resolve();
    expect(live.map(t => t.catalogEntryId).sort()).toEqual([catalogEntryIds[0], catalogEntryIds[2]].sort());
    expect(live.map(t => t.name)).toEqual(aliases.map(t => t.name));
    await db.update(toolConnections).set({ config: { ...f.connection.config, onDemandTools: { enabled: true } } })
      .where(eq(toolConnections.id, connectionId));
    const exact = await resolve();
    expect(exact.map(t => t.name)).toEqual(live.map(t => t.name));
    expect(exact.every(t => t.providerMetadata?.onDemandTools)).toBe(true);
    expect((await gateway.listToolsForSession(session.token)).map(t => t.name)).toContain("search_tools");
    await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, binding.issueId));
    expect((await resolve()).map(t => t.catalogEntryId)).toEqual([catalogEntryIds[2]]);
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId));
    expect(await resolve()).toEqual([]);
  });

  it("keeps alias reads paired to the candidate connection even with many matching Unicode names", async () => {
    const f = await createListingFixture(db, 11, { connectionCount: 11 });
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const entries = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.companyId, companyId));
    await db.insert(toolConnectionInstalls).values(entries.map(({ connectionId }) => ({
      companyId, connectionId, targetType: "agent" as const, targetId: agentId,
    })));
    await db.insert(connectionGrants).values(entries.map(({ connectionId }) => ({
      companyId, connectionId, kind: "organization" as const, isDefault: true,
    })));
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.companyId, companyId));
    const copies = entries.flatMap(({ connectionId }) => entries.filter(t => t.connectionId !== connectionId)
      .map(t => ({ ...t, id: randomUUID(), connectionId })));
    const multilingual = Array.from({ length: 110 }, (_, index) => ({
      ...entries[0]!, id: randomUUID(), name: "unicode" + index, toolName: "工具_" + index,
    }));
    await db.insert(toolCatalogEntries).values([...copies, ...multilingual]);
    const gateway = createToolGatewayService(db);
    const binding = { companyId, agentId, runId: f.run.id, issueId: f.issue.id };
    const session = await gateway.createSession(binding);
    const tools = await gateway.resolveRunTools({
      ...binding, sessionToken: session.token, catalogEntryIds: [...entries.map(t => t.id), multilingual[0]!.id],
    });
    expect(tools).toHaveLength(11);
    expect(tools.map(t => t.catalogEntryId)).toContain(multilingual[0]!.id);
  });

  it("does not load task text when authenticating a named gateway listing", async () => {
    const fixture = await createListingFixture(db, 3);
    const { statements } = await measureNamedGatewayListing(fixture);
    const runReads = statements.filter((query) => query.includes('from "heartbeat_runs"'));
    expect(runReads.length).toBeGreaterThan(0);
    expect(runReads.filter((query) => /"context_snapshot"\s*(?:,|from\b)/.test(query))).toEqual([]);
  });

  it("stops an abandoned listing before catalog reads", async () => {
    const fixture = await createListingFixture(db, 3);
    const recorder = recordingDb(db);
    const controller = new AbortController();
    controller.abort();
    await expect(createToolGatewayService(recorder.db).listToolsForNamedGateway({
      gatewayId: fixture.namedGateway.id, bearerToken: fixture.token.token,
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(recorder.statements.some((query) => query.includes('from "tool_catalog_entries"'))).toBe(false);
  });

  it("records a fixed-size discovery summary instead of all tool names", async () => {
    const fixture = await createListingFixture(db, 50);
    const { tools } = await measureNamedGatewayListing(fixture);
    const events = await db.select().from(activityLog).where(eq(activityLog.runId, fixture.run.id));
    const event = events.find((row) => row.action === "tool_gateway.discovery");
    expect(event?.details).toMatchObject({
      visibleToolCount: tools.length, visibleToolsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(event?.details).not.toHaveProperty("visibleTools");
  });

  it("keeps query growth bounded with several connections", async () => {
    const small = await createListingFixture(db, 50, { connectionCount: 4 });
    const large = await createListingFixture(db, 500, { connectionCount: 4 });
    const smallListing = await measureNamedGatewayListing(small);
    const largeListing = await measureNamedGatewayListing(large);
    expect(largeListing.statements.length).toBe(smallListing.statements.length);
    expect(largeListing.statements.length).toBeLessThan(100);
    expect(largeListing.tools.filter((tool) => tool.catalogEntryId)).toHaveLength(498);
  });

  it("returns a targeted OpenCode search without waiting for unrelated policy checks", async () => {
    const fixture = await createListingFixture(db, 20);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };
    const expected = (await createToolGatewayService(db).listToolsForNamedGateway(auth))
      .find((tool) => tool.catalogEntryId === fixture.entries[3]!.id)!;
    const resultName = assignedToolName(expected.name);
    const unrelated = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const matching = Promise.withResolvers<void>();
    const releaseMatching = Promise.withResolvers<void>();
    let armed = false;
    let holdMatching = false;
    const createPolicyService = policyModule.toolAccessPolicyService;
    const factory = vi.spyOn(policyModule, "toolAccessPolicyService").mockImplementation((...args) => {
      const service = createPolicyService(...args);
      return { ...service, async decide(input, options) {
        if (armed && input.request.catalogEntryId === fixture.entries[4]!.id) {
          unrelated.resolve();
          await release.promise;
        }
        if (holdMatching && input.request.catalogEntryId === expected.catalogEntryId) {
          matching.resolve();
          await releaseMatching.promise;
        }
        return service.decide(input, options);
      } };
    });
    const gateway = createToolGatewayService(db);
    factory.mockRestore();
    const assigned = await createAssignedMcpTools({ ...auth, gateway, delivery: "on_demand" });
    const bridge = await startOpenCodeMcpBridge({ tools: assigned.definitions(), handler: (call) => assigned.execute(call) });
    let id = 0;
    const search = async () => {
      const response = await fetch(bridge.url, {
        method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: {
          name: "paperclip_search_assigned_tools", arguments: { query: resultName },
        } }),
      });
      const { result } = await response.json();
      expect(result.isError).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };
    try {
      armed = true;
      const pending = search();
      const first = await Promise.race([pending.then(() => "result"), unrelated.promise.then(() => "unrelated policy")]);
      release.resolve();
      const page = await pending;
      expect(first).toBe("result");
      expect(page).toEqual({ tools: [expect.objectContaining({ name: resultName, description: expect.stringContaining("approval") })], nextOffset: null });
      holdMatching = true;
      const pendingMatching = search();
      const firstMatching = await Promise.race([pendingMatching.then(() => "result"), matching.promise.then(() => "matching policy")]);
      releaseMatching.resolve();
      expect(await pendingMatching).toEqual(page);
      expect(firstMatching).toBe("matching policy");
      await db.insert(toolPolicies).values({
        companyId: fixture.company.id, name: `Revoke search result ${randomUUID()}`, policyType: "block",
        priority: 5, selectors: { catalogEntryId: fixture.entries[3]!.id },
      });
      expect(await search()).toEqual({ tools: [], nextOffset: null });
    } finally {
      release.resolve();
      releaseMatching.resolve();
      await bridge.close();
      assigned.close();
    }
  });

  it("lists virtual search only for matching candidates with an authorized on-demand target", async () => {
    const fixture = await createListingFixture(db, 6, { connectionCount: 2 });
    await db.update(toolConnections)
      .set({ config: { ...fixture.connection.config, onDemandTools: { enabled: true } } })
      .where(eq(toolConnections.id, fixture.connection.id));
    const gateway = createToolGatewayService(db);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };
    const names = async (candidateToolNames?: string[]) => (await gateway.listToolsForNamedGateway({
      ...auth, candidateToolNames,
    })).map((tool) => tool.name);
    const directTool = (await gateway.listToolsForNamedGateway(auth))
      .find((tool) => tool.catalogEntryId === fixture.entries[5]!.id);
    expect(directTool).toBeDefined();
    expect(await names()).toContain("search_tools");
    expect(await names(["search_tools"])).toEqual(["search_tools"]);
    expect(await names([directTool!.name])).toEqual([directTool!.name]);

    await db.insert(toolPolicies).values({
      companyId: fixture.company.id, name: `Block on-demand targets ${randomUUID()}`, policyType: "block",
      priority: 5, selectors: { connectionId: fixture.connection.id },
    });
    expect(await names(["search_tools"])).toEqual([]);
  });

  it("cleans expired named tokens in bounded batches and retains valid tokens", async () => {
    const fixture = await createListingFixture(db, 3);
    const service = createToolGatewayService(db);
    const expired = await service.createNamedGatewayToken({
      companyId: fixture.company.id, gatewayId: fixture.namedGateway.id,
      body: { name: "Expired test token", clientLabel: "test", ownerNote: "test" },
    });
    const now = new Date();
    await db.update(toolMcpGatewayTokens).set({ expiresAt: new Date(now.getTime() - 1) })
      .where(eq(toolMcpGatewayTokens.id, expired.id));
    await service.cleanupExpiredSessions({ now });
    expect(await db.select().from(toolMcpGatewayTokens).where(eq(toolMcpGatewayTokens.id, expired.id))).toEqual([]);
    expect(await db.select().from(toolMcpGatewayTokens).where(eq(toolMcpGatewayTokens.id, fixture.token.id))).toHaveLength(1);
    await expect(service.cleanupExpiredSessions({ now })).resolves.toMatchObject({ deletedCount: 0 });
  });

  it("completes an admitted listing after token expiry cleanup without losing its audit", async () => {
    const fixture = await createListingFixture(db, 6);
    const service = createToolGatewayService(db);
    let started!: () => void;
    let resume!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (work, config) => {
      started();
      await gate;
      return transaction(work, config);
    });
    const listing = service.listToolsForNamedGateway({ gatewayId: fixture.namedGateway.id, bearerToken: fixture.token.token });
    const outcome = listing.then((tools) => ({ tools }), (error: unknown) => ({ error }));
    try {
      await admitted;
      await db.update(toolMcpGatewayTokens).set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(toolMcpGatewayTokens.id, fixture.token.id));
      await service.cleanupExpiredSessions();
      resume();
      const result = await outcome;
      expect(result).not.toHaveProperty("error");
      expect("tools" in result && result.tools.length).toBeGreaterThan(0);
      const audits = await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.company.id));
      expect(audits.some((audit) => audit.action === "tool_gateway.discovery")).toBe(true);
      await expect(service.listToolsForNamedGateway({ gatewayId: fixture.namedGateway.id, bearerToken: fixture.token.token }))
        .rejects.toMatchObject({ status: 401 });
    } finally {
      resume();
      await outcome;
      spy.mockRestore();
    }
  });

  it("keeps the query count of a named gateway listing constant from 50 to 500 catalog tools", async () => {
    const small = await createListingFixture(db, 50);
    const large = await createListingFixture(db, 500);

    const smallListing = await measureNamedGatewayListing(small);
    const largeListing = await measureNamedGatewayListing(large);

    const connectedTools = (listing: typeof smallListing, connectionId: string) =>
      listing.tools.filter((tool) => tool.connectionId === connectionId);
    // One tool is excluded by the gateway profile and one is blocked by policy.
    expect(connectedTools(smallListing, small.connection.id)).toHaveLength(48);
    expect(connectedTools(largeListing, large.connection.id)).toHaveLength(498);
    expect(connectedTools(smallListing, small.connection.id).map((tool) => tool.catalogEntryId))
      .not.toContain(small.entries[1]!.id);
    expect(connectedTools(smallListing, small.connection.id).map((tool) => tool.catalogEntryId))
      .not.toContain(small.entries[2]!.id);
    const approvalTool = connectedTools(smallListing, small.connection.id)
      .find((tool) => tool.catalogEntryId === small.entries[0]!.id);
    expect(approvalTool?.description).toMatch(/approval/i);

    expect(largeListing.statements.length).toBe(smallListing.statements.length);
    expect(largeListing.statements.length).toBeLessThan(100);
  });

  it("does not construct a condition clock for unmatched entries in a decision batch", async () => {
    const fixture = await createListingFixture(db, 6);
    const [binding] = await db.select().from(toolProfileBindings)
      .where(and(eq(toolProfileBindings.companyId, fixture.company.id), eq(toolProfileBindings.targetId, fixture.namedGateway.id)));
    expect(binding).toBeDefined();
    for (let start = 0; start < 47_930; start += 1000) {
      await db.insert(toolProfileEntries).values(Array.from({ length: Math.min(1000, 47_930 - start) }, (_, offset) => ({
        companyId: fixture.company.id, profileId: binding!.profileId,
        selectorType: "tool_name" as const, toolName: `not_selected_${start + offset}`, effect: "exclude" as const,
      })));
    }
    const policy = toolAccessPolicyService(db);
    const cache = createToolAccessDecisionCache();
    const originalDate = Date;
    let clocks = 0;
    vi.stubGlobal("Date", new Proxy(originalDate, {
      construct(target, args, constructor) {
        if (args.length === 0) clocks++;
        return Reflect.construct(target, args, constructor);
      },
    }));
    const decisions = [];
    try {
      for (let index = 0; index < 10; index++) {
        const entry = fixture.entries[4 + index % 2]!;
        decisions.push(await policy.decide({
          companyId: fixture.company.id,
          actor: { actorType: "agent", actorId: fixture.agent.id, agentId: fixture.agent.id },
          runContext: { heartbeatRunId: fixture.run.id, issueId: fixture.issue.id, projectId: fixture.project.id, gatewayId: fixture.namedGateway.id },
          request: { toolName: entry.toolName!, applicationId: fixture.application.id, connectionId: fixture.connection.id,
            catalogEntryId: entry.id, upstreamToolName: entry.toolName!, riskLevel: entry.riskLevel, arguments: {} },
          consumeRateLimit: false,
        }, { cache }));
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(decisions).toHaveLength(10);
    expect(decisions.every(decision => decision.allowed && decision.reasonCode === "allow_profile")).toBe(true);
    expect(clocks).toBeLessThan(5000);
  }, 30_000);

  it("reads the catalog without repeating the connection row for each tool", async () => {
    const fixture = await createListingFixture(db, 20);
    // An eligible connection without catalog tools adds nothing to a listing.
    const emptyConnection = await db.insert(toolConnections).values({
      companyId: fixture.company.id,
      applicationId: fixture.application.id,
      name: "Connection without tools",
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { url: "https://8.8.8.8/mcp" },
    }).returning().then((rows) => rows[0]!);
    const { statements, statementParams } = await measureNamedGatewayListing(fixture);

    const catalogReads = statements.filter((statement) =>
      statement.includes('from "tool_catalog_entries"')
      && statement.includes('"tool_catalog_entries"."input_schema"'));
    expect(catalogReads.length).toBeGreaterThan(0);
    for (const statement of catalogReads) {
      expect(statement).not.toContain('"tool_connections"."config"');
    }
    const connectionReadParams = statements.flatMap((statement, index) =>
      statement.includes('from "tool_connections"') && statement.includes('"tool_connections"."config"')
        ? [statementParams[index]!]
        : []);
    expect(connectionReadParams).toHaveLength(1);
    expect(connectionReadParams[0]).toContain(fixture.connection.id);
    expect(connectionReadParams[0]).not.toContain(emptyConnection.id);
  });

  it("exports the catalog transaction, query and projection boundaries for a gateway listing", async () => {
    const fixture = await createListingFixture(db, 20, { connectionCount: 2 });
    const gateway = createToolGatewayService(db);
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const manager = new AsyncLocalStorageContextManager().enable();
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    try {
      expect(context.setGlobalContextManager(manager)).toBe(true);
      expect(trace.setGlobalTracerProvider(provider)).toBe(true);
      const tools = await withRunExecutionTiming(fixture.run.id, () => gateway.listToolsForNamedGateway({
        gatewayId: fixture.namedGateway.id,
        bearerToken: fixture.token.token,
      }));
      expect(tools.filter((tool) => tool.catalogEntryId)).toHaveLength(18);

      const spans = exporter.getFinishedSpans();
      const prefix = "connectors.discovery.connections";
      const connectionPhase = spans.find((span) => span.name === prefix)!;
      const transaction = spans.find((span) => span.name === `${prefix}.transaction`)!;
      expect(transaction.parentSpanContext?.spanId).toBe(connectionPhase.spanContext().spanId);
      expect(transaction.attributes).toMatchObject({
        "paperclip.execution.catalogEntryCount": 20,
        "paperclip.execution.connectionCount": 2,
      });
      for (const name of ["catalog_entries", "matched_connections"]) {
        const query = spans.find((span) => span.name === `${transaction.name}.${name}`);
        expect(query?.parentSpanContext?.spanId).toBe(transaction.spanContext().spanId);
      }
      for (const name of ["availability", "descriptors"]) {
        const phase = spans.find((span) => span.name === `${prefix}.${name}`);
        expect(phase?.parentSpanContext?.spanId).toBe(connectionPhase.spanContext().spanId);
      }

      exporter.reset();
      await db.update(toolConnections).set({
        agentInstructions: { enabled: true, text: "Use this tool for the assigned task." },
      }).where(eq(toolConnections.id, fixture.connection.id));
      await withRunExecutionTiming(fixture.run.id, () => gateway.resolveConnectionInstructionsForRun({
        companyId: fixture.company.id, agentId: fixture.agent.id, runId: fixture.run.id,
      }));
      const instructionCatalog = exporter.getFinishedSpans().find((span) => span.name === transaction.name);
      expect(instructionCatalog?.attributes).toMatchObject({
        "paperclip.execution.catalogEntryCount": 10,
        "paperclip.execution.connectionCount": 1,
      });
    } finally {
      vi.unstubAllEnvs();
      trace.disable();
      context.disable();
      manager.disable();
      await provider.shutdown();
    }
  });

  it("never selects the whole run snapshot or result when it decides access", async () => {
    // Without agent or company bindings, the project binding is the narrowest match.
    const fixture = await createListingFixture(db, 3, { broadBindings: false });
    const recorder = recordingDb(db);
    const policy = toolAccessPolicyService(recorder.db);
    const projectProfile = await db.insert(toolProfiles).values({
      companyId: fixture.company.id,
      profileKey: `project-${randomUUID()}`,
      name: `Project profile ${randomUUID()}`,
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values({
      companyId: fixture.company.id,
      profileId: projectProfile.id,
      targetType: "project",
      targetId: fixture.project.id,
    });
    // The input names only the run. The project comes from the run snapshot,
    // so the project-bound profile allows the tool only if the policy check
    // reads the snapshot ids correctly.
    const input: ToolAccessDecisionInput = {
      companyId: fixture.company.id,
      actor: { actorType: "agent", actorId: fixture.agent.id, agentId: fixture.agent.id },
      runContext: { heartbeatRunId: fixture.run.id },
      request: {
        catalogEntryId: fixture.entries[1]!.id,
        connectionId: fixture.connection.id,
        toolName: "tool_0001",
        arguments: {},
      },
    };

    for (const cache of [undefined, createToolAccessDecisionCache()]) {
      recorder.statements.length = 0;
      const decision = await policy.decide(input, { cache });
      expect(decision).toMatchObject({
        allowed: true,
        reasonCode: "allow_profile",
        effectiveProfileIds: [projectProfile.id],
      });
      await policy.writeAudit(input, decision);
      const recorded = await policy.recordInvocation(input, decision);
      expect(recorded.invocation).toMatchObject({
        runId: fixture.run.id,
        issueId: fixture.issue.id,
      });

      expect(recorder.statements.some((statement) => statement.includes('"heartbeat_runs"'))).toBe(true);
      for (const statement of recorder.statements) {
        expect(statement).not.toMatch(/"context_snapshot"(?!\s*->)/);
        expect(statement).not.toContain("result_json");
        expect(statement).not.toContain('"input_schema"');
      }
    }
  });

  it("reads run context ids from the snapshot with the same rules as before", async () => {
    const fixture = await createListingFixture(db, 3, { broadBindings: false });
    const policy = toolAccessPolicyService(db);
    const otherIssue = await db.insert(issues).values({
      companyId: fixture.company.id,
      projectId: fixture.project.id,
      title: "Other work",
      status: "in_progress",
    }).returning().then((rows) => rows[0]!);
    const projectProfile = await db.insert(toolProfiles).values({
      companyId: fixture.company.id,
      profileKey: `project-${randomUUID()}`,
      name: `Project profile ${randomUUID()}`,
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values({
      companyId: fixture.company.id,
      profileId: projectProfile.id,
      targetType: "project",
      targetId: fixture.project.id,
    });
    const runWithSnapshot = (contextSnapshot: Record<string, unknown>) =>
      db.insert(heartbeatRuns).values({
        companyId: fixture.company.id,
        agentId: fixture.agent.id,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot,
      }).returning().then((rows) => rows[0]!);
    const decideForRun = (runId: string, runContext: Partial<NonNullable<ToolAccessDecisionInput["runContext"]>> = {}) =>
      policy.decide({
        companyId: fixture.company.id,
        actor: { actorType: "agent", actorId: fixture.agent.id, agentId: fixture.agent.id },
        runContext: { heartbeatRunId: runId, ...runContext },
        request: {
          catalogEntryId: fixture.entries[1]!.id,
          connectionId: fixture.connection.id,
          toolName: "tool_0001",
          arguments: {},
        },
      });

    // The issue id alone resolves the project through the issue row.
    const issueOnly = await runWithSnapshot({ issueId: fixture.issue.id });
    expect(await decideForRun(issueOnly.id)).toMatchObject({ reasonCode: "allow_profile" });

    // Non-string and blank ids are ignored, as before.
    const malformed = await runWithSnapshot({ issueId: 42, projectId: "  ", routineId: { id: "x" } });
    expect(await decideForRun(malformed.id)).toMatchObject({ reasonCode: "deny_default" });
    expect(await decideForRun(malformed.id, { projectId: fixture.project.id }))
      .toMatchObject({ reasonCode: "allow_profile" });

    // A supplied context that disagrees with the stored snapshot is denied.
    expect(await decideForRun(issueOnly.id, { issueId: otherIssue.id }))
      .toMatchObject({ reasonCode: "deny_run_context_mismatch" });
  });

  it("returns the same decisions with a shared cache as without one", async () => {
    const fixture = await createListingFixture(db, 6);
    const other = await createListingFixture(db, 3);
    const secondAgent = await db.insert(agents).values({
      companyId: fixture.company.id,
      name: `Second Agent ${randomUUID()}`,
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning().then((rows) => rows[0]!);
    const agentProfile = await db.insert(toolProfiles).values({
      companyId: fixture.company.id,
      profileKey: `second-agent-${randomUUID()}`,
      name: `Second agent profile ${randomUUID()}`,
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values({
      companyId: fixture.company.id,
      profileId: agentProfile.id,
      targetType: "agent",
      targetId: secondAgent.id,
    });
    const disabledConnection = await db.insert(toolConnections).values({
      companyId: fixture.company.id,
      applicationId: fixture.application.id,
      name: "Disabled connection",
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "disabled",
      enabled: false,
      healthStatus: "ok",
      config: { url: "https://8.8.8.8/mcp" },
    }).returning().then((rows) => rows[0]!);
    const disabledEntry = await db.insert(toolCatalogEntries).values({
      companyId: fixture.company.id,
      applicationId: fixture.application.id,
      connectionId: disabledConnection.id,
      name: "disabled_tool",
      toolName: "disabled_tool",
      riskLevel: "read",
      versionHash: randomUUID(),
    }).returning().then((rows) => rows[0]!);
    // Listings never show a quarantined entry, so a cached decision for it
    // takes the direct query.
    const quarantinedEntry = await db.insert(toolCatalogEntries).values({
      companyId: fixture.company.id,
      applicationId: fixture.application.id,
      connectionId: fixture.connection.id,
      name: "quarantined_tool",
      toolName: "quarantined_tool",
      riskLevel: "read",
      status: "quarantined",
      quarantinedAt: new Date(),
      versionHash: randomUUID(),
    }).returning().then((rows) => rows[0]!);

    const requestFor = (entry: { id: string; connectionId: string; toolName: string }) => ({
      catalogEntryId: entry.id,
      connectionId: entry.connectionId,
      toolName: entry.toolName,
      arguments: {},
    });
    const firstAgentActor = { actorType: "agent" as const, actorId: fixture.agent.id, agentId: fixture.agent.id };
    const secondAgentActor = { actorType: "agent" as const, actorId: secondAgent.id, agentId: secondAgent.id };
    const inputs: ToolAccessDecisionInput[] = [
      ...fixture.entries.map((entry) => ({
        companyId: fixture.company.id,
        actor: firstAgentActor,
        runContext: { heartbeatRunId: fixture.run.id, gatewayId: fixture.namedGateway.id },
        request: requestFor(entry),
      })),
      ...fixture.entries.map((entry) => ({
        companyId: fixture.company.id,
        actor: secondAgentActor,
        request: requestFor(entry),
      })),
      {
        companyId: fixture.company.id,
        actor: secondAgentActor,
        // The run belongs to the first agent.
        runContext: { heartbeatRunId: fixture.run.id },
        request: requestFor(fixture.entries[3]!),
      },
      {
        companyId: fixture.company.id,
        actor: secondAgentActor,
        request: requestFor(disabledEntry),
      },
      {
        companyId: fixture.company.id,
        actor: secondAgentActor,
        request: requestFor(quarantinedEntry),
      },
      {
        companyId: fixture.company.id,
        actor: secondAgentActor,
        // A catalog entry of another company is not in this company's catalog.
        request: requestFor(other.entries[0]!),
      },
      {
        companyId: fixture.company.id,
        actor: secondAgentActor,
        request: { connectionId: fixture.connection.id, toolName: "tool_0004", arguments: {} },
      },
      {
        companyId: fixture.company.id,
        actor: secondAgentActor,
        // The database matches a uuid in any letter case.
        request: { ...requestFor(fixture.entries[4]!), catalogEntryId: fixture.entries[4]!.id.toUpperCase() },
      },
      {
        companyId: fixture.company.id,
        actor: { actorType: "system", actorId: fixture.company.id },
        request: requestFor(fixture.entries[4]!),
      },
    ];

    const policy = toolAccessPolicyService(db);
    const uncached = [];
    for (const input of inputs) uncached.push(await policy.decide(input));
    // One cache across mixed actors and runs: the keys must keep them apart.
    const cache = createToolAccessDecisionCache();
    const cached = await Promise.all(inputs.map((input) => policy.decide(input, { cache })));

    expect(cached).toEqual(uncached);
    expect(new Set(uncached.map((decision) => decision.reasonCode))).toEqual(new Set([
      "allow_profile",
      "deny_default",
      "deny_policy_block",
      "requires_approval_policy",
      "deny_run_context_mismatch",
      "deny_disabled_connection",
      "deny_missing_tool",
    ]));
  });

  it("reads fresh rows for a decision that consumes a rate limit", async () => {
    const fixture = await createListingFixture(db, 3);
    const policy = toolAccessPolicyService(db);
    const cache = createToolAccessDecisionCache();

    await policy.decide({
      companyId: fixture.company.id,
      actor: { actorType: "agent", actorId: fixture.agent.id, agentId: fixture.agent.id },
      runContext: { heartbeatRunId: fixture.run.id },
      request: {
        catalogEntryId: fixture.entries[0]!.id,
        connectionId: fixture.connection.id,
        toolName: "tool_0000",
        arguments: {},
      },
      consumeRateLimit: true,
    }, { cache });

    expect(cache.size).toBe(0);
  });

  it("lists a tool behind an argument-conditioned block and still denies the failing call", async () => {
    const fixture = await createListingFixture(db, 6);
    const target = fixture.entries[4]!;
    await db.insert(toolPolicies).values({
      companyId: fixture.company.id,
      name: `Block calls without labels ${randomUUID()}`,
      policyType: "block",
      priority: 5,
      selectors: { catalogEntryId: target.id },
      conditions: { arguments: { fieldAbsent: ["labels"] } },
    });
    const service = createToolGatewayService(db);
    const tools = await service.listToolsForNamedGateway({
      gatewayId: fixture.namedGateway.id,
      bearerToken: fixture.token.token,
    });
    const listed = tools.find((tool) => tool.catalogEntryId === target.id);
    expect(listed).toBeDefined();

    await expect(service.executeTool({
      gatewayPublicId: fixture.namedGateway.gatewayPublicId,
      sessionToken: fixture.token.token,
      tool: listed!.name,
      parameters: {},
    })).rejects.toMatchObject({ reasonCode: "deny_policy_block" });
  });

  it("batches connection and access-boundary reads across 6 connections and enforces live revocation", async () => {
    const fixture = await createListingFixture(db, 120, { connectionCount: 6 });
    const listing = await measureNamedGatewayListing(fixture);

    expect(listing.tools.filter((tool) => tool.catalogEntryId)).toHaveLength(118);
    const connectionSelects = listing.statements.filter((query) =>
      query.startsWith("select ") && query.includes('from "tool_connections"'));
    const installSelects = listing.statements.filter((query) =>
      query.startsWith("select ") && query.includes('from "tool_connection_installs"'));
    const profileSelects = listing.statements.filter((query) =>
      query.startsWith("select ") && query.includes('from "tool_profiles"'));
    expect(connectionSelects.length).toBeLessThanOrEqual(2);
    expect(installSelects.length).toBeLessThanOrEqual(1);
    expect(profileSelects.length).toBeLessThanOrEqual(2);

    // Live connection disable takes effect immediately on the next listing.
    await db
      .update(toolConnections)
      .set({ enabled: false })
      .where(eq(toolConnections.id, fixture.connection.id));
    const afterDisable = await createToolGatewayService(db).listToolsForNamedGateway({
      gatewayId: fixture.namedGateway.id,
      bearerToken: fixture.token.token,
    });
    expect(afterDisable.some((tool) => tool.connectionId === fixture.connection.id)).toBe(false);

    // Live token revocation fails closed immediately.
    await db
      .update(toolMcpGatewayTokens)
      .set({ revokedAt: new Date() })
      .where(eq(toolMcpGatewayTokens.id, fixture.token.id));
    await expect(createToolGatewayService(db).listToolsForNamedGateway({
      gatewayId: fixture.namedGateway.id,
      bearerToken: fixture.token.token,
    })).rejects.toMatchObject({ status: 401 });
  });
});
