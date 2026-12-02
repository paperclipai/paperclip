import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  connectionGrants,
  createDb,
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
  dedicatedIdentityAgentIds,
} from "../services/tool-access/connections/agent-grant.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("dedicated agent grant scope", () => {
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
    const [owner, installed, bound, unpicked, former] = Array.from({ length: 5 }, () => randomUUID());
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values([owner, installed, bound, unpicked, former].map((id) => ({
      id, companyId, name: id, role: "engineer", adapterType: "codex_local",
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
    }).returning();
    await db.insert(toolConnectionInstalls).values([owner, installed].map((targetId) => ({
      companyId, connectionId, targetType: "agent" as const, targetId,
    })));
    const [profile] = await db.insert(toolProfiles).values({
      companyId, profileKey: `app:${connectionId}`, name: `app ${connectionId}`,
    }).returning();
    await db.insert(toolProfileBindings).values({ companyId, profileId: profile!.id, targetType: "agent", targetId: bound });
    return { companyId, connectionId, owner, installed, bound, unpicked, former, active: active!, revoked: revoked!, profileId: profile!.id };
  }

  async function grantFor(input: Awaited<ReturnType<typeof seed>>, agentId: string, activeOnly = true) {
    const rows = await db.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, input.companyId),
      eq(connectionGrants.connectionId, input.connectionId),
      eq(connectionGrants.kind, "agent"),
      activeOnly ? eq(connectionGrants.status, "active") : undefined,
      await agentGrantScope(db, { id: input.connectionId, companyId: input.companyId }, agentId),
    )).orderBy(...agentGrantPreference(agentId)).limit(1);
    return rows[0]?.id ?? null;
  }

  it("serves the signed-in agent and every agent picked by install or access", async () => {
    const input = await seed();
    expect(await grantFor(input, input.owner)).toBe(input.active.id);
    expect(await grantFor(input, input.installed)).toBe(input.active.id);
    expect(await grantFor(input, input.bound)).toBe(input.active.id);
    expect(await grantFor(input, input.unpicked)).toBeNull();
  });

  it("prefers the active grant over a revoked one and keeps a former agent on its own grant", async () => {
    const input = await seed();
    expect(await grantFor(input, input.installed, false)).toBe(input.active.id);
    expect(await grantFor(input, input.former, false)).toBe(input.revoked.id);
    expect(await grantFor(input, input.former)).toBeNull();
  });

  it("lists every agent that the dedicated account serves", async () => {
    const input = await seed();
    const connection = { id: input.connectionId, companyId: input.companyId, credentialPolicy: "per_agent" };
    const grants = await db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, input.connectionId));
    expect(new Set(await dedicatedIdentityAgentIds(db, connection, grants)))
      .toEqual(new Set([input.owner, input.installed, input.bound]));
    expect(await dedicatedIdentityAgentIds(db, { ...connection, credentialPolicy: "per_user" }, grants)).toEqual([]);
    expect(await dedicatedIdentityAgentIds(db, connection, grants.filter((grant) => grant.status !== "active"))).toEqual([]);
  });

  it("stops serving an agent once its access profile is no longer active", async () => {
    const input = await seed();
    await db.update(toolProfiles).set({ status: "disabled" }).where(eq(toolProfiles.id, input.profileId));
    expect(await grantFor(input, input.bound)).toBeNull();
    expect(await grantFor(input, input.installed)).toBe(input.active.id);
  });
});
