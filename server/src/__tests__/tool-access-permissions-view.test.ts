import { randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  principalPermissionGrants,
  toolApplications,
  toolCallEvents,
  toolConnectionInstalls,
  toolConnections,
  toolPolicies,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { toolAccessService } from "../services/tool-access.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("tool-access permissions view & agent-scoped policies", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let serverUrl: string;
  let closeServer: () => Promise<void>;
  let currentActor: Record<string, unknown>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("tool-perms-view-");
    db = createDb(database.connectionString, { maxConnections: 1 });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = currentActor;
      next();
    });
    app.use("/api", toolAccessRoutes(db));
    app.use(errorHandler);

    const server = await new Promise<import("node:http").Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    serverUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  afterEach(async () => {
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => {
    await closeServer?.();
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seedCompanyFixture() {
    const [company] = await db
      .insert(companies)
      .values({ name: "Perms Co", issuePrefix: `PV${randomUUID().slice(0, 6)}` })
      .returning();
    const ownerUserId = `user-owner-${randomUUID().slice(0, 6)}`;
    const memberUserId = `user-member-${randomUUID().slice(0, 6)}`;
    await db.insert(companyMemberships).values([
      { companyId: company.id, principalType: "user", principalId: ownerUserId, membershipRole: "owner", status: "active" },
      { companyId: company.id, principalType: "user", principalId: memberUserId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: ownerUserId,
      permissionKey: "tools:manage_connections",
      scope: null,
    });

    const [agentA, agentB] = await db
      .insert(agents)
      .values([
        { companyId: company.id, name: "Agent A" },
        { companyId: company.id, name: "Agent B" },
      ])
      .returning();

    const [application] = await db
      .insert(toolApplications)
      .values({ companyId: company.id, name: "GitHub", type: "mcp_http" })
      .returning();

    const heavyInstructions = {
      enabled: true,
      text: "x".repeat(8_000),
      template: { id: "tpl-github", version: 1 },
    };

    const [activeConn, otherDraftConn] = await db
      .insert(toolConnections)
      .values([
        {
          companyId: company.id,
          applicationId: application.id,
          name: "GitHub Main",
          uid: `gh-${randomUUID().slice(0, 8)}`,
          transport: "mcp_remote",
          authKind: "oauth",
          credentialPolicy: "per_user",
          status: "active",
          enabled: true,
          healthStatus: "healthy",
          healthMessage: "Sensitive provider health message",
          lastError: "Sensitive stack trace error",
          agentInstructions: heavyInstructions,
          config: {
            sourceTemplateKey: "github",
            unrelatedBlob: "z".repeat(4_000),
            methodConfig: { workspaceId: "ws-secret" },
          },
          transportConfig: {
            sourceTemplateKey: "github",
            url: "https://internal.example.invalid/mcp",
            headers: { "X-Internal": "hidden" },
          },
          credentialRefs: [{ name: "token", placement: "header", key: "Authorization", secretId: randomUUID() }],
          credentialSecretRefs: [{ configPath: "oauth.accessToken", secretId: randomUUID() }],
          createdByUserId: ownerUserId,
        },
        {
          companyId: company.id,
          applicationId: application.id,
          name: "Owner Private Draft",
          uid: `draft-${randomUUID().slice(0, 8)}`,
          transport: "mcp_remote",
          status: "draft",
          enabled: true,
          config: { sourceTemplateKey: "linear" },
          createdByUserId: ownerUserId,
        },
      ])
      .returning();

    await db.insert(toolConnectionInstalls).values({
      companyId: company.id,
      connectionId: activeConn.id,
      targetType: "agent",
      targetId: agentA.id,
      createdByUserId: ownerUserId,
    });

    await db.insert(connectionGrants).values({
      companyId: company.id,
      connectionId: activeConn.id,
      kind: "user",
      subjectUserId: ownerUserId,
      status: "active",
    });

    await db.insert(toolCallEvents).values({
      companyId: company.id,
      eventType: "call_completed",
      agentId: agentA.id,
      connectionId: activeConn.id,
      toolName: "list_issues",
      outcome: "success",
      decision: "allow",
    });

    return { company, ownerUserId, memberUserId, agentA, agentB, application, activeConn, otherDraftConn };
  }

  it("GET /tools/connections?view=permissions skips tool_call_events & connection_grants scans, strips heavy fields, preserves sourceTemplateKey/installs, and enforces draft visibility", async () => {
    const f = await seedCompanyFixture();

    // Verify at the service layer that SQL skips tool_call_events and connection_grants
    const svc = toolAccessService(db);
    const { result, queries } = await captureClientQueries(db, () =>
      svc.listConnectionsPermissionsWithTotal(f.company.id),
    );
    expect(result.total).toBe(2);
    expect(result.connections).toHaveLength(2);
    expect(queries.some((q) => /tool_call_events/i.test(q.query))).toBe(false);
    expect(queries.some((q) => /connection_grants/i.test(q.query))).toBe(false);
    expect(queries.some((q) => /tool_connection_installs/i.test(q.query))).toBe(true);

    // Baseline: full listConnectionsWithTotal still runs tool_call_events and connection_grants
    const { queries: fullQueries } = await captureClientQueries(db, () =>
      svc.listConnectionsWithTotal(f.company.id, f.ownerUserId),
    );
    expect(fullQueries.some((q) => /tool_call_events/i.test(q.query))).toBe(true);
    expect(fullQueries.some((q) => /connection_grants/i.test(q.query))).toBe(true);

    // HTTP route as non-manager member: other user's draft must remain hidden with hiddenCount = 1
    currentActor = {
      type: "board",
      userId: f.memberUserId,
      companyIds: [f.company.id],
      source: "session",
      isInstanceAdmin: false,
    };
    const res = await fetch(`${serverUrl}/api/companies/${f.company.id}/tools/connections?view=permissions`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { connections: Array<Record<string, unknown>>; hiddenCount: number };
    expect(body.hiddenCount).toBe(1);
    expect(body.connections).toHaveLength(1);

    const conn = body.connections[0]!;
    expect(conn.id).toBe(f.activeConn.id);
    expect(conn.applicationId).toBe(f.application.id);
    expect(conn.name).toBe("GitHub Main");
    expect(conn.status).toBe("active");
    expect(conn.enabled).toBe(true);
    expect(conn.credentialPolicy).toBe("per_user");
    expect(conn.config).toEqual({ sourceTemplateKey: "github" });
    expect(conn.transportConfig).toEqual({ sourceTemplateKey: "github" });
    expect(conn.installs).toEqual([
      expect.objectContaining({
        connectionId: f.activeConn.id,
        targetType: "agent",
        targetId: f.agentA.id,
      }),
    ]);

    // Heavy and sensitive fields must be stripped
    expect(conn).not.toHaveProperty("agentInstructions");
    expect(conn).not.toHaveProperty("externalCredential");
    expect(conn).not.toHaveProperty("credentialRefs");
    expect(conn).not.toHaveProperty("credentialSecretRefs");
    expect(conn).not.toHaveProperty("healthMessage");
    expect(conn).not.toHaveProperty("lastError");
    expect(conn).not.toHaveProperty("lastUsedAt");

    // Default GET /tools/connections remains unchanged and still includes full fields
    const fullRes = await fetch(`${serverUrl}/api/companies/${f.company.id}/tools/connections`);
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as { connections: Array<Record<string, unknown>>; hiddenCount: number };
    expect(fullBody.connections).toHaveLength(1);
    expect(fullBody.connections[0]).toHaveProperty("agentInstructions");
    expect(fullBody.connections[0]).toHaveProperty("lastUsedAt");
    expect((fullBody.connections[0]!.config as Record<string, unknown>).unrelatedBlob).toBeTruthy();

    // Unknown view returns 400
    const badRes = await fetch(`${serverUrl}/api/companies/${f.company.id}/tools/connections?view=bogus`);
    expect(badRes.status).toBe(400);
  });

  it("GET /tools/policies?agentId=<uuid> filters identically to policyGovernsAgent, preserves company-wide 1-based order, and rejects invalid UUIDs with 400", async () => {
    const f = await seedCompanyFixture();
    currentActor = {
      type: "board",
      userId: f.ownerUserId,
      companyIds: [f.company.id],
      source: "session",
      isInstanceAdmin: false,
    };

    const [
      p1OtherAgent,
      p2DisabledForA,
      p3AgentA,
      p4UserOnly,
      p5CompanyWide,
      p6AgentIdsList,
      p7SingularPluralMismatch,
      p8ConditionActorOtherAgent,
    ] = await db
      .insert(toolPolicies)
      .values([
        {
          companyId: f.company.id,
          name: "Only Agent B",
          policyType: "block",
          priority: 100,
          enabled: true,
          selectors: { agentId: f.agentB.id },
        },
        {
          companyId: f.company.id,
          name: "Disabled Agent A",
          policyType: "block",
          priority: 200,
          enabled: false,
          selectors: { agentId: f.agentA.id },
        },
        {
          companyId: f.company.id,
          name: "Allow Agent A",
          policyType: "allow",
          priority: 300,
          enabled: true,
          selectors: { agentId: f.agentA.id },
        },
        {
          companyId: f.company.id,
          name: "Board User Only",
          policyType: "require_approval",
          priority: 400,
          enabled: true,
          selectors: { actorType: "board" },
        },
        {
          companyId: f.company.id,
          name: "Company Wide Default",
          policyType: "require_approval",
          priority: 500,
          enabled: true,
          selectors: {},
        },
        {
          companyId: f.company.id,
          name: "Multi Agent List",
          policyType: "allow",
          priority: 600,
          enabled: true,
          selectors: { agentIds: [f.agentB.id, f.agentA.id] },
        },
        {
          companyId: f.company.id,
          name: "Singular + Plural Mismatch",
          policyType: "allow",
          priority: 700,
          enabled: true,
          selectors: { agentId: f.agentA.id, agentIds: [f.agentB.id] },
        },
        {
          companyId: f.company.id,
          name: "Condition Actor Agent B",
          policyType: "allow",
          priority: 800,
          enabled: true,
          selectors: {},
          conditions: { actor: { agentId: f.agentB.id } },
        },
      ])
      .returning();

    // Unfiltered default returns all 8 policies unchanged
    const allRes = await fetch(`${serverUrl}/api/companies/${f.company.id}/tools/policies`);
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { policies: Array<{ id: string; order?: number }> };
    expect(allBody.policies.map((p) => p.id)).toEqual([
      p1OtherAgent.id,
      p2DisabledForA.id,
      p3AgentA.id,
      p4UserOnly.id,
      p5CompanyWide.id,
      p6AgentIdsList.id,
      p7SingularPluralMismatch.id,
      p8ConditionActorOtherAgent.id,
    ]);
    expect(allBody.policies[0]!.order).toBeUndefined();

    // Agent-filtered returns only enabled governing policies for Agent A with 1-based company-wide order
    const filteredRes = await fetch(`${serverUrl}/api/companies/${f.company.id}/tools/policies?agentId=${f.agentA.id}`);
    expect(filteredRes.status).toBe(200);
    const filteredBody = (await filteredRes.json()) as { policies: Array<{ id: string; order: number }> };
    expect(filteredBody.policies.map((p) => ({ id: p.id, order: p.order }))).toEqual([
      { id: p3AgentA.id, order: 3 },
      { id: p5CompanyWide.id, order: 5 },
      { id: p6AgentIdsList.id, order: 6 },
    ]);

    // Uppercase UUID normalizes identically; whitespace-padded UUID is rejected with 400
    const upperRes = await fetch(
      `${serverUrl}/api/companies/${f.company.id}/tools/policies?agentId=${f.agentA.id.toUpperCase()}`,
    );
    expect(upperRes.status).toBe(200);
    const upperBody = (await upperRes.json()) as { policies: Array<{ id: string; order: number }> };
    expect(upperBody.policies.map((p) => ({ id: p.id, order: p.order }))).toEqual([
      { id: p3AgentA.id, order: 3 },
      { id: p5CompanyWide.id, order: 5 },
      { id: p6AgentIdsList.id, order: 6 },
    ]);

    const paddedRes = await fetch(
      `${serverUrl}/api/companies/${f.company.id}/tools/policies?agentId=${encodeURIComponent(` ${f.agentA.id} `)}`,
    );
    expect(paddedRes.status).toBe(400);

    // Invalid agentId returns 400
    const badRes = await fetch(`${serverUrl}/api/companies/${f.company.id}/tools/policies?agentId=not-a-uuid`);
    expect(badRes.status).toBe(400);
  });
});
