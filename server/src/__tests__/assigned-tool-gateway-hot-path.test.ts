import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, connectionGrants, createDb, toolConnectionInstalls, toolConnections, toolMcpGatewayTokens, toolProfileBindings } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  createToolGatewayService,
  GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS,
  HEALTHY_CONNECTION_REFRESH_INTERVAL_MS,
  isUnchangedRecentHealthyState,
} from "../services/tool-gateway.js";
import { toolAccessPolicyService, type DecidedToolAccessContext } from "../services/tool-access-policy.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createListingFixture, recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

type HealthRow = Parameters<typeof isUnchangedRecentHealthyState>[0];

const healthyRow = (checkedAgoMs: number, now: Date): HealthRow => ({
  healthStatus: "ok", healthMessage: "Remote MCP server responded to tools/call.", lastError: null,
  healthCheckedAt: new Date(now.getTime() - checkedAgoMs),
});

describe("isUnchangedRecentHealthyState", () => {
  const now = new Date("2099-01-01T00:00:00.000Z");
  const message = "Remote MCP server responded to tools/call.";

  it("skips only an unchanged healthy state checked within the refresh interval", () => {
    expect(isUnchangedRecentHealthyState(healthyRow(1_000, now), "ok", message, now)).toBe(true);
    expect(isUnchangedRecentHealthyState(healthyRow(HEALTHY_CONNECTION_REFRESH_INTERVAL_MS, now), "ok", message, now)).toBe(false);
    expect(isUnchangedRecentHealthyState(healthyRow(-1_000, now), "ok", message, now)).toBe(false);
    expect(isUnchangedRecentHealthyState({ ...healthyRow(1_000, now), healthCheckedAt: null }, "ok", message, now)).toBe(false);
  });

  it("always writes a status, message, or error change", () => {
    expect(isUnchangedRecentHealthyState(healthyRow(1_000, now), "error", message, now)).toBe(false);
    expect(isUnchangedRecentHealthyState(healthyRow(1_000, now), "ok", "Remote MCP server responded to tools/list.", now)).toBe(false);
    expect(isUnchangedRecentHealthyState({ ...healthyRow(1_000, now), healthStatus: "error" }, "ok", message, now)).toBe(false);
    expect(isUnchangedRecentHealthyState({ ...healthyRow(1_000, now), lastError: "boom" }, "ok", message, now)).toBe(false);
  });
});

