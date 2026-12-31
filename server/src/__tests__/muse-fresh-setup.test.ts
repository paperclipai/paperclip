import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  activityLog, agents, approvals, authUsers, companies, companyMemberships, createDb, externalAgentHolds, issues,
  mcpOauthGrants, mcpOauthRequests, mcpOauthTokens, museAgentBindings as bindings, type Db,
} from "@paperclipai/db";
import {
  MUSE_OAUTH_PATH, MUSE_OAUTH_SCOPES, MUSE_RESOURCE_PATH, type MuseConnection, type MuseFreshSetupReview, type MusePairing,
} from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { errorHandler } from "../middleware/error-handler.js";
import { museBoardRoutes, museTransportRoutes } from "../routes/muse.js";
import { boardAuthService } from "../services/board-auth.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import type { LiveOrigin } from "../services/live-origin.js";
import { createMuseFreshSetup, readMuseFreshSetupConfig } from "../services/muse-fresh-setup.js";
import * as museIdentityServices from "../services/muse-identity.js";
import { museReceiver } from "../services/muse-receiver.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { startEmbeddedPostgresTestDatabase, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "./helpers/embedded-postgres.js";
import { removeTestHome } from "./remove-test-home.js";

const origin = "https://paperclip.example";
const redirect = "https://authd.example/callback";
const commit = "a".repeat(40);

function application(db: Db, operatorId: string, freshSetup?: ReturnType<typeof createMuseFreshSetup>,
  base: LiveOrigin = origin, override: Partial<Express.Request["actor"]> = {}) {
  const app = express();
  app.use(museTransportRoutes(db, base, { freshSetup }));
  app.use(express.json());
  app.use(async (req, _res, next) => {
    const access = await boardAuthService(db).resolveBoardAccess(operatorId);
    req.actor = { type: "board", source: "session", userId: operatorId, companyIds: access.companyIds,
      memberships: access.memberships, isInstanceAdmin: access.isInstanceAdmin, ...override };
    next();
  });
  app.use("/api", museBoardRoutes(db, base, { freshSetup }));
  app.use(errorHandler);
  return app;
}

async function oauthClient(app: express.Express) {
  const registration = await request(app).post(MUSE_OAUTH_PATH + "/register").send({
    client_name: "Synthetic authd", redirect_uris: [redirect], token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  }).expect(201);
  const client_id = z.string().parse(registration.body.client_id);
  const verifier = randomBytes(48).toString("base64url");
  const authorize = (ticket: string, server = app) => request(server).get(MUSE_OAUTH_PATH + "/authorize").query({
    client_id, redirect_uri: redirect, response_type: "code", scope: MUSE_OAUTH_SCOPES.join(" "),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    pairing_ticket: ticket, state: "synthetic",
  });
  const code = async (ticket: string) => {
    const response = await authorize(ticket).expect(303);
    const location = new URL(response.headers.location);
    expect(location.origin + location.pathname).toBe(redirect);
    return z.string().parse(location.searchParams.get("code"));
  };
  const exchange = (value: string, server = app) => request(server).post(MUSE_OAUTH_PATH + "/token").send({
    grant_type: "authorization_code", client_id, redirect_uri: redirect, code: value, code_verifier: verifier,
  });
  const tokens = async (ticket: string) => {
    const result = await exchange(await code(ticket)).expect(200);
    return z.object({ access_token: z.string(), refresh_token: z.string() }).parse(result.body);
  };
  const refresh = (refresh_token: string) => request(app).post(MUSE_OAUTH_PATH + "/token")
    .send({ grant_type: "refresh_token", refresh_token, client_id });
  return { authorize, code, exchange, tokens, refresh };
}

function identify(app: express.Express, access: string, clientVersion?: string) {
  return request(app).post(MUSE_RESOURCE_PATH + "/queries").set("Authorization", "Bearer " + access)
    .send({ version: 1, query: "identify", clientVersion });
}

