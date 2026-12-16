
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authAccounts,
  authSessions,
  authUsers,
  authVerifications,
  companies,
  companyMemberships,
  principalPermissionGrants,
  createDb,
  invites,
  joinRequests,
  instanceUserRoles,
} from "@paperclipai/db";
import type { AuthSignUpMode } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import type { Config } from "../config.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = `${process.env.TMPDIR ?? "/tmp"}/paperclip-invite-test-home-${process.pid}`;
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = `${process.env.PAPERCLIP_HOME}/logs`;
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const ORIGIN = "http://127.0.0.1:41998";
const PASSWORD = "correct-horse-battery-staple";
const TOKEN_HEADER = "x-paperclip-invite-token";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

function testConfig(authSignUpMode: AuthSignUpMode): Config {
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    authBaseUrlMode: "explicit",
    authPublicBaseUrl: ORIGIN,
    authSignUpMode,
    allowedHostnames: ["127.0.0.1"],
    port: 41998,
  } as unknown as Config;
}

function errorCode(res: request.Response): string | undefined {
  return res.body?.code ?? res.body?.error?.code;
}

function sessionCookieHeader(res: request.Response): string {
  const raw = res.headers["set-cookie"];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return cookies.map((cookie) => cookie.split(";")[0]).join("; ");
}

