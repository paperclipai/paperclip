import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  connectionGrantDelegations,
  connectionGrants,
  createDb,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { toolAccessService } from "../services/tool-access.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("per-agent connection installs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-installs-per-agent-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, 60_000);

  async function seed(status: "active" | "draft" = "active", credentialPolicy: "per_agent" | "shared" = "per_agent", grantStatus: "active" | "revoked" = "active") {
    const companyId = randomUUID();
    const [authorized, shared, unauthorized] = [randomUUID(), randomUUID(), randomUUID()];
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values([
      { id: authorized, companyId, name: "Authorized Agent", role: "engineer", adapterType: "codex_local" },
      { id: shared, companyId, name: "Shared Agent", role: "engineer", adapterType: "codex_local" },
      { id: unauthorized, companyId, name: "Unauthorized Agent", role: "engineer", adapterType: "codex_local" },
    ]);
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: applicationId, type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId, companyId, applicationId, name: connectionId, uid: connectionId,
      transport: "mcp_remote", status, enabled: true, credentialPolicy,
    });
    const [grant] = await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "agent", subjectAgentId: authorized, status: grantStatus, credentialSecretRefs: [],
    }).returning();
    await db.insert(connectionGrantDelegations).values({
      companyId, grantId: grant!.id, agentId: shared, createdByUserId: "connector",
    });
    return { companyId, connectionId, authorized, shared, unauthorized };
  }

  const installs = async (connectionId: string) =>
    (await db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId)))
      .map((row) => row.targetId).sort();

  it("rejects a newly added agent with no active grant and writes nothing", async () => {
    const input = await seed();
    const service = toolAccessService(db);
    await expect(service.putConnectionInstalls(input.connectionId, {
      installs: [
        { targetType: "agent", targetId: input.authorized },
        { targetType: "agent", targetId: input.unauthorized },
      ],
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("Unauthorized Agent"),
      details: {
        code: "agent_authorization_required",
        unauthorizedAgents: [{ agentId: input.unauthorized, name: "Unauthorized Agent" }],
      },
    });
    expect(await installs(input.connectionId)).toEqual([]);
  });

  it("accepts the grant owner and an agent the grant is shared with", async () => {
    const input = await seed();
    const service = toolAccessService(db);
    await service.putConnectionInstalls(input.connectionId, {
      installs: [
        { targetType: "agent", targetId: input.authorized },
        { targetType: "agent", targetId: input.shared },
      ],
    });
    expect(await installs(input.connectionId)).toEqual([input.authorized, input.shared].sort());
  });

  it("does not recheck agents that are already installed", async () => {
    const input = await seed();
    await db.insert(toolConnectionInstalls).values({
      companyId: input.companyId, connectionId: input.connectionId,
      targetType: "agent", targetId: input.unauthorized,
    });
    const service = toolAccessService(db);
    await service.putConnectionInstalls(input.connectionId, {
      installs: [
        { targetType: "agent", targetId: input.unauthorized },
        { targetType: "agent", targetId: input.authorized },
      ],
    });
    expect(await installs(input.connectionId)).toEqual([input.authorized, input.unauthorized].sort());
  });

  it("allows installs on a draft connection before the grant exists", async () => {
    const input = await seed("draft");
    const service = toolAccessService(db);
    await service.putConnectionInstalls(input.connectionId, {
      installs: [{ targetType: "agent", targetId: input.unauthorized }],
    });
    expect(await installs(input.connectionId)).toEqual([input.unauthorized]);
  });

  it("rejects an agent whose grant is no longer active", async () => {
    const input = await seed("active", "per_agent", "revoked");
    const service = toolAccessService(db);
    await expect(service.putConnectionInstalls(input.connectionId, {
      installs: [{ targetType: "agent", targetId: input.authorized }],
    })).rejects.toMatchObject({ status: 422 });
    expect(await installs(input.connectionId)).toEqual([]);
  });

  it("does not check agents on a connection with another credential policy", async () => {
    const input = await seed("active", "shared");
    const service = toolAccessService(db);
    await service.putConnectionInstalls(input.connectionId, {
      installs: [{ targetType: "agent", targetId: input.unauthorized }],
    });
    expect(await installs(input.connectionId)).toEqual([input.unauthorized]);
  });

  it("rejects a new company install on a per-agent connection", async () => {
    const input = await seed();
    const service = toolAccessService(db);
    await expect(service.putConnectionInstalls(input.connectionId, {
      installs: [{ targetType: "company", targetId: input.companyId }],
    })).rejects.toMatchObject({ status: 422, details: { code: "agent_authorization_required" } });
    expect(await installs(input.connectionId)).toEqual([]);
  });

  it("rolls back a removal in the same request when an addition is rejected", async () => {
    const input = await seed();
    await db.insert(toolConnectionInstalls).values({
      companyId: input.companyId, connectionId: input.connectionId,
      targetType: "agent", targetId: input.authorized,
    });
    const service = toolAccessService(db);
    await expect(service.putConnectionInstalls(input.connectionId, {
      installs: [{ targetType: "agent", targetId: input.unauthorized }],
    })).rejects.toMatchObject({ status: 422 });
    expect(await installs(input.connectionId)).toEqual([input.authorized]);
  });

  it("rejects an unauthorized addition in finishGalleryAppConnection and leaves prior state unchanged", async () => {
    const input = await seed();
    const service = toolAccessService(db);
    const finished = await service.finishGalleryAppConnection(input.companyId, input.connectionId, {
      enabledCatalogEntryIds: [],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [input.authorized] },
    });
    // Make the prior profile distinguishable from what a successful finish
    // would write, so the assertions below prove the rejection rolled back
    // the profile rewrite as well as the install/binding additions.
    await db.update(toolProfiles)
      .set({ name: "Prior profile", description: "Prior profile description", metadata: { source: "prior" } })
      .where(eq(toolProfiles.id, finished.profile.id));
    const priorInstalls = await db.select().from(toolConnectionInstalls)
      .where(eq(toolConnectionInstalls.connectionId, input.connectionId));
    const priorBindings = await db.select().from(toolProfileBindings)
      .where(eq(toolProfileBindings.profileId, finished.profile.id));
    const [priorProfile] = await db.select().from(toolProfiles)
      .where(eq(toolProfiles.id, finished.profile.id));
    expect(priorInstalls.map((row) => row.targetId)).toEqual([input.authorized]);
    expect(priorBindings.map((row) => row.targetId)).toEqual([input.authorized]);

    await expect(service.finishGalleryAppConnection(input.companyId, input.connectionId, {
      enabledCatalogEntryIds: [],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [input.authorized, input.unauthorized] },
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("Unauthorized Agent"),
      details: {
        code: "agent_authorization_required",
        unauthorizedAgents: [{ agentId: input.unauthorized, name: "Unauthorized Agent" }],
      },
    });

    expect(await db.select().from(toolConnectionInstalls)
      .where(eq(toolConnectionInstalls.connectionId, input.connectionId))).toEqual(priorInstalls);
    expect(await db.select().from(toolProfileBindings)
      .where(eq(toolProfileBindings.profileId, finished.profile.id))).toEqual(priorBindings);
    expect(await db.select().from(toolProfiles)
      .where(eq(toolProfiles.id, finished.profile.id))).toEqual([priorProfile]);
  });
});