describe("fresh Muse setup", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "muse-fresh-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    temporary = await startEmbeddedPostgresTestDatabase("muse-fresh-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableNativeRunner: true, enableMuse: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) await museReceiver(db).stop();
    await temporary?.cleanup();
    if (home) removeTestHome(home);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function fixture(requireTargetApproval = false) {
    const operatorId = randomUUID();
    await db.insert(authUsers).values({ id: operatorId, name: "QA owner", email: operatorId + "@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "QA", issuePrefix: "MF" + operatorId.replaceAll("-", ""),
      requireBoardApprovalForNewAgents: false }).returning();
    const companyId = company.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: operatorId,
      membershipRole: "owner", status: "active" });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: operatorId, membershipRole: "owner", grantedByUserId: operatorId });
    const ordinary = application(db, operatorId);
    const root = "/api/companies/" + companyId;
    const bindingPath = (id: string) => root + "/agents/" + id + "/muse-binding";
    async function addSource(name: string) {
      const [source] = await db.insert(agents).values({ companyId, name, role: "engineer",
        status: "idle", adapterType: "paperclip_runner", adapterConfig: { provider: "muse", lifecycleMode: "per_turn",
          allowUnmeteredProvider: true } }).returning();
      await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: source.id,
        membershipRole: "member", status: "active" });
      const pair = await request(ordinary).post(bindingPath(source.id)).send({}).expect(201);
      expect(pair.body.assetVersion).toBe(10);
      const sourceClient = await oauthClient(ordinary);
      const sourceTokens = await sourceClient.tokens(pair.body.ticket);
      await identify(ordinary, sourceTokens.access_token, "10").expect(200);
      const [binding] = await db.update(bindings).set({ status: "ready", verifiedReplyAt: new Date(), receiverContactAt: new Date() })
        .where(eq(bindings.id, pair.body.bindingId)).returning();
      return { source, sourceClient, sourceTokens, binding };
    }
    const { source, sourceClient, sourceTokens, binding } = await addSource("Independent QA source");
    if (requireTargetApproval) await db.update(companies).set({ requireBoardApprovalForNewAgents: true })
      .where(eq(companies.id, companyId));
    const invitations = root + "/muse-invitations";
    const invite = await request(ordinary).post(invitations).send({ name: "Fresh QA target", role: "engineer" }).expect(200);
    const agentId = z.uuid().parse(invite.body.agent.id);
    expect(agentId).not.toBe(source.id);
    const target = bindingPath(agentId);
    const config = { commit, origin, companyId, operatorId, agentId, sourceAgentId: source.id, sourceBindingId: binding.id,
      sourceGeneration: binding.generation, sourceGrantId: binding.grantId!, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    const runtime = { release: commit, origin };
    const newProcess = () => createMuseFreshSetup(config, () => runtime.release);
    const freshSetup = newProcess();
    const replica = () => application(db, operatorId, newProcess());
    const app = application(db, operatorId, freshSetup, () => runtime.origin);
    const state = async (server = app): Promise<MuseConnection> => (await request(server).get(target).expect(200)).body;
    const probe = (version?: string, server = app) => identify(server, sourceTokens.access_token, version);
    const review = async () => {
      const { freshSetup } = await state();
      if (!freshSetup?.review) throw new Error("Missing review for the independently verified QA target");
      return freshSetup.review;
    };
    const confirm = (selection: MuseFreshSetupReview, server = app) =>
      request(server).post(target).send({ freshSetup: selection, confirm: true });
    const issue = async (): Promise<MusePairing> => (await confirm(await review()).expect(201)).body;
    const invalidate = async (change: "release" | "origin" | "source" | "owner" | "review" | "source revision"
      | "target hold" | "target name" | "target revision") => {
      if (change === "release") runtime.release = "b".repeat(40);
      if (change === "origin") runtime.origin = "https://other.example";
      if (change === "source") await db.update(mcpOauthGrants).set({ revokedAt: new Date() })
        .where(eq(mcpOauthGrants.id, config.sourceGrantId));
      if (change === "source revision") await db.update(bindings).set({ revision: binding.revision + 1 })
        .where(eq(bindings.id, binding.id));
      if (change === "target revision") await db.update(bindings).set({ revision: sql`${bindings.revision} + 1` })
        .where(and(eq(bindings.companyId, companyId), eq(bindings.agentId, agentId)));
      if (change === "target hold") await db.update(agents).set({ lifecycleHolds: ["manual"] })
        .where(eq(agents.id, agentId));
      if (change === "target name") await db.update(agents).set({ name: "Renamed after review" })
        .where(eq(agents.id, agentId));
      if (change === "owner") await db.update(companyMemberships).set({ membershipRole: "member" }).where(and(
        eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, operatorId),
      ));
      if (change === "review") await db.insert(externalAgentHolds).values({
        companyId, agentId, provider: "muse", assignmentId: randomUUID(), runId: randomUUID(),
        bindingId: randomUUID(), bindingGeneration: 1, workerUnknown: true,
      });
    };
    return { app, ordinary, config, freshSetup, target, invitations, probe, state, review, confirm, issue, replica, sourceClient, sourceTokens, invalidate, addSource };
  }

  it("requires an explicit server configuration for separate agents and an exact build", async () => {
    const { config } = await fixture();
    vi.stubEnv("PAPERCLIP_MUSE_FRESH_SETUP", undefined);
    expect(readMuseFreshSetupConfig()).toBeUndefined();
    for (const value of [{ ...config, commit: "master" }, { ...config, sourceAgentId: config.agentId },
      { ...config, origin: "http://test.invalid" }, { ...config, ticket: "never-accept-a-ticket" }]) {
      vi.stubEnv("PAPERCLIP_MUSE_FRESH_SETUP", JSON.stringify(value));
      expect(readMuseFreshSetupConfig).toThrow(/^Invalid PAPERCLIP_MUSE_FRESH_SETUP/);
    }
    vi.stubEnv("PAPERCLIP_MUSE_FRESH_SETUP", JSON.stringify(config));
    expect(readMuseFreshSetupConfig()).toEqual(config);
    vi.stubEnv("PAPERCLIP_MUSE_FRESH_SETUP", undefined);
  });

  it("uses the independent worker's unversioned identify before issuing a v11 prompt", async () => {
    const f = await fixture();
    await f.probe("10").expect(200);
    expect((await f.state()).freshSetup?.review).toBeFalsy();
    const observation = await f.probe().expect(200);
    expect(observation.body.supportedClientVersions).toContain("11");
    const selection = await f.review();
    expect(selection).toMatchObject({ companyId: f.config.companyId, operatorId: f.config.operatorId,
      agentId: f.config.agentId, origin, commit, pendingBindingId: null, pendingRevision: null });
    await f.probe().expect(200);
    expect(await f.review()).toEqual(selection);
    const pairing = await f.issue();
    expect(await db.select().from(approvals).where(eq(approvals.companyId, f.config.companyId))).toHaveLength(0);
    expect(pairing.assetVersion).toBe(11);
    expect(Date.parse(pairing.expiresAt)).toBeLessThanOrEqual(Date.parse(selection.expiresAt));
    expect(pairing.setupInstruction.match(/pairing_ticket=/g)).toHaveLength(1);
    expect(pairing.setupInstruction).toContain("/api/muse/v1/assets/11/");
    expect(pairing.setupInstruction).not.toContain("/api/muse/v1/assets/10/");
    const oauth = await oauthClient(f.app);
    const tokens = await oauth.tokens(pairing.ticket);
    const afterExchange = await f.state();
    expect(afterExchange.freshSetup).toBeUndefined();
    expect(afterExchange.binding).toMatchObject({ id: pairing.bindingId, paired: true, clientVersion: null });
    const status = await identify(f.app, tokens.access_token, "11").expect(200);
    expect(status.body.bindingId).toBe(pairing.bindingId);
    expect(status.body.idleOperations).toContain("task.update");
    await f.invalidate("source");
    await f.invalidate("release");
    const refreshed = await oauth.refresh(tokens.refresh_token).expect(200);
    await identify(f.app, refreshed.body.access_token, "11").expect(200);
  });

  it("keeps a pending code valid when detector contact arrives before the token exchange", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const pair = await f.issue();
    const client = await oauthClient(f.app);
    const code = await client.code(pair.ticket);
    const receiver = museReceiver(db);
    expect((await receiver.signal(pair.bindingId, origin + MUSE_RESOURCE_PATH)).signal).toBeNull();
    await receiver.flush();
    expect((await f.state()).binding).toMatchObject({ credentialState: "pending", backgroundReplyVerified: false });
    await client.exchange(code).expect(200);
    expect((await f.state()).binding).toMatchObject({ credentialState: "active", backgroundReplyVerified: false });
  });

  it("keeps a pending code valid across a normal refresh of the same source grant", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const pair = await f.issue();
    const client = await oauthClient(f.app);
    const code = await client.code(pair.ticket);
    await f.sourceClient.refresh(f.sourceTokens.refresh_token).expect(200);
    await client.exchange(code).expect(200);
  });

  it("keeps ordinary invitations on v10 without an opt-in or a release observation", async () => {
    const f = await fixture();
    expect((await f.state(f.ordinary)).freshSetup).toBeUndefined();
    await request(f.ordinary).post(f.target).send({ assetVersion: 11 }).expect(400);
    const result = await request(f.ordinary).post(f.target).send({}).expect(201);
    expect(result.body.assetVersion).toBe(10);
    expect(result.body.setupInstruction).toContain("/api/muse/v1/assets/10/");
    const tokens = await (await oauthClient(f.ordinary)).tokens(result.body.ticket);
    const status = await identify(f.ordinary, tokens.access_token, "10").expect(200);
    expect(status.body.idleOperations).not.toContain("task.update");
  });

  it("keeps a pending hire out of review without creating an approval for the source", async () => {
    const f = await fixture(true);
    await f.probe().expect(200);
    const state = await f.state();
    expect(state.agentStatus).toBe("pending_approval");
    expect(state.freshSetup?.review).toBeFalsy();
    expect(state.binding).toBeNull();
    expect(await db.select().from(approvals).where(eq(approvals.companyId, f.config.companyId))).toMatchObject([
      { type: "hire_agent", status: "pending", payload: { agentId: f.config.agentId } },
    ]);
  });

  it("withdraws the review when the target receives work and leaves the assignment intact", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const selection = await f.review();
    const [issue] = await db.insert(issues).values({ companyId: f.config.companyId, title: "Existing assignment",
      status: "todo", assigneeAgentId: f.config.agentId, createdByUserId: f.config.operatorId }).returning();
    expect((await f.confirm(selection)).status).toBeOneOf([403, 409]);
    expect((await f.state()).freshSetup).toMatchObject({ review: null, unavailable: true });
    await f.probe().expect(200);
    const state = await f.state();
    expect(state.freshSetup).toMatchObject({ review: null, unavailable: true });
    expect(state.binding).toBeNull();
    expect(await db.select().from(issues).where(eq(issues.id, issue.id))).toMatchObject([
      { status: "todo", assigneeAgentId: f.config.agentId },
    ]);
  });

  it("excludes a previously connected target even after revocation", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const selection = await f.review();
    const result = await request(f.ordinary).post(f.target).send({}).expect(201);
    await (await oauthClient(f.ordinary)).tokens(result.body.ticket);
    const active = (await f.state()).binding!;
    expect(active.credentialState).toBe("active");
    expect((await f.confirm(selection)).status).toBeOneOf([403, 409]);
    await request(f.ordinary).post(f.target + "/revoke").send({
      bindingId: active.id, generation: active.generation, expectedRevision: active.revision,
    }).expect(204);
    await f.probe().expect(200);
    expect((await f.confirm(selection)).status).toBeOneOf([403, 409]);
    const state = await f.state();
    expect(state.freshSetup).toBeUndefined();
    expect(state.binding).toMatchObject({ id: active.id, status: "revoked", credentialState: "revoked" });
  });

  it("rejects an untrusted signal, a different process, support and a changed selection", async () => {
    const f = await fixture();
    await request(f.app).post(MUSE_RESOURCE_PATH + "/queries")
      .set("X-Paperclip-Muse-Binding", f.config.sourceBindingId).send({ version: 1, query: "identify" }).expect(401);
    expect((await f.state()).freshSetup?.review).toBeFalsy();
    const alternate = await f.addSource("Different authorized worker");
    expect(alternate.binding.grantId).not.toBe(f.config.sourceGrantId);
    await identify(f.app, alternate.sourceTokens.access_token).expect(200);
    expect((await f.state()).freshSetup?.review).toBeFalsy();
    const unrelated = application(db, f.config.operatorId,
      createMuseFreshSetup({ ...f.config, sourceGrantId: alternate.binding.grantId! }, () => commit));
    await f.probe(undefined, unrelated).expect(200);
    expect((await f.state(unrelated)).freshSetup?.review).toBeFalsy();
    await f.probe().expect(200);
    const selection = await f.review();
    const other = f.replica();
    expect((await f.state(other)).freshSetup?.review).toBeFalsy();
    const support = application(db, f.config.operatorId, f.freshSetup, origin, { source: "cloud_tenant", supportSession: true });
    await f.confirm(selection, support).expect(403);
    await request(f.app).post(f.target).send({ freshSetup: selection, confirm: false }).expect(400);
    for (const denial of [
      f.confirm(selection, other),
      f.confirm({ ...selection, id: randomUUID() }),
      f.confirm({ ...selection, agentId: f.config.sourceAgentId }),
      f.confirm({ ...selection, agentName: "Unreviewed target" }),
    ]) expect((await denial).status).toBeOneOf([403, 409]);
    expect((await f.state()).binding).toBeNull();
  });

  it("issues the prompt once, stores no plaintext and invalidates the first ticket on explicit replacement", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const selection = await f.review();
    const results = await Promise.all([f.confirm(selection), f.confirm(selection)]);
    expect(results.map(result => result.status).sort()).toEqual([201, 409]);
    const first: MusePairing = results.find(result => result.status === 201)!.body;
    const pending = await f.state();
    expect(pending.freshSetup?.pending).toBe(true);
    const resumed = await request(f.app).get(f.invitations).expect(200);
    const log = await db.select().from(activityLog).where(eq(activityLog.companyId, f.config.companyId));
    const rows = await db.select().from(bindings).where(eq(bindings.agentId, f.config.agentId));
    expect(JSON.stringify([pending, resumed.body, log, rows]).includes(first.ticket)).toBe(false);
    expect(JSON.stringify([pending, resumed.body]).includes("setupInstruction")).toBe(false);
    const replacement = await f.review();
    expect(replacement).toMatchObject({ pendingBindingId: first.bindingId, pendingRevision: first.revision });
    expect(replacement).not.toEqual(selection);
    const second: MusePairing = (await f.confirm(replacement).expect(201)).body;
    expect(second.bindingId).toBe(first.bindingId);
    expect(second.generation).toBe(first.generation);
    expect(second.revision).toBe(first.revision + 1);
    expect(second.ticket === first.ticket).toBe(false);
    expect((await f.confirm(replacement)).status).toBeOneOf([403, 409]);
    const client = await oauthClient(f.app);
    await client.authorize(first.ticket).expect(400);
    const code = await client.code(second.ticket);
    await client.authorize(second.ticket).expect(400);
    await client.exchange(code).expect(200);
  });

  it("keeps the original prompt after a transient source read failure during replacement", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const original = await f.issue();
    const selection = await f.review();
    const read = vi.spyOn(museIdentityServices, "inspectMuseConnectionCredential")
      .mockRejectedValueOnce(new Error("Source read failed"));
    try {
      const failure = await f.confirm(selection).expect(500);
      expect(failure.body.ticket).toBeUndefined();
      expect(read).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: f.config.sourceBindingId }),
        origin + MUSE_RESOURCE_PATH);
    } finally {
      read.mockRestore();
    }
    await (await oauthClient(f.app)).tokens(original.ticket);
  });

  it("keeps the original prompt redeemable when a replacement rolls back at commit", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const original = await f.issue();
    const selection = await f.review();
    const persisted = () => db.select({ ticket: bindings.ticketHash, revision: bindings.revision })
      .from(bindings).where(eq(bindings.id, original.bindingId));
    const before = await persisted();
    await db.execute(sql`CREATE FUNCTION fail_muse_renewal() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'Simulated failed Muse renewal at commit'; END;
      $$ LANGUAGE plpgsql`);
    try {
      await db.execute(sql`CREATE CONSTRAINT TRIGGER reject_muse_renewal AFTER UPDATE ON ${bindings}
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.ticket_hash IS DISTINCT FROM OLD.ticket_hash AND NEW.ticket_hash IS NOT NULL)
        EXECUTE FUNCTION fail_muse_renewal()`);
      const failure = await f.confirm(selection).expect(500);
      expect(failure.body.ticket).toBeUndefined();
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS reject_muse_renewal ON ${bindings}`);
      await db.execute(sql`DROP FUNCTION fail_muse_renewal()`);
    }
    expect(await persisted()).toEqual(before);
    await (await oauthClient(f.app)).tokens(original.ticket);
  });

  it.each(["owner", "review", "origin", "source revision", "release"] as const)(
    "prevents an old confirmation after a change to %s", async change => {
      const f = await fixture();
      await f.probe().expect(200);
      const selection = await f.review();
      await f.invalidate(change);
      expect((await f.confirm(selection)).status).toBeOneOf([403, 409]);
      expect(await db.select().from(bindings).where(eq(bindings.agentId, f.config.agentId))).toHaveLength(0);
    },
  );

  it("expires the review even when the operator and worker remain unchanged", async () => {
    const f = await fixture();
    await f.probe().expect(200);
    const selection = await f.review();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(selection.expiresAt));
      expect((await f.state()).freshSetup?.review).toBeFalsy();
      expect((await f.confirm(selection)).status).toBeOneOf([403, 409]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["expired code", "different replica"] as const)(
    "allows deliberate v10 recovery after consent but no exchange on %s", async failure => {
      const f = await fixture();
      await f.probe().expect(200);
      const pair = await f.issue();
      const client = await oauthClient(f.app);
      const code = await client.code(pair.ticket);
      const [row] = await db.select().from(bindings).where(eq(bindings.id, pair.bindingId));
      const grantId = z.uuid().parse(row.grantId);
      expect((await f.state()).binding?.credentialState).toBe("pending");
      const expired = failure === "expired code";
      if (expired) await db.update(mcpOauthRequests).set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(mcpOauthRequests.grantId, grantId));
      const server = expired ? f.app : f.replica();
      const denial = await client.exchange(code, server).expect(400);
      expect(denial.body.error).toBe("invalid_grant");
      const reason = expired ? "code_expired" : "current_authority_unavailable";
      expect(await db.select().from(activityLog).where(and(
        eq(activityLog.companyId, f.config.companyId), eq(activityLog.action, "muse.oauth_code_exchange_rejected_" + reason),
      ))).toMatchObject([{ entityId: f.config.agentId, responsibleUserId: f.config.operatorId,
        details: { bindingId: pair.bindingId, generation: pair.generation, grantId, failedChecks: [reason] } }]);
      expect(await db.select({ consumedAt: mcpOauthRequests.consumedAt }).from(mcpOauthRequests)
        .where(eq(mcpOauthRequests.grantId, grantId))).toEqual([{ consumedAt: null }]);
      expect(await db.select({ id: mcpOauthTokens.id }).from(mcpOauthTokens)
        .where(eq(mcpOauthTokens.grantId, grantId))).toHaveLength(0);
      for (const process of [server, f.ordinary]) {
        const state = await f.state(process);
        expect(state.freshSetup).toBeUndefined();
        expect(state.binding).toMatchObject({ id: pair.bindingId, status: "connected", paired: true,
          credentialState: expired ? "expired" : "pending", receiverDetected: false, backgroundReplyVerified: false,
          lastVerifiedReplyAt: null, clientVersion: null, refreshExpiresAt: null });
      }
      await client.authorize(pair.ticket).expect(400);
      await request(server).post(f.target).send({}).expect(409);
      const replacement = await request(server).post(f.target).send({
        replaceBindingId: pair.bindingId, expectedRevision: row.revision,
      }).expect(201);
      expect(replacement.body).toMatchObject({ assetVersion: 10, generation: pair.generation + 1 });
      expect(replacement.body.bindingId).not.toBe(pair.bindingId);
      expect(await db.select({ revokedAt: mcpOauthGrants.revokedAt }).from(mcpOauthGrants)
        .where(eq(mcpOauthGrants.id, grantId))).toEqual([{ revokedAt: expect.any(Date) }]);
      const stale = await client.exchange(code).expect(400);
      expect(stale.body.error).toBe("invalid_grant");
      await client.tokens(replacement.body.ticket);
      expect((await f.state()).binding).toMatchObject({ id: replacement.body.bindingId, credentialState: "active" });
    },
  );

  it.each([
    ["ticket", "owner"], ["ticket", "source"], ["ticket", "origin"], ["ticket", "release"], ["ticket", "replica"], ["ticket", "unconfigured"],
    ["ticket", "target hold"], ["ticket", "target name"], ["code", "target hold"], ["code", "target name"], ["code", "target revision"],
    ["code", "owner"], ["code", "source"], ["code", "release"], ["code", "review"], ["code", "unconfigured"],
  ] as const)("rejects a %s after a change to %s without minting credentials", async (phase, change) => {
    const f = await fixture();
    await f.probe().expect(200);
    const pair = await f.issue();
    const client = phase === "code" ? await oauthClient(f.app) : f.sourceClient;
    const code = phase === "code" ? await client.code(pair.ticket) : null;
    if (change !== "replica" && change !== "unconfigured") await f.invalidate(change);
    const server = change === "replica" ? f.replica() : change === "unconfigured" ? f.ordinary : f.app;
    const denial = code ? await client.exchange(code, server) : await client.authorize(pair.ticket, server);
    expect(denial.status).toBe(400);
    expect(denial.body.error).toBe("invalid_grant");
    const [row] = await db.select().from(bindings).where(eq(bindings.id, pair.bindingId));
    if (code) {
      expect(row.grantId).toBeTruthy();
      expect(await db.select({ id: mcpOauthTokens.id }).from(mcpOauthTokens)
        .where(eq(mcpOauthTokens.grantId, row.grantId!))).toHaveLength(0);
    } else expect(row.grantId).toBeNull();
  });
});