describeEmbeddedPostgres("assigned tool gateway hot path", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-assigned-tool-hot-path-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Runs while the fixture answers a tools/call, as a concurrent sibling would. */
  let onToolsCall: (() => Promise<void>) | null = null;

  function stubRemoteMcp() {
    const realFetch = globalThis.fetch;
    const methods: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      const href = String(url instanceof URL ? url.href : typeof url === "string" ? url : (url as Request).url);
      if (!href.startsWith("https://8.8.8.8")) return realFetch(url as never, init);
      const rpc = init?.body ? JSON.parse(String(init.body)) : {};
      methods.push(rpc.method);
      const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "initialize") return json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
      if (rpc.method === "tools/call" && onToolsCall) await onToolsCall();
      return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "ok" }] } });
    }));
    return methods;
  }

  async function readFixture(toolCount: number, connectionCount: number) {
    const fixture = await createListingFixture(db, toolCount, { connectionCount });
    const connections = await db.select().from(toolConnections).where(eq(toolConnections.companyId, fixture.company.id));
    await db.insert(connectionGrants).values(connections.map((connection) => ({
      companyId: fixture.company.id, connectionId: connection.id, kind: "organization" as const, isDefault: true, status: "active" as const,
    })));
    return { fixture, connections };
  }

  it("does not lock and rewrite an unchanged healthy connection on every successful call", async () => {
    const methods = stubRemoteMcp();
    const { fixture } = await readFixture(6, 1);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };
    const recorder = recordingDb(db);
    const gateway = createToolGatewayService(recorder.db);
    const target = (await gateway.listToolsForNamedGateway(auth)).find((tool) => tool.catalogEntryId === fixture.entries[4]!.id)!;
    const call = () => gateway.executeTool({ ...auth, sessionToken: auth.bearerToken, tool: target.name, parameters: { query: "x" } });
    const connectionHealth = async () => (await db.select().from(toolConnections).where(eq(toolConnections.id, fixture.connection.id)))[0]!;
    const healthWrites = () => recorder.statements.filter((statement) =>
      /from "tool_connections".* for update/s.test(statement) || statement.startsWith('update "tool_connections"'));

    await call();
    const afterFirst = await connectionHealth();
    expect(afterFirst).toMatchObject({ healthStatus: "ok", healthMessage: "Remote MCP server responded to tools/call.", lastError: null });
    expect(afterFirst.healthCheckedAt).toBeInstanceOf(Date);

    recorder.statements.length = 0;
    await call();
    expect(healthWrites()).toEqual([]);
    expect((await connectionHealth()).healthCheckedAt).toEqual(afterFirst.healthCheckedAt);

    // A stale check refreshes the timestamps.
    await db.update(toolConnections)
      .set({ healthCheckedAt: new Date(Date.now() - HEALTHY_CONNECTION_REFRESH_INTERVAL_MS - 1_000) })
      .where(eq(toolConnections.id, fixture.connection.id));
    recorder.statements.length = 0;
    await call();
    expect(healthWrites().length).toBeGreaterThan(0);
    expect((await connectionHealth()).healthCheckedAt!.getTime()).toBeGreaterThan(Date.now() - 30_000);

    // A recovery from a recorded failure always writes.
    await db.update(toolConnections)
      .set({ lastError: "Remote MCP server returned an HTTP error.", healthCheckedAt: new Date() })
      .where(eq(toolConnections.id, fixture.connection.id));
    await call();
    expect(await connectionHealth()).toMatchObject({ healthStatus: "ok", lastError: null });

    // A sibling call's failure recorded while this call runs is overwritten by
    // this later success, even though this call's snapshot was healthy.
    onToolsCall = () => db.update(toolConnections)
      .set({ healthStatus: "error", healthMessage: "Remote MCP server returned an HTTP error.", lastError: "Remote MCP server returned an HTTP error.", healthCheckedAt: new Date() })
      .where(eq(toolConnections.id, fixture.connection.id)).then(() => undefined);
    await call();
    onToolsCall = null;
    expect(await connectionHealth()).toMatchObject({ healthStatus: "ok", lastError: null, healthMessage: "Remote MCP server responded to tools/call." });
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(5);
  });

  it("refreshes a named token's last-used time at most once per interval", async () => {
    const { fixture } = await readFixture(3, 1);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };
    const recorder = recordingDb(db);
    const gateway = createToolGatewayService(recorder.db);
    const tokenWrites = () => recorder.statements.filter((statement) => statement.startsWith('update "tool_mcp_gateway_tokens"'));
    const lastUsed = async () => (await db.select().from(toolMcpGatewayTokens).where(eq(toolMcpGatewayTokens.id, fixture.token.id)))[0]!.lastUsedAt;

    await gateway.listToolsForNamedGateway(auth);
    expect(tokenWrites()).toHaveLength(1);
    const first = await lastUsed();
    expect(first).toBeInstanceOf(Date);
    recorder.statements.length = 0;
    await gateway.listToolsForNamedGateway(auth);
    expect(tokenWrites()).toEqual([]);
    expect(await lastUsed()).toEqual(first);

    await db.update(toolMcpGatewayTokens)
      .set({ lastUsedAt: new Date(Date.now() - GATEWAY_TOKEN_LAST_USED_REFRESH_INTERVAL_MS - 1_000) })
      .where(eq(toolMcpGatewayTokens.id, fixture.token.id));
    recorder.statements.length = 0;
    await gateway.listToolsForNamedGateway(auth);
    expect(tokenWrites()).toHaveLength(1);
    expect((await lastUsed())!.getTime()).toBeGreaterThan(Date.now() - 30_000);
  });

  it("authorizes candidate tools from their own connections only, matching the whole listing", async () => {
    const { fixture, connections } = await readFixture(40, 4);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };
    const full = await createToolGatewayService(db).listToolsForNamedGateway(auth);
    const connected = full.filter((tool) => tool.connectionId);
    const targetConnection = connected[0]!.connectionId!;
    const candidates = connected.filter((tool) => tool.connectionId === targetConnection).slice(0, 3).map((tool) => tool.name);
    expect(candidates.length).toBeGreaterThan(1);

    const recorder = recordingDb(db);
    const narrowed = await createToolGatewayService(recorder.db).listToolsForNamedGateway({
      ...auth, candidateToolNames: candidates, candidateConnectionIds: [targetConnection],
    });
    expect(narrowed).toEqual(full.filter((tool) => candidates.includes(tool.name)));
    const catalogReads = recorder.statements.flatMap((statement, index) =>
      statement.includes('from "tool_catalog_entries"') && statement.includes('"tool_catalog_entries"."input_schema"')
        ? [JSON.stringify(recorder.statementParams[index])] : []);
    expect(catalogReads).toHaveLength(1);
    expect(catalogReads[0]).toContain(targetConnection.split("-")[0]!);
    const otherPrefixes = connections.filter((connection) => connection.id !== targetConnection)
      .map((connection) => connection.id.split("-")[0]!);
    for (const prefix of otherPrefixes) expect(catalogReads[0]).not.toContain(prefix);

    // A wrong or malformed hint, or a candidate the narrowed read lacks, falls
    // back to the whole listing and returns the same authorized tools.
    const otherConnection = connections.find((connection) => connection.id !== targetConnection)!.id;
    const expected = (names: string[]) => full.filter((tool) => names.includes(tool.name)).map((tool) => tool.name).sort();
    for (const [names, hint] of [
      [candidates, [otherConnection]],
      [candidates, ["not-a-uuid"]],
      [[...candidates, `${candidates[0]}-revoked`], [targetConnection]],
      [[...candidates, connected.find((tool) => tool.connectionId === otherConnection)!.name], [targetConnection]],
    ] as const) {
      const listed = await createToolGatewayService(db).listToolsForNamedGateway({
        ...auth, candidateToolNames: names, candidateConnectionIds: hint,
      });
      expect(listed.map((tool) => tool.name).sort()).toEqual(expected([...names]));
    }
  });

  it("does not reread the context an assigned call or search already verified", async () => {
    stubRemoteMcp();
    const { fixture } = await readFixture(6, 1);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };
    const recorder = recordingDb(db);
    const gateway = createToolGatewayService(recorder.db);
    const listed = await gateway.listToolsForNamedGateway(auth);
    const target = listed.find((tool) => tool.catalogEntryId === fixture.entries[4]!.id)!;
    const call = () => gateway.executeTool({ ...auth, sessionToken: auth.bearerToken, tool: target.name, parameters: { query: "x" } });
    await call();
    const count = (pattern: RegExp) => recorder.statements.filter((statement) => pattern.test(statement)).length;
    const policyAgentRead = /^select "id", "permissions" from "agents" where \("agents"\."id" = \$1 and "agents"\."company_id" = \$2\)/;
    const policyIssueRead = /^select "company_id", "project_id", "execution_policy" from "issues"/;
    const activityCompanyRead = /^select "default_responsible_user_id" from "companies"/;
    const identityRead = /^select "active_identity_context_id" from "heartbeat_runs"/;

    recorder.statements.length = 0;
    await call();
    // The policy decision's context is reused by the invocation record and its
    // audit, instead of three separate agent/run/issue/project reads.
    expect(count(policyAgentRead)).toBe(1);
    // Session authentication and the decision each verify the issue once.
    expect(count(policyIssueRead)).toBe(2);
    // Two activity rows of one operation resolve their responsible user once.
    expect(count(activityCompanyRead)).toBe(1);
    // Unconfigured prompt-injection prevention never needs the run's identity again.
    expect(count(identityRead)).toBe(1);
    expect(recorder.statements.length).toBeLessThanOrEqual(50);

    recorder.statements.length = 0;
    const candidates = listed.filter((tool) => tool.connectionId).slice(0, 3);
    await gateway.listToolsForNamedGateway({
      ...auth, candidateToolNames: candidates.map((tool) => tool.name), candidateConnectionIds: [fixture.connection.id],
    });
    // The listing's policy reuses the run, issue and project rows that
    // authentication verified, and the agent row the listing checked.
    expect(count(policyAgentRead)).toBe(0);
    expect(count(policyIssueRead)).toBe(1);
    expect(recorder.statements.length).toBeLessThanOrEqual(31);
  });

  it("reuses a decided context only for the exact input it was decided for", async () => {
    const { fixture } = await readFixture(3, 1);
    const recorder = recordingDb(db);
    const policy = toolAccessPolicyService(recorder.db);
    const input = {
      companyId: fixture.company.id,
      actor: { actorType: "agent" as const, actorId: fixture.agent.id, agentId: fixture.agent.id },
      runContext: { heartbeatRunId: fixture.run.id, issueId: fixture.issue.id, projectId: fixture.project.id },
      request: { toolName: "tool_0000", catalogEntryId: fixture.entries[0]!.id, connectionId: fixture.connection.id, arguments: { query: "x" } },
      consumeRateLimit: true,
    };
    let decided: DecidedToolAccessContext | undefined;
    const decision = await policy.decide(input, { captureContext: (context) => { decided = context; } });
    expect(decided?.input).toBe(input);
    const agentReads = () => recorder.statements.filter((statement) => /^select "id", "permissions" from "agents" where/.test(statement)).length;
    const before = agentReads();
    await policy.writeAudit(input, decision, undefined, decided);
    expect(agentReads()).toBe(before);
    // A copy of the input is a different request: its context is read again.
    await policy.writeAudit({ ...input }, decision, undefined, decided);
    expect(agentReads()).toBe(before + 1);
  });

  it("enforces low_trust_review restrictions during cached gateway tool discovery", async () => {
    const { fixture } = await readFixture(4, 1);
    const auth = { gatewayPublicId: fixture.namedGateway.gatewayPublicId, bearerToken: fixture.token.token };

    // Convert the connection install and profile binding to company-wide defaults
    // and mark the agent as low_trust_review.
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, fixture.connection.id));
    await db.insert(toolConnectionInstalls).values({
      companyId: fixture.company.id,
      connectionId: fixture.connection.id,
      targetType: "company",
      targetId: fixture.company.id,
    });
    await db.delete(toolProfileBindings).where(eq(toolProfileBindings.companyId, fixture.company.id));
    await db.insert(toolProfileBindings).values({
      companyId: fixture.company.id,
      profileId: fixture.namedGateway.profileId!,
      targetType: "company",
      targetId: fixture.company.id,
    });
    await db.update(agents)
      .set({
        permissions: {
          trustPreset: "low_trust_review",
          authorizationPolicy: {
            trustPreset: "low_trust_review",
            trustBoundary: { mode: "low_trust_review", companyId: fixture.company.id, projectIds: [fixture.project.id] },
          },
        },
      })
      .where(eq(agents.id, fixture.agent.id));

    const gateway = createToolGatewayService(db);
    const hidden = await gateway.listToolsForNamedGateway(auth);
    expect(hidden.filter((tool) => tool.connectionId === fixture.connection.id)).toEqual([]);

    // Explicitly assigning the connection to the low-trust agent makes it visible again.
    await db.insert(toolConnectionInstalls).values({
      companyId: fixture.company.id,
      connectionId: fixture.connection.id,
      targetType: "agent",
      targetId: fixture.agent.id,
    });
    await db.insert(toolProfileBindings).values({
      companyId: fixture.company.id,
      profileId: fixture.namedGateway.profileId!,
      targetType: "agent",
      targetId: fixture.agent.id,
    });
    const visible = await gateway.listToolsForNamedGateway(auth);
    expect(visible.filter((tool) => tool.connectionId === fixture.connection.id).length).toBeGreaterThan(0);
  });
});
