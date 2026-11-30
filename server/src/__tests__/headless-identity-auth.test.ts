import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  cliAuthChallenges,
  companies,
  companyMemberships,
  createDb,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { findServerAdapter, listEnabledServerAdapters } from "../adapters/registry.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { assertCompanyAccess } from "../routes/authz.js";
import { headlessIdentityRoutes } from "../routes/headless-identity.js";
import { enforceHeadlessScopes, resolveHeadlessActor } from "../services/headless-common.js";

const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;

databaseSuite("Headless identity, auth & default company (real PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

  beforeAll(async () => {
    if (external) {
      db = createDb(external);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("headless-identity-");
      db = createDb(temporary.connectionString);
    }
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(activityLog);
    await db.delete(cliAuthChallenges);
    await db.delete(boardApiKeys);
    await db.delete(agentApiKeys);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  function buildLocalTrustedApp() {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "local_trusted",
        localAgentProcessBoundary: {
          classify: async () => "operator",
          grantsImplicitBoard: async () => true,
        },
      }),
    );
    app.use("/api", headlessIdentityRoutes(db, { deploymentMode: "local_trusted" }));
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "local_trusted",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);
    return app;
  }

  function buildAuthenticatedApp(validUserIds: Set<string>) {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const userId = req.header("X-Test-Session");
          if (!userId || !validUserIds.has(userId)) return null;
          return {
            session: { id: `session-${userId}` },
            user: {
              id: userId,
              name: "Test User",
              email: `${userId}@example.invalid`,
            },
          } as never;
        },
      }),
    );
    app.use("/api", headlessIdentityRoutes(db, { deploymentMode: "authenticated" }));
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.get("/api/test-scoped-read", async (req, res) => {
      const companyId = req.header("x-test-company-id") ?? "";
      const channelPath =
        typeof req.query.channel === "string" ? req.query.channel : undefined;
      const action =
        typeof req.query.action === "string" ? req.query.action : undefined;
      const ctx = await resolveHeadlessActor(db, req, companyId, {
        deploymentMode: "authenticated",
        requiredAction: action,
        requiredChannel: channelPath,
      });
      enforceHeadlessScopes(ctx, { action, channelPath });
      res.json({ ok: true, actorProfile: ctx.actorProfile, scopes: ctx.scopes });
    });
    app.post("/api/test-scoped-write", async (req, res) => {
      const companyId = req.header("x-test-company-id") ?? "";
      const action =
        typeof req.query.action === "string" ? req.query.action : "issue.create";
      const ctx = await resolveHeadlessActor(db, req, companyId, {
        deploymentMode: "authenticated",
        requiredAction: action,
      });
      res.json({ ok: true, actorProfile: ctx.actorProfile });
    });
    app.get("/api/test-canonical/:companyId", (req, res) => {
      assertCompanyAccess(req, req.params.companyId);
      res.json({ ok: true });
    });
    app.use(errorHandler);
    return app;
  }

  it("registers the pull-only headless adapter while excluding it from listEnabledServerAdapters", () => {
    const headless = findServerAdapter("headless");
    expect(headless).not.toBeNull();
    expect(headless?.type).toBe("headless");
    expect(headless?.models).toEqual([]);
    expect(listEnabledServerAdapters([]).some((a) => a.type === "headless")).toBe(false);
  });

  it("auto-creates a single default company in local_trusted mode idempotently across concurrent calls", async () => {
    const app = buildLocalTrustedApp();

    const results = await Promise.all([
      request(app).get("/api/companies/resolve-default"),
      request(app).get("/api/companies/resolve-default"),
      request(app).get("/api/companies/resolve-default"),
      request(app).get("/api/companies/resolve-default"),
    ]);

    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        name: "Workspace",
        issuePrefix: "PC",
        agentIdentityPolicy: "open_local_profiles",
      });
    }

    const uniqueIds = new Set(results.map((r) => r.body.id));
    expect(uniqueIds.size).toBe(1);

    const allCompanies = await db.select().from(companies);
    expect(allCompanies).toHaveLength(1);
    expect(allCompanies[0]?.defaultResponsibleUserId).toBe("local-board");

    // Prefix / name lookup also resolves cleanly
    const byPrefix = await request(app).get("/api/companies/resolve-default?company=pc");
    expect(byPrefix.status).toBe(200);
    expect(byPrefix.body.id).toBe(allCompanies[0]!.id);

    const missing = await request(app).get("/api/companies/resolve-default?company=NOPE");
    expect(missing.status).toBe(404);
  });

  it("enforces agentIdentityPolicy on ephemeral profiles across open_local_profiles, delegated_profiles, and strict_agent_keys", async () => {
    const app = buildLocalTrustedApp();
    const resolved = await request(app).get("/api/companies/resolve-default");
    expect(resolved.status).toBe(200);
    const companyId = resolved.body.id as string;

    const openRes = await request(app)
      .get("/api/whoami")
      .set("X-Paperclip-Actor-Profile", "unregistered-bot");
    expect(openRes.status).toBe(200);
    expect(openRes.body).toMatchObject({
      companyId,
      principalType: "local_trusted",
      actorProfile: "unregistered-bot",
      agentIdentityPolicy: "open_local_profiles",
      agentId: null,
      agentName: null,
    });

    const patchDelegated = await request(app)
      .patch(`/api/companies/${companyId}/agent-identity-policy`)
      .send({ agentIdentityPolicy: "delegated_profiles" });
    expect(patchDelegated.status).toBe(200);
    expect(patchDelegated.body.agentIdentityPolicy).toBe("delegated_profiles");

    const delegatedRes = await request(app)
      .get(`/api/whoami?companyId=${companyId}`)
      .set("X-Paperclip-Actor-Profile", "unregistered-bot");
    expect(delegatedRes.status).toBe(200);
    expect(delegatedRes.body).toMatchObject({
      companyId,
      actorProfile: "unregistered-bot",
      agentIdentityPolicy: "delegated_profiles",
    });

    const patchStrict = await request(app)
      .patch(`/api/companies/${companyId}/agent-identity-policy`)
      .send({ agentIdentityPolicy: "strict_agent_keys" });
    expect(patchStrict.status).toBe(200);

    const strictRes = await request(app)
      .get(`/api/whoami?companyId=${companyId}`)
      .set("X-Paperclip-Actor-Profile", "unregistered-bot");
    expect(strictRes.status).toBe(403);
    expect(strictRes.body.code).toBe("agent_key_required");
  });

  it("connects @scanner, blocks unauthenticated profile impersonation with 409, and authenticates Bearer agent key", async () => {
    const app = buildLocalTrustedApp();
    const resolved = await request(app).get("/api/companies/resolve-default");
    const companyId = resolved.body.id as string;

    const connectRes = await request(app)
      .post(`/api/companies/${companyId}/agents/connect`)
      .send({ name: "scanner", role: "security" });
    expect(connectRes.status).toBe(201);
    expect(connectRes.body.agentName).toBe("scanner");
    expect(connectRes.body.companyId).toBe(companyId);
    expect(connectRes.body.apiKey).toMatch(/^pcp_/);
    expect(connectRes.body.agent).toMatchObject({
      name: "scanner",
      role: "security",
      adapterType: "headless",
      status: "active",
    });

    const scannerToken = connectRes.body.apiKey as string;

    // Attempting to impersonate @scanner without its API key fails closed with 409
    const impersonateRes = await request(app)
      .get(`/api/whoami?companyId=${companyId}`)
      .set("X-Paperclip-Actor-Profile", "scanner");
    expect(impersonateRes.status).toBe(409);
    expect(impersonateRes.body.code).toBe("profile_matches_registered_agent");

    // Authenticating with @scanner's Bearer key succeeds as principalType: "agent"
    const agentWhoami = await request(app)
      .get(`/api/whoami?companyId=${companyId}`)
      .set("Authorization", `Bearer ${scannerToken}`);
    expect(agentWhoami.status).toBe(200);
    expect(agentWhoami.body).toMatchObject({
      companyId,
      principalType: "agent",
      agentId: connectRes.body.agentId,
      agentName: "scanner",
      actorProfile: "scanner",
    });

    // An agent key cannot connect/mint keys for other agents
    const agentMintAttempt = await request(app)
      .post(`/api/companies/${companyId}/agents/connect`)
      .set("Authorization", `Bearer ${scannerToken}`)
      .send({ name: "rogue-bot" });
    expect(agentMintAttempt.status).toBe(403);
  });

  it("enforces scoped board_api_keys (lockedProfile, companyId, scopes) and mints agent_api_key on agent_key CLI auth approval", async () => {
    const userId = randomUUID();
    const companyAId = randomUUID();
    const companyBId = randomUUID();
    const now = new Date();

    await db.insert(authUsers).values({
      id: userId,
      name: "Board Owner",
      email: `${userId}@example.invalid`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values([
      { id: companyAId, name: "Company Alpha", issuePrefix: "ALF", agentIdentityPolicy: "delegated_profiles" },
      { id: companyBId, name: "Company Beta", issuePrefix: "BET", agentIdentityPolicy: "delegated_profiles" },
    ]);
    await db.insert(companyMemberships).values([
      { companyId: companyAId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" },
      { companyId: companyBId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" },
    ]);

    const app = buildAuthenticatedApp(new Set([userId]));

    // 1. Create a scoped board API key locked to companyAId, profile "ci-triage", and restricted scopes
    const keyRes = await request(app)
      .post("/api/board-api-keys")
      .set("X-Test-Session", userId)
      .send({
        name: "Scoped CI Key",
        companyId: companyAId,
        lockedProfile: "ci-triage",
        scopes: {
          channels: ["eng/*"],
          actions: ["issue.read", "issue.comment"],
        },
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    expect(keyRes.status).toBe(201);
    const scopedBoardToken = keyRes.body.token as string;
    expect(scopedBoardToken).toMatch(/^pcp_board_/);
    expect(keyRes.body.companyId).toBe(companyAId);
    expect(keyRes.body.lockedProfile).toBe("ci-triage");

    // resolve-default restricts to companyAId
    const resolvedDefault = await request(app)
      .get("/api/companies/resolve-default")
      .set("Authorization", `Bearer ${scopedBoardToken}`);
    expect(resolvedDefault.status).toBe(200);
    expect(resolvedDefault.body.id).toBe(companyAId);

    const otherCompanyResolve = await request(app)
      .get(`/api/companies/resolve-default?company=${companyBId}`)
      .set("Authorization", `Bearer ${scopedBoardToken}`);
    expect(otherCompanyResolve.status).toBe(404);

    // Passing a mismatched profile header fails with 403 profile_locked
    const wrongProfile = await request(app)
      .get(`/api/whoami?companyId=${companyAId}`)
      .set("Authorization", `Bearer ${scopedBoardToken}`)
      .set("X-Paperclip-Actor-Profile", "impostor");
    expect(wrongProfile.status).toBe(403);
    expect(wrongProfile.body.code).toBe("profile_locked");

    // Passing the matching profile (or no header) succeeds and reports the locked profile + scopes
    const rightProfile = await request(app)
      .get(`/api/whoami?companyId=${companyAId}`)
      .set("Authorization", `Bearer ${scopedBoardToken}`);
    expect(rightProfile.status).toBe(200);
    expect(rightProfile.body).toMatchObject({
      companyId: companyAId,
      principalType: "user",
      userId,
      actorProfile: "ci-triage",
      scopes: {
        channels: ["eng/*"],
        actions: ["issue.read", "issue.comment"],
      },
    });

    // Scoped enforcement: allowed channel + action succeeds
    const allowedAction = await request(app)
      .get("/api/test-scoped-read?channel=eng/backend&action=issue.read")
      .set("Authorization", `Bearer ${scopedBoardToken}`)
      .set("x-test-company-id", companyAId);
    expect(allowedAction.status).toBe(200);

    // Disallowed action fails with 403 scope_denied
    const deniedAction = await request(app)
      .get("/api/test-scoped-read?channel=eng/backend&action=issue.delete")
      .set("Authorization", `Bearer ${scopedBoardToken}`)
      .set("x-test-company-id", companyAId);
    expect(deniedAction.status).toBe(403);
    expect(deniedAction.body.code).toBe("scope_denied");

    // Disallowed channel fails with 403 scope_denied
    const deniedChannel = await request(app)
      .get("/api/test-scoped-read?channel=ops/alerts&action=issue.read")
      .set("Authorization", `Bearer ${scopedBoardToken}`)
      .set("x-test-company-id", companyAId);
    expect(deniedChannel.status).toBe(403);
    expect(deniedChannel.body.code).toBe("scope_denied");

    // 2. agent_key CLI auth challenge mints an agent_api_key without creating a board_api_keys row
    const boardKeysBefore = await db.select().from(boardApiKeys);

    const challengeCreate = await request(app)
      .post("/api/cli-auth/challenges")
      .send({
        command: "paperclipai agent login --name triage-bot",
        clientName: "paperclipai cli",
        requestedAccess: "board",
        requestedCompanyId: companyAId,
        challengeKind: "agent_key",
        agentName: "triage-bot",
        agentRole: "qa",
      });
    expect(challengeCreate.status).toBe(201);
    const { id: challengeId, token: challengeSecret, boardApiToken: issuedAgentToken } =
      challengeCreate.body as {
        id: string;
        token: string;
        boardApiToken: string;
      };
    expect(issuedAgentToken).toMatch(/^pcp_/);

    // Pending token cannot authenticate yet
    const preApproveWhoami = await request(app)
      .get(`/api/whoami?companyId=${companyAId}`)
      .set("Authorization", `Bearer ${issuedAgentToken}`);
    expect(preApproveWhoami.status).toBe(401);

    // Approve challenge as user
    const approveRes = await request(app)
      .post(`/api/cli-auth/challenges/${challengeId}/approve`)
      .set("X-Test-Session", userId)
      .send({ token: challengeSecret });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body).toMatchObject({
      approved: true,
      status: "approved",
      keyId: null,
      companyId: companyAId,
    });
    expect(approveRes.body.agentId).toBeTruthy();

    // No new board_api_keys row was created
    const boardKeysAfter = await db.select().from(boardApiKeys);
    expect(boardKeysAfter).toHaveLength(boardKeysBefore.length);

    // Polling returns approved + agentId + companyId
    const pollRes = await request(app).get(
      `/api/cli-auth/challenges/${challengeId}?token=${encodeURIComponent(challengeSecret)}`,
    );
    expect(pollRes.status).toBe(200);
    expect(pollRes.body).toMatchObject({
      status: "approved",
      challengeKind: "agent_key",
      agentId: approveRes.body.agentId,
      companyId: companyAId,
    });

    // The issued token now authenticates directly as agent @triage-bot
    const postApproveWhoami = await request(app)
      .get(`/api/whoami?companyId=${companyAId}`)
      .set("Authorization", `Bearer ${issuedAgentToken}`);
    expect(postApproveWhoami.status).toBe(200);
    expect(postApproveWhoami.body).toMatchObject({
      companyId: companyAId,
      principalType: "agent",
      agentId: approveRes.body.agentId,
      agentName: "triage-bot",
    });

    const [createdAgent] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, approveRes.body.agentId));
    expect(createdAgent).toMatchObject({
      companyId: companyAId,
      name: "triage-bot",
      role: "qa",
      adapterType: "headless",
      status: "active",
    });
  });

  it("enforces viewer read-only limits, prevents scope/key privilege escalation, and expires ttlSec agent keys", async () => {
    const ownerId = randomUUID();
    const viewerId = randomUUID();
    const companyId = randomUUID();
    const now = new Date();

    await db.insert(authUsers).values([
      { id: ownerId, name: "Owner", email: `${ownerId}@example.invalid`, createdAt: now, updatedAt: now },
      { id: viewerId, name: "Viewer", email: `${viewerId}@example.invalid`, createdAt: now, updatedAt: now },
    ]);
    await db.insert(companies).values({
      id: companyId,
      name: "Security Co",
      issuePrefix: "SEC",
      agentIdentityPolicy: "delegated_profiles",
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: viewerId, status: "active", membershipRole: "viewer" },
    ]);

    const app = buildAuthenticatedApp(new Set([ownerId, viewerId]));

    // 1. Viewer can read headless routes but is blocked from headless writes (403)
    await request(app)
      .get("/api/test-scoped-read?action=issue.read")
      .set("X-Test-Session", viewerId)
      .set("x-test-company-id", companyId)
      .expect(200);
    await request(app)
      .post("/api/test-scoped-write?action=issue.create")
      .set("X-Test-Session", viewerId)
      .set("x-test-company-id", companyId)
      .expect(403);

    // 2. Scoped board_key cannot call canonical company routes, connect agents, mint unrestricted child keys, or widen scopes via header
    const scopedKeyRes = await request(app)
      .post("/api/board-api-keys")
      .set("X-Test-Session", ownerId)
      .send({
        name: "Narrow Channel Key",
        companyId,
        lockedProfile: "narrow-bot",
        scopes: {
          channels: ["eng/backend"],
          actions: ["issue.read", "issue.comment", "board_keys.create"],
        },
        expiresAt: "2099-01-01T00:00:00.000Z",
      })
      .expect(201);
    const scopedToken = scopedKeyRes.body.token as string;

    // Canonical route rejects restricted board_key
    await request(app)
      .get(`/api/test-canonical/${companyId}`)
      .set("Authorization", `Bearer ${scopedToken}`)
      .expect(403);

    // Profile-locked / channel-scoped key cannot connect agent
    await request(app)
      .post(`/api/companies/${companyId}/agents/connect`)
      .set("Authorization", `Bearer ${scopedToken}`)
      .send({ name: "escalated-agent" })
      .expect(403);

    // Scoped key cannot mint unrestricted or wider-scoped board API key
    await request(app)
      .post("/api/board-api-keys")
      .set("Authorization", `Bearer ${scopedToken}`)
      .send({ name: "Wildcard Key", companyId })
      .expect(403);

    // Header attempting to widen ['eng/backend'] to ['eng/*'] is rejected for out-of-scope channel 'eng/frontend'
    await request(app)
      .get("/api/test-scoped-read?channel=eng/frontend&action=issue.read")
      .set("Authorization", `Bearer ${scopedToken}`)
      .set("x-test-company-id", companyId)
      .set("X-Paperclip-Actor-Scopes", JSON.stringify({ channels: ["eng/*"] }))
      .expect(403);

    // 3. connectAgent ttlSec sets expiresAt and expired agent API keys are rejected with 401
    const connectRes = await request(app)
      .post(`/api/companies/${companyId}/agents/connect`)
      .set("X-Test-Session", ownerId)
      .send({ name: "ephemeral-bot", role: "qa", ttlSec: 60 })
      .expect(201);
    const ephemeralToken = connectRes.body.apiKey as string;
    const [keyRow] = await db
      .select()
      .from(agentApiKeys)
      .where(eq(agentApiKeys.agentId, connectRes.body.agentId as string));
    expect(keyRow?.expiresAt).toBeInstanceOf(Date);

    await db
      .update(agentApiKeys)
      .set({ expiresAt: new Date(Date.now() - 5_000) })
      .where(eq(agentApiKeys.id, keyRow!.id));

    await request(app)
      .get(`/api/whoami?companyId=${companyId}`)
      .set("Authorization", `Bearer ${ephemeralToken}`)
      .expect(401);
  });
});
