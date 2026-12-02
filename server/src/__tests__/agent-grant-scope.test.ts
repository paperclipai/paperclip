import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  connectionGrantDelegations,
  connectionGrants,
  createDb,
  toolAccessAuditEvents,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  agentGrantPreference,
  agentGrantScope,
  createAgentGrantStore,
  dedicatedIdentityAgentIds,
  reauthorizeAgentGrant,
} from "../services/tool-access/connections/agent-grant.js";
import { toolAccessService } from "../services/tool-access.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("dedicated agent grant sharing", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-agent-grant-scope-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, 60_000);

  async function seed() {
    const companyId = randomUUID();
    const [owner, shared, installed, bound, unpicked, former, retired] = Array.from({ length: 7 }, () => randomUUID());
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values([owner, shared, installed, bound, unpicked, former, retired].map((id) => ({
      id, companyId, name: id, role: "engineer", adapterType: "codex_local", status: id === retired ? "terminated" : "idle",
    })));
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: applicationId, type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId, companyId, applicationId, name: connectionId, uid: connectionId,
      transport: "mcp_remote", status: "active", enabled: true, credentialPolicy: "per_agent",
      config: { sourceTemplateKey: "github" },
    });
    const [revoked] = await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "agent", subjectAgentId: former, status: "revoked", credentialSecretRefs: [],
    }).returning();
    const [active] = await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "agent", subjectAgentId: owner, status: "active", credentialSecretRefs: [],
      createdByUserId: "user-owner",
    }).returning();
    await db.insert(toolConnectionInstalls).values([owner, installed].map((targetId) => ({
      companyId, connectionId, targetType: "agent" as const, targetId,
    })));
    const [profile] = await db.insert(toolProfiles).values({
      companyId, profileKey: `app:${connectionId}`, name: `app ${connectionId}`,
    }).returning();
    await db.insert(toolProfileBindings).values({ companyId, profileId: profile!.id, targetType: "agent", targetId: bound });
    await db.insert(connectionGrantDelegations).values({ companyId, grantId: active!.id, agentId: shared, createdByUserId: "user-owner" });
    return { companyId, connectionId, owner, shared, installed, bound, unpicked, former, retired, active: active!, revoked: revoked! };
  }

  async function grantFor(input: Awaited<ReturnType<typeof seed>>, agentId: string, activeOnly = true) {
    const rows = await db.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, input.companyId),
      eq(connectionGrants.connectionId, input.connectionId),
      eq(connectionGrants.kind, "agent"),
      activeOnly ? eq(connectionGrants.status, "active") : undefined,
      agentGrantScope(db, agentId),
    )).orderBy(...agentGrantPreference(agentId)).limit(1);
    return rows[0]?.id ?? null;
  }

  it("serves the signed-in agent and agents it is shared with, never an agent picked only by install or access", async () => {
    const input = await seed();
    expect(await grantFor(input, input.owner)).toBe(input.active.id);
    expect(await grantFor(input, input.shared)).toBe(input.active.id);
    expect(await grantFor(input, input.installed)).toBeNull();
    expect(await grantFor(input, input.bound)).toBeNull();
    expect(await grantFor(input, input.unpicked)).toBeNull();
  });

  it("keeps a former agent on its own revoked grant and off the live one", async () => {
    const input = await seed();
    expect(await grantFor(input, input.former, false)).toBe(input.revoked.id);
    expect(await grantFor(input, input.former)).toBeNull();
  });

  it("lists the signed-in agent and the shared agents of the live dedicated grant", () => {
    const grants = [
      { kind: "agent" as const, status: "active" as const, subjectAgentId: "owner", delegations: [{ agentId: "shared" }] },
      { kind: "agent" as const, status: "revoked" as const, subjectAgentId: "former", delegations: [{ agentId: "old-share" }] },
    ];
    expect(dedicatedIdentityAgentIds({ credentialPolicy: "per_agent" }, grants)).toEqual(["owner", "shared"]);
    expect(dedicatedIdentityAgentIds({ credentialPolicy: "per_user" }, grants)).toEqual([]);
  });

  it("keeps the share list when the dedicated account is revoked, so shared agents ask to reconnect", async () => {
    const input = await seed();
    await toolAccessService(db).revokeConnectionGrant(input.connectionId, input.active.id, { actorType: "user", actorId: "user-owner" });
    const shares = await db.select().from(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, input.active.id));
    expect(shares.map((row) => row.agentId)).toEqual([input.shared]);
    expect(await grantFor(input, input.shared)).toBeNull();
    expect(await grantFor(input, input.shared, false)).toBe(input.active.id);
  });

  it("clears the share list when a reconnect brings a different account or a different authorizer", async () => {
    const input = await seed();
    const shares = () => db.select().from(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, input.active.id));
    await db.update(connectionGrants).set({ providerTenant: { externalId: "github-1" } }).where(eq(connectionGrants.id, input.active.id));
    const grant = input.active;
    expect(await reauthorizeAgentGrant(db, grant, { authorizingUserId: "user-owner", externalId: "github-1" }))
      .toEqual({ createdByUserId: "user-owner" });
    expect(await shares()).toHaveLength(1);
    expect(await reauthorizeAgentGrant(db, grant, { authorizingUserId: "user-owner", externalId: "github-2" }))
      .toEqual({ createdByUserId: "user-owner" });
    expect(await shares()).toHaveLength(0);
    await db.insert(connectionGrantDelegations).values({ companyId: input.companyId, grantId: input.active.id, agentId: input.shared, createdByUserId: "user-owner" });
    expect(await reauthorizeAgentGrant(db, grant, { authorizingUserId: "user-other" })).toEqual({ createdByUserId: "user-other" });
    expect(await shares()).toHaveLength(0);
    expect(await reauthorizeAgentGrant(db, { ...grant, kind: "user" }, { authorizingUserId: "user-other" })).toEqual({});
  });

  it("checks share permission against the locked grant, so a share made before a reconnect cannot land after it", async () => {
    const input = await seed();
    await db.update(connectionGrants).set({ createdByUserId: "user-new" }).where(eq(connectionGrants.id, input.active.id));
    const seen: Array<string | null> = [];
    await expect(createAgentGrantStore(db).replaceSharedAgents({
      companyId: input.companyId, connectionId: input.connectionId, grantId: input.active.id, agentIds: [input.installed],
      actorUserId: "user-owner",
      mayShare: (grant) => { seen.push(grant.createdByUserId); return grant.createdByUserId === "user-owner"; },
    })).rejects.toMatchObject({ status: 403 });
    expect(seen).toEqual(["user-new"]);
    const shares = await db.select().from(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, input.active.id));
    expect(shares.map((row) => row.agentId)).toEqual([input.shared]);
  });

  it("replaces the share list with active agents of the company and records an audit event", async () => {
    const input = await seed();
    const store = createAgentGrantStore(db);
    const replaced = await store.replaceSharedAgents({
      companyId: input.companyId, connectionId: input.connectionId, grantId: input.active.id,
      agentIds: [input.installed, input.owner, input.installed], actorUserId: "user-admin", mayShare: () => true,
    });
    expect(replaced.map((row) => row.agentId)).toEqual([input.installed]);
    expect(await grantFor(input, input.installed)).toBe(input.active.id);
    expect(await grantFor(input, input.shared)).toBeNull();
    const [audit] = await db.select().from(toolAccessAuditEvents).where(and(
      eq(toolAccessAuditEvents.connectionId, input.connectionId),
      eq(toolAccessAuditEvents.action, "connection_grant.shared_agents_replaced"),
    ));
    expect(audit?.details).toMatchObject({ addedAgentIds: [input.installed], removedAgentIds: [input.shared] });

    for (const agentIds of [[input.retired], [randomUUID()]]) {
      await expect(store.replaceSharedAgents({
        companyId: input.companyId, connectionId: input.connectionId, grantId: input.active.id, agentIds, actorUserId: "user-admin", mayShare: () => true,
      })).rejects.toMatchObject({ status: 422 });
    }
    await expect(store.replaceSharedAgents({
      companyId: input.companyId, connectionId: input.connectionId, grantId: input.revoked.id, agentIds: [], actorUserId: "user-admin", mayShare: () => true,
    })).rejects.toMatchObject({ status: 409 });
    expect((await store.replaceSharedAgents({
      companyId: input.companyId, connectionId: input.connectionId, grantId: input.active.id, agentIds: [], actorUserId: "user-admin", mayShare: () => true,
    }))).toEqual([]);
  });
});