describeEmbeddedPostgres("invite-only sign-up", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let companyId!: string;
  const apps = new Map<AuthSignUpMode, express.Express>();
  const originalEnv = {
    secret: process.env.BETTER_AUTH_SECRET,
    rateLimit: process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED,
  };

  async function buildApp(mode: AuthSignUpMode, managed = true) {
    const { createBetterAuthHandler, createBetterAuthInstance, resolveBetterAuthSession } = await import(
      "../auth/better-auth.js"
    );
    const { actorMiddleware } = await import("../middleware/auth.js");
    const { accessRoutes } = await import("../routes/access.js");
    const auth = createBetterAuthInstance(db, { ...testConfig(mode), authSignUpManaged: managed }, [ORIGIN]);
    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: (req) => resolveBetterAuthSession(auth, req),
      }),
    );
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: ["127.0.0.1"],
      }),
    );
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
    });
    return app;
  }

  async function createInvite(overrides: Partial<typeof invites.$inferInsert> = {}) {
    const token = `pcp_invite_${randomUUID()}`;
    const [invite] = await db
      .insert(invites)
      .values({
        companyId,
        inviteType: "company_join",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        allowedJoinTypes: "human",
        defaultsPayload: null,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        invitedByUserId: null,
        ...overrides,
      })
      .returning();
    return { token, invite: invite! };
  }

  function signUp(mode: AuthSignUpMode, email: string, token?: string) {
    const req = request(apps.get(mode)!).post("/api/auth/sign-up/email").set("origin", ORIGIN);
    if (token) req.set(TOKEN_HEADER, token);
    return req.send({ email, password: PASSWORD, name: "Invitee" });
  }

  async function userExists(email: string) {
    const rows = await db.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.email, email));
    return rows.length > 0;
  }

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = "better-auth-secret-for-invite-sign-up-tests";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";
    database = await startEmbeddedPostgresTestDatabase("paperclip-invite-sign-up-");
    db = createDb(database.connectionString);
    const [company] = await db
      .insert(companies)
      .values({ name: "Invite Only Co", issuePrefix: `IO${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}` })
      .returning();
    companyId = company!.id;
    for (const mode of ["open", "invite", "disabled"] as const) {
      apps.set(mode, await buildApp(mode));
    }
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
    if (originalEnv.secret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = originalEnv.secret;
    if (originalEnv.rateLimit === undefined) delete process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
    else process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = originalEnv.rateLimit;
  });

  it("applies saved policy to two already-running servers without overriding operator settings", async () => {
    const { writeRegistrationMode } = await import("../services/registration-settings.js");
    const first = await buildApp("open", false);
    const second = await buildApp("open", false);
    const submit = (app: express.Express, email: string, token?: string) => {
      const req = request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN);
      if (token) req.set(TOKEN_HEADER, token);
      return req.send({ email, password: PASSWORD, name: "Invitee" });
    };
    await writeRegistrationMode(db, "disabled");
    expect((await submit(first, "blocked@example.com")).status).toBe(403);
    expect(await userExists("blocked@example.com")).toBe(false);
    await writeRegistrationMode(db, "invite");
    expect((await submit(second, "uninvited@example.com")).status).toBe(403);
    const { token } = await createInvite();
    expect((await submit(first, "valid@example.com", token)).status).toBe(200);
    expect((await submit(second, "reused@example.com", token)).status).toBe(403);
    await writeRegistrationMode(db, "open");
    expect((await submit(second, "public@example.com")).status).toBe(200);
    expect((await signUp("disabled", "still-closed@example.com")).status).toBe(400);
    expect((await signUp("invite", "still-invite@example.com")).status).toBe(403);
  });

  it("open mode still lets anyone sign up without a token", async () => {
    const res = await signUp("open", "open-mode@example.com");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await userExists("open-mode@example.com")).toBe(true);
  });

  it("disabled mode still rejects every sign-up, even one with a valid invite token", async () => {
    const { token } = await createInvite();
    const res = await signUp("disabled", "disabled-mode@example.com", token);
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
    expect(await userExists("disabled-mode@example.com")).toBe(false);
  });

  it("invite mode rejects a sign-up without a token and creates no user", async () => {
    const res = await signUp("invite", "no-token@example.com");
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe("SIGN_UP_REQUIRES_INVITE");
    expect(await userExists("no-token@example.com")).toBe(false);
  });

  it("invite mode answers a token-less sign-up for an existing email the same way, so emails cannot be probed", async () => {
    const res = await signUp("invite", "open-mode@example.com");
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe("SIGN_UP_REQUIRES_INVITE");
  });

  it("invite mode rejects unknown, revoked, expired and agent-only invite tokens with the same response", async () => {
    const revoked = await createInvite({ revokedAt: new Date() });
    const expired = await createInvite({ expiresAt: new Date(Date.now() - 1_000) });
    const agentOnly = await createInvite({ allowedJoinTypes: "agent" });
    const bodies = [];
    for (const token of ["pcp_invite_does_not_exist", revoked.token, expired.token, agentOnly.token]) {
      const res = await signUp("invite", "bad-token@example.com", token);
      expect(res.status).toBe(403);
      bodies.push(res.body);
    }
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(await userExists("bad-token@example.com")).toBe(false);
  });

  it("invite mode lets an invited person sign up, accept the invite, and then retires the token", async () => {
    const { token, invite } = await createInvite();

    const signUpRes = await signUp("invite", "invitee@example.com", token);
    expect(signUpRes.status, JSON.stringify(signUpRes.body)).toBe(200);
    const cookie = sessionCookieHeader(signUpRes);
    expect(cookie).toContain("session_token");

    const acceptRes = await request(apps.get("invite")!)
      .post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN)
      .set("cookie", cookie)
      .send({ requestType: "human" });
    expect(acceptRes.status, JSON.stringify(acceptRes.body)).toBeLessThan(300);

    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, "invitee@example.com"));
    const requests = await db.select().from(joinRequests).where(eq(joinRequests.inviteId, invite.id));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ requestType: "human", requestingUserId: user!.id, status: "approved" });
    const memberships = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, user!.id),
    ));
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({ status: "active", principalType: "user" });
    const [account] = await db.select().from(authAccounts).where(eq(authAccounts.userId, user!.id));
    expect(account.issuer).toBe("local:credential");
    const replay = await request(apps.get("invite")!).post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN).set("cookie", cookie).send({ requestType: "human" });
    expect(replay.status, JSON.stringify(replay.body)).toBeLessThan(300);
    const [acceptedInvite] = await db.select().from(invites).where(eq(invites.id, invite.id));
    expect(acceptedInvite!.acceptedAt).not.toBeNull();

    const reuse = await signUp("invite", "second-person@example.com", token);
    expect(reuse.status).toBe(403);
    expect(errorCode(reuse)).toBe("SIGN_UP_REQUIRES_INVITE");
    expect(await userExists("second-person@example.com")).toBe(false);
  });

  it("does not restore membership or grants when an approved invite is replayed after demotion", async () => {
    const { token } = await createInvite({ defaultsPayload: { human: { role: "owner" } } });
    const registration = await signUp("invite", "demoted-replay@example.com", token);
    expect(registration.status).toBe(200);
    const cookie = sessionCookieHeader(registration);
    const accept = () => request(apps.get("invite")!).post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN).set("cookie", cookie).send({ requestType: "human" });
    expect((await accept()).status).toBe(202);
    const userId = registration.body.user.id;
    await db.update(companyMemberships).set({ membershipRole: "operator" })
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, userId)));
    await db.delete(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalId, userId),
    ));
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId,
      permissionKey: "audit:view_agent_actions", scope: { projectId: "restricted-project" } });
    const membership = () => db.select().from(companyMemberships).where(eq(companyMemberships.principalId, userId));
    const grants = () => db.select().from(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId));
    const beforeMembership = await membership();
    const beforeGrants = await grants();
    const replay = await accept();
    expect(replay.status).toBe(202);
    expect(replay.body.status).toBe("approved");
    expect(await membership()).toEqual(beforeMembership);
    expect(await grants()).toEqual(beforeGrants);

    await db.delete(companyMemberships).where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, userId)));
    const fresh = await createInvite({ defaultsPayload: { human: { role: "operator" } } });
    const rejoin = await request(apps.get("invite")!).post(`/api/invites/${fresh.token}/accept`)
      .set("origin", ORIGIN).set("cookie", cookie).send({ requestType: "human" });
    expect(rejoin.status).toBe(202);
    expect(rejoin.body.id).not.toBe(replay.body.id);
    expect(await membership()).toMatchObject([{ status: "active", membershipRole: "operator" }]);
  });

  it("registers with one available database connection", async () => {
    const { token } = await createInvite();
    const single = createDb(database!.connectionString, { maxConnections: 1 });
    const { createBetterAuthHandler, createBetterAuthInstance } = await import("../auth/better-auth.js");
    const { writeRegistrationMode } = await import("../services/registration-settings.js");
    const auth = createBetterAuthInstance(single, { ...testConfig("open"), authSignUpManaged: false }, [ORIGIN]);
    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    try {
      await writeRegistrationMode(db, "open");
      await request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN).timeout(5000)
        .send({ email: "single-open@example.com", password: PASSWORD, name: "Open" }).expect(200);
      await writeRegistrationMode(db, "invite");
      const res = await request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN)
        .set(TOKEN_HEADER, token).timeout(5000)
        .send({ email: "single-connection@example.com", password: PASSWORD, name: "Invitee" });
      expect(res.status).toBe(200);
    } finally {
      await single.$client.end({ timeout: 1 });
      await writeRegistrationMode(db, "open");
    }
  });

  it("claims an invite once before acceptance and recovers through sign-in", async () => {
    const { token, invite } = await createInvite();
    const first = await signUp("invite", "one-account@example.com", token);
    expect(first.status).toBe(200);
    expect(first.body.user).not.toHaveProperty("registrationInviteId");
    const second = await signUp("invite", "another-account@example.com", token);
    expect(second.status).toBe(403);
    expect(await userExists("another-account@example.com")).toBe(false);
    const stranger = await signUp("open", "stranger@example.com");
    const wrongAccept = await request(apps.get("invite")!).post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN).set("cookie", sessionCookieHeader(stranger)).send({ requestType: "human" });
    expect(wrongAccept.status).toBe(404);
    const login = await request(apps.get("invite")!).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email: "one-account@example.com", password: PASSWORD });
    expect(login.status).toBe(200);
    const accepted = await request(apps.get("invite")!).post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN).set("cookie", sessionCookieHeader(login)).send({ requestType: "human" });
    expect(accepted.status).toBeLessThan(300);
    const [persisted] = await db.select().from(invites).where(eq(invites.id, invite.id));
    expect(persisted.registeredUserId).toBe(first.body.user.id);
  });

  it("allows only one concurrent account per invite", async () => {
    const { token, invite } = await createInvite();
    let release!: () => void;
    let acquired!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const blocker = db.transaction(async tx => {
      await tx.select().from(invites).where(eq(invites.id, invite.id)).for("update");
      acquired(); await released;
    });
    await locked;
    const pending = Promise.all([
      signUp("invite", "concurrent-a@example.com", token), signUp("invite", "concurrent-b@example.com", token),
    ]);
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%user%'`);
        expect(waiting.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 5000, interval: 10 });
    } finally { release(); }
    await blocker;
    const results = await pending;
    expect(results.filter(result => result.status === 200)).toHaveLength(1);
    expect((await userExists("concurrent-a@example.com")) !== (await userExists("concurrent-b@example.com"))).toBe(true);
    const [persisted] = await db.select().from(invites).where(eq(invites.id, invite.id));
    expect(persisted.registeredUserId).toBe(results.find(result => result.status === 200)!.body.user.id);
  });

  it.each(["revoke", "expire"] as const)("rolls registration back when %s wins its row lock", async outcome => {
    const { token, invite } = await createInvite();
    let release!: () => void;
    let acquired!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const blocker = db.transaction(async tx => {
      await tx.select().from(invites).where(eq(invites.id, invite.id)).for("update");
      acquired(); await released;
      if (outcome === "revoke") await tx.update(invites).set({ revokedAt: new Date() }).where(eq(invites.id, invite.id));
      else {
        await tx.update(invites).set({ expiresAt: sql`clock_timestamp() + interval '100 milliseconds'` }).where(eq(invites.id, invite.id));
        await tx.execute(sql`SELECT pg_sleep(0.15)`);
      }
    });
    await locked;
    const email = `registration-lock-${outcome}@example.com`;
    const pending = Promise.resolve(signUp("invite", email, token));
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%user%'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5000, interval: 10 });
    } finally { release(); }
    await blocker;
    expect((await pending).status).toBeGreaterThanOrEqual(400);
    expect(await userExists(email)).toBe(false);
    const [persisted] = await db.select().from(invites).where(eq(invites.id, invite.id));
    expect(persisted.registeredUserId).toBeNull();
  });

  it("does not consume an invite for invalid password or failed credential insertion", async () => {
    const { token, invite } = await createInvite();
    const invalid = await request(apps.get("invite")!).post("/api/auth/sign-up/email").set("origin", ORIGIN)
      .set(TOKEN_HEADER, token).send({ email: "rollback@example.com", password: "short", name: "Rollback" });
    expect(invalid.status).toBeGreaterThanOrEqual(400);
    await db.execute(sql`CREATE FUNCTION test_fail_invite_account() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF EXISTS (SELECT 1 FROM "user" WHERE id = NEW.user_id AND email = 'rollback@example.com')
        THEN RAISE EXCEPTION 'synthetic credential failure'; END IF; RETURN NEW; END; $$`);
    await db.execute(sql`CREATE TRIGGER test_fail_invite_account BEFORE INSERT ON account FOR EACH ROW EXECUTE FUNCTION test_fail_invite_account()`);
    try {
      const failed = await signUp("invite", "rollback@example.com", token);
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect(await userExists("rollback@example.com")).toBe(false);
      const [persisted] = await db.select().from(invites).where(eq(invites.id, invite.id));
      expect(persisted.registeredUserId).toBeNull();
    } finally {
      await db.execute(sql`DROP TRIGGER test_fail_invite_account ON account`);
      await db.execute(sql`DROP FUNCTION test_fail_invite_account()`);
    }
    expect((await signUp("invite", "rollback@example.com", token)).status).toBe(200);
  });

  it("rejects a client-supplied internal registration invite ID", async () => {
    const { invite } = await createInvite();
    const response = await request(apps.get("open")!).post("/api/auth/sign-up/email").set("origin", ORIGIN)
      .send({ email: "untrusted-field@example.com", password: PASSWORD, name: "Untrusted", registrationInviteId: invite.id });
    expect(response.status).toBe(400);
    expect(await userExists("untrusted-field@example.com")).toBe(false);
    const [persisted] = await db.select().from(invites).where(eq(invites.id, invite.id));
    expect(persisted.registeredUserId).toBeNull();
  });

  it.each(["revoke", "expire", "valid"] as const)("rechecks %s after the acceptance row lock", async outcome => {
    const { token, invite } = await createInvite();
    const registration = await signUp("invite", `lock-${outcome}@example.com`, token);
    expect(registration.status).toBe(200);
    let release!: () => void;
    let acquired!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const blocker = db.transaction(async tx => {
      await tx.select().from(invites).where(eq(invites.id, invite.id)).for("update");
      acquired();
      await released;
      if (outcome === "revoke") await tx.update(invites).set({ revokedAt: new Date() }).where(eq(invites.id, invite.id));
      if (outcome === "expire") {
        await tx.update(invites).set({ expiresAt: sql`clock_timestamp() + interval '100 milliseconds'` }).where(eq(invites.id, invite.id));
        await tx.execute(sql`SELECT pg_sleep(0.15)`);
      }
    });
    await locked;
    const acceptance = Promise.resolve(request(apps.get("invite")!).post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN).set("cookie", sessionCookieHeader(registration)).send({ requestType: "human" }));
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%invites%'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5000, interval: 10 });
    } finally { release(); }
    await blocker;
    const response = await acceptance;
    expect(response.status, JSON.stringify(response.body)).toBe(outcome === "valid" ? 202 : 409);
    const requests = await db.select().from(joinRequests).where(eq(joinRequests.inviteId, invite.id));
    expect(requests).toHaveLength(outcome === "valid" ? 1 : 0);
    const memberships = await db.select().from(companyMemberships).where(eq(companyMemberships.principalId, registration.body.user.id));
    expect(memberships).toHaveLength(outcome === "valid" ? 1 : 0);
  });

  it("invite mode accepts a bootstrap invite token for the first admin", async () => {
    const { token } = await createInvite({
      companyId: null,
      inviteType: "bootstrap_ceo",
      invitedByUserId: "system",
    });
    const res = await signUp("invite", "first-admin@example.com", token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const accepted = await request(apps.get("invite")!).post(`/api/invites/${token}/accept`)
      .set("origin", ORIGIN).set("cookie", sessionCookieHeader(res)).send({ requestType: "human" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    const roles = await db.select().from(instanceUserRoles).where(eq(instanceUserRoles.userId, res.body.user.id));
    expect(roles).toHaveLength(1);
    expect(roles[0].role).toBe("instance_admin");
  });

  it("rejects creation without a verified request hook even when a token is supplied", async () => {
    const { inviteSignUpAuthOptions } = await import("../auth/invite-sign-up-gate.js");
    const auth = betterAuth({
      baseURL: ORIGIN,
      secret: process.env.BETTER_AUTH_SECRET,
      trustedOrigins: [ORIGIN],
      database: drizzleAdapter(db, {
        provider: "pg",
        schema: { user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications },
      }),
      emailAndPassword: { enabled: true, requireEmailVerification: false },
      rateLimit: { enabled: false },
      user: { additionalFields: { registrationInviteId: { type: "string", required: false, input: false, returned: false } } },
      databaseHooks: inviteSignUpAuthOptions(db).databaseHooks,
    });
    const { createBetterAuthHandler } = await import("../auth/better-auth.js");
    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));

    const rejected = await request(app)
      .post("/api/auth/sign-up/email")
      .set("origin", ORIGIN)
      .send({ email: "backstop@example.com", password: PASSWORD, name: "Backstop" });
    expect(rejected.status).toBe(403);
    expect(errorCode(rejected)).toBe("SIGN_UP_REQUIRES_INVITE");
    expect(await userExists("backstop@example.com")).toBe(false);

    const { token } = await createInvite();
    const unverified = await request(app)
      .post("/api/auth/sign-up/email")
      .set("origin", ORIGIN)
      .set(TOKEN_HEADER, token)
      .send({ email: "backstop@example.com", password: PASSWORD, name: "Backstop" });
    expect(unverified.status).toBe(403);
    expect(await userExists("backstop@example.com")).toBe(false);
  });
});
