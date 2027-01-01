import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  connectionGrantDelegations,
  connectionGrants,
  createDb,
  principalPermissionGrants,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { DEDICATED_ACCOUNT_SHARE_LIMIT, replaceDedicatedAccountAgentsSchema } from "@paperclipai/shared";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { createAgentGrantStore } from "../services/tool-access/connections/agent-grant.js";
import { errorHandler } from "../middleware/index.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("sharing a dedicated account with other agents", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-dedicated-account-sharing-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, 60_000);

  const roles = { connector: "operator", admin: "admin", operator: "operator", member: "member" } as const;

  async function seed() {
    const companyId = randomUUID();
    const [subject, shared] = [randomUUID(), randomUUID()];
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 8) });
    await db.insert(companyMemberships).values(Object.entries(roles).map(([userId, membershipRole]) => ({
      companyId, principalType: "user", principalId: `${companyId}-${userId}`, status: "active", membershipRole,
    })));
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: `${companyId}-operator`, permissionKey: "tools:manage_connections",
      scope: null, grantedByUserId: `${companyId}-admin`,
    });
    await db.insert(agents).values([subject, shared].map((id) => ({
      id, companyId, name: id, role: "engineer", adapterType: "codex_local",
    })));
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: applicationId, type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId, companyId, applicationId, name: connectionId, uid: connectionId,
      transport: "mcp_remote", status: "active", enabled: true, credentialPolicy: "per_agent",
      config: { sourceTemplateKey: "github" }, createdByUserId: `${companyId}-connector`,
    });
    const [grant] = await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "agent", subjectAgentId: subject, status: "active", credentialSecretRefs: [],
      createdByUserId: `${companyId}-connector`,
    }).returning();
    return { companyId, connectionId, grantId: grant!.id, subject, shared };
  }

  function app(companyId: string, user: keyof typeof roles) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = {
        type: "board", userId: `${companyId}-${user}`, sessionId: `session-${randomUUID()}`, userName: user, userEmail: null,
        isInstanceAdmin: false, source: "session", companyIds: [companyId],
        memberships: [{ companyId, membershipRole: roles[user], status: "active" }],
      };
      next();
    });
    server.use("/api", toolAccessRoutes(db, {}));
    server.use(errorHandler);
    return server;
  }

  const share = (input: Awaited<ReturnType<typeof seed>>, user: keyof typeof roles, agentIds: string[]) =>
    request(app(input.companyId, user))
      .put(`/api/tool-connections/${input.connectionId}/grants/${input.grantId}/shared-agents`)
      .send({ agentIds });

  const sharedWith = async (grantId: string) =>
    (await db.select().from(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, grantId))).map((row) => row.agentId);

  it("lets only the person who connected the account or a company admin share it", async () => {
    const input = await seed();
    for (const user of ["operator", "member"] as const) {
      const refused = await share(input, user, [input.shared]);
      expect(refused.status).toBe(403);
    }
    expect((await share(input, "operator", [input.shared])).body.error)
      .toBe("Only the person who connected this account or a company admin can share it with other agents");
    expect(await sharedWith(input.grantId)).toEqual([]);

    const byConnector = await share(input, "connector", [input.shared]);
    expect(byConnector.status).toBe(200);
    expect(byConnector.body).toEqual({ grantId: input.grantId, agentIds: [input.shared] });
    expect(await sharedWith(input.grantId)).toEqual([input.shared]);

    expect(replaceDedicatedAccountAgentsSchema.safeParse({ agentIds: Array.from({ length: DEDICATED_ACCOUNT_SHARE_LIMIT }, () => randomUUID()) }).success).toBe(true);
    expect(replaceDedicatedAccountAgentsSchema.safeParse({ agentIds: Array.from({ length: DEDICATED_ACCOUNT_SHARE_LIMIT + 1 }, () => randomUUID()) }).success).toBe(false);
    const byAdmin = await share(input, "admin", []);
    expect(byAdmin.status).toBe(200);
    expect(await sharedWith(input.grantId)).toEqual([]);
  });

  it("tells the page who uses the account and whether this person can share it", async () => {
    const input = await seed();
    await share(input, "connector", [input.shared]);
    const forConnector = await request(app(input.companyId, "connector")).get(`/api/tool-connections/${input.connectionId}/grants`);
    expect(forConnector.status).toBe(200);
    expect(new Set(forConnector.body.dedicatedAgentIds)).toEqual(new Set([input.subject, input.shared]));
    expect(forConnector.body.canShareDedicatedIdentity).toBe(true);
    const forOperator = await request(app(input.companyId, "operator")).get(`/api/tool-connections/${input.connectionId}/grants`);
    expect(forOperator.body.canShareDedicatedIdentity).toBe(false);
  });

  it("moves share authority to the person who reconnects the account and clears the old shares", async () => {
    const input = await seed();
    await share(input, "connector", [input.shared]);
    const store = createAgentGrantStore(db);
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, input.connectionId));
    await store.upsertConnectAgentGrant({
      companyId: input.companyId, connection: connection!, subjectAgentId: input.subject,
      credentialSecretRefs: [], actor: { actorType: "user", actorId: `${input.companyId}-connector` },
    });
    expect(await sharedWith(input.grantId)).toEqual([input.shared]);

    await store.upsertConnectAgentGrant({
      companyId: input.companyId, connection: connection!, subjectAgentId: input.subject,
      credentialSecretRefs: [], actor: { actorType: "user", actorId: `${input.companyId}-operator` },
    });
    expect(await sharedWith(input.grantId)).toEqual([]);
    expect((await share(input, "connector", [input.shared])).status).toBe(403);
    expect((await share(input, "operator", [input.shared])).status).toBe(200);
    expect(await sharedWith(input.grantId)).toEqual([input.shared]);
  });
});
