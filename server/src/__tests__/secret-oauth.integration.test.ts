import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import express from "express";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, companies, companyMemberships, companySecretBindings, companySecrets, createDb, secretOauthGrants, secretOauthStates, agents, heartbeatRuns } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { secretRoutes } from "../routes/secrets.js";
import { runtimeConnectionIntentRoutes } from "../routes/connection-intents.js";
import { maskRefreshedSecretOutput, reachableSecretFreshEnvironment } from "../services/heartbeat/secret-fresh-environment.js";
import { createRunOutputSecretStore } from "../services/run-secret-redaction.js";
import { secretService } from "../services/secrets.js";
import { registerSecretOAuthRefresher, secretOAuthService } from "../services/secret-oauth.js";
import { registerOAuthSecretFreshener } from "../services/secret-oauth-hook.js";
import { createRuntimeToolsToken, signRuntimeToolsClaims, verifyRuntimeToolsToken } from "../runtime-tools-token.js";
import { resolvePaperclipInstanceId } from "../home-paths.js";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/index.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("OAuth secrets over local HTTP", () => {
  let fixture: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let keyDir: string;
  let provider: Server;
  let origin: string;
  let companyId: string;
  let issuePrefix: string;
  const userId = `oauth-secret-user-${randomUUID()}`;
  const calls: Array<{ params: URLSearchParams; authorization: string | undefined }> = [];
  const providerState = {
    refreshToken: "refresh-1", issued: 0, expiresIn: 1800, rejectRefresh: false, unavailable: false, omitRefreshToken: false,
    beforeResponse: null as null | (() => Promise<void>),
  };

  const runtime = { deploymentMode: "local_trusted", deploymentExposure: "private" } as const;

  function appFor(actorUserId = userId, actor?: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor ?? { type: "board", userId: actorUserId, source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    app.use("/api", secretRoutes(db));
    app.use("/api", toolAccessRoutes(db, { deploymentMode: "local_trusted", deploymentExposure: "private", paperclipCloudConnector: null }));
    app.use(errorHandler);
    return app;
  }

  async function createOAuthSecret(app: express.Express, overrides: Record<string, unknown> = {}) {
    const name = `Accounting API ${randomUUID().slice(0, 8)}`;
    const created = await request(app).post(`/api/companies/${companyId}/secrets/oauth`).send({
      name,
      authorizationUrl: `${origin}/authorize`,
      tokenUrl: `${origin}/token`,
      clientId: "client-123",
      clientSecret: "client-secret-456",
      scopes: ["accounting.read", "offline_access"],
      ...overrides,
    }).expect(201);
    return created.body as { secret: { id: string; name: string }; grant: { status: string } };
  }

  const companionValue = (secretId: string) =>
    secretService(db).resolveSystemSecretValue(companyId, secretId, "latest", "oauth_secret", "test");

  async function signIn(app: express.Express, secretId: string) {
    const started = await request(app).post(`/api/secrets/${secretId}/oauth/authorize`).send({}).expect(200);
    const authorization = new URL(started.body.authorizationUrl);
    const state = authorization.searchParams.get("state")!;
    const callback = await request(app).get("/api/tools/oauth/callback")
      .query({ state, code: "auth-code-1" }).set("accept", "text/html");
    return { authorization, state, callback };
  }

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "secret-oauth-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "http://127.0.0.1:3100");
    fixture = await startEmbeddedPostgresTestDatabase("secret-oauth-");
    db = createDb(fixture.connectionString);
    registerSecretOAuthRefresher(db, runtime);
    issuePrefix = `S${randomUUID().slice(0, 5)}`;
    const [company] = await db.insert(companies).values({ name: "OAuth secret fixture", issuePrefix }).returning();
    companyId = company!.id;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "admin",
    });
    provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      calls.push({ params, authorization: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      if (providerState.unavailable) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "temporarily_unavailable" }));
        return;
      }
      if (params.get("grant_type") === "refresh_token") {
        if (providerState.rejectRefresh || params.get("refresh_token") !== providerState.refreshToken) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
      }
      const beforeResponse = providerState.beforeResponse;
      providerState.beforeResponse = null;
      await beforeResponse?.();
      providerState.issued += 1;
      if (!providerState.omitRefreshToken) providerState.refreshToken = `refresh-${providerState.issued + 1}`;
      res.end(JSON.stringify({
        access_token: `access-${providerState.issued}`,
        ...(providerState.omitRefreshToken ? {} : { refresh_token: providerState.refreshToken }),
        expires_in: providerState.expiresIn,
        scope: "accounting.read offline_access",
        token_type: "Bearer",
      }));
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    calls.length = 0;
    providerState.rejectRefresh = false;
    providerState.unavailable = false;
    providerState.omitRefreshToken = false;
    providerState.expiresIn = 1800;
    providerState.beforeResponse = null;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => provider?.close(() => resolve()));
    await fixture?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });

  it("signs in through the shared callback and serves the access token as the secret value", async () => {
    const app = appFor();
    const { secret, grant } = await createOAuthSecret(app);
    expect(grant.status).toBe("pending");

    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
      .rejects.toMatchObject({ details: { code: "oauth_secret_not_connected" } });

    const { authorization, callback } = await signIn(app, secret.id);
    expect(authorization.origin + authorization.pathname).toBe(`${origin}/authorize`);
    expect(authorization.searchParams.get("client_id")).toBe("client-123");
    expect(authorization.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:3100/api/tools/oauth/callback");
    expect(authorization.searchParams.get("scope")).toBe("accounting.read offline_access");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");

    expect(callback.status).toBe(303);
    expect(callback.headers.location).toBe(`/${issuePrefix}/company/settings/secrets?oauth=connected&secret=${secret.id}`);
    const exchange = calls.at(-1)!;
    expect(exchange.params.get("grant_type")).toBe("authorization_code");
    expect(exchange.params.get("code")).toBe("auth-code-1");
    expect(exchange.params.get("code_verifier")).toBeTruthy();
    expect(exchange.params.get("client_secret")).toBe("client-secret-456");

    const accessToken = await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    expect(accessToken).toBe(`access-${providerState.issued}`);

    const listed = await request(app).get(`/api/companies/${companyId}/secrets/oauth`).expect(200);
    const view = listed.body.grants.find((row: { secretId: string }) => row.secretId === secret.id);
    expect(view).toMatchObject({ status: "connected", hasClientSecret: true, grantedScopes: ["accounting.read", "offline_access"] });
    expect(JSON.stringify(listed.body)).not.toContain("client-secret-456");
    expect(JSON.stringify(listed.body)).not.toContain("refresh-");

    const visible = await request(app).get(`/api/companies/${companyId}/secrets`).expect(200);
    const visibleText = JSON.stringify(visible.body);
    expect(visibleText).not.toContain("oauth_secret.");
    expect(visibleText).not.toContain("client-secret-456");
    const [signedIn] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(await db.select().from(secretOauthStates).where(eq(secretOauthStates.grantId, signedIn!.id))).toHaveLength(0);
  });

  it("refreshes an expiring token once for concurrent readers and keeps the rotated refresh token", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const before = providerState.issued;
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() + 30_000), lastRefreshedAt: new Date(Date.now() - 1_770_000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    calls.length = 0;

    const values = await Promise.all(Array.from({ length: 5 }, () =>
      secretService(db).resolveSecretValue(companyId, secret.id, "latest")));
    expect(new Set(values)).toEqual(new Set([`access-${before + 1}`]));
    expect(calls.filter((call) => call.params.get("grant_type") === "refresh_token")).toHaveLength(1);

    const forced = await request(app).post(`/api/secrets/${secret.id}/oauth/refresh`).send({}).expect(200);
    expect(forced.body.status).toBe("connected");
    expect(calls.at(-1)!.params.get("refresh_token")).toBe(`refresh-${before + 2}`);
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(`access-${before + 2}`);
  });

  it("asks for a new sign-in when the provider revokes the grant, then recovers", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    providerState.rejectRefresh = true;

    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
      .rejects.toMatchObject({ details: { code: "oauth_reauthorization_required" } });
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ status: "needs_reauthorization", refreshLeaseId: null });

    providerState.rejectRefresh = false;
    const { callback } = await signIn(app, secret.id);
    expect(callback.status).toBe(303);
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(`access-${providerState.issued}`);
  });

  it("fails closed when an earlier refresh stopped part way", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants).set({
      accessTokenExpiresAt: new Date(Date.now() - 1000),
      refreshLeaseId: "abandoned",
      refreshLeaseExpiresAt: new Date(Date.now() - 1000),
    }).where(eq(secretOauthGrants.secretId, secret.id));
    calls.length = 0;
    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
      .rejects.toMatchObject({ details: { code: "oauth_refresh_outcome_unknown" } });
    expect(calls).toHaveLength(0);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({
      status: "needs_reauthorization", lastErrorCode: "oauth_refresh_outcome_unknown", refreshLeaseId: null,
    });
  });

  it("asks for a new sign-in when the provider answered but the tokens could not be saved", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const [before] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    const signInRefreshToken = await companionValue(before!.refreshTokenSecretId!);
    providerState.beforeResponse = async () => {
      await db.update(companySecrets).set({ status: "archived" }).where(eq(companySecrets.id, secret.id));
    };
    await expect(secretOAuthService(db, runtime).refresh(secret.id, { force: true }))
      .rejects.toMatchObject({ details: { code: "oauth_refresh_outcome_unknown" } });
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ status: "needs_reauthorization", refreshLeaseId: null });
    const stored = await companionValue(grant!.refreshTokenSecretId!);
    expect(stored).toBe(signInRefreshToken);
  });

  it("keeps a refresh that ran while the caller's transaction rolled back", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    let seenInTransaction = "";
    await expect(db.transaction(async (tx) => {
      await tx.select().from(companySecrets).where(eq(companySecrets.id, secret.id));
      seenInTransaction = await secretService(tx).resolveSecretValue(companyId, secret.id, "latest");
      throw new Error("caller rolled back");
    }, { isolationLevel: "repeatable read" })).rejects.toThrow("caller rolled back");
    expect(seenInTransaction).toBe(`access-${providerState.issued}`);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(await companionValue(grant!.refreshTokenSecretId!))
      .toBe(providerState.refreshToken);
    await request(app).post(`/api/secrets/${secret.id}/oauth/refresh`).send({}).expect(200);
  });

  it("checks the binding before it refreshes, and serves only the latest version", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    calls.length = 0;
    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest", {
      consumerType: "agent", consumerId: randomUUID(), actorType: "agent", actorId: null, configPath: "env.NOT_BOUND",
    })).rejects.toMatchObject({ details: { code: "binding_missing" } });
    expect(calls).toHaveLength(0);

    await expect(secretService(db).resolveSecretValue(companyId, secret.id, 1))
      .rejects.toMatchObject({ details: { code: "oauth_secret_version_pinned" } });

    const agentId = randomUUID();
    const pinnedTarget = { targetType: "agent" as const, targetId: agentId };
    const pinned = { details: { code: "oauth_secret_version_pinned" } };
    await expect(secretService(db).createBinding({
      companyId, secretId: secret.id, ...pinnedTarget, configPath: "env.ACCOUNTING_TOKEN", versionSelector: 1,
    })).rejects.toMatchObject(pinned);
    await expect(secretService(db).syncSecretRefsForTarget(companyId, pinnedTarget, [
      { secretId: secret.id, configPath: "env.ACCOUNTING_TOKEN", versionSelector: 1 },
    ])).rejects.toMatchObject(pinned);
    await expect(secretService(db).syncEnvBindingsForTarget(companyId, pinnedTarget, {
      ACCOUNTING_TOKEN: { type: "secret_ref", secretId: secret.id, version: 1 },
    })).rejects.toMatchObject(pinned);
    expect(await db.select().from(companySecretBindings).where(eq(companySecretBindings.secretId, secret.id))).toHaveLength(0);
    await secretService(db).syncEnvBindingsForTarget(companyId, pinnedTarget, {
      ACCOUNTING_TOKEN: { type: "secret_ref", secretId: secret.id, version: "latest" },
    });
    expect(await db.select().from(companySecretBindings).where(eq(companySecretBindings.secretId, secret.id))).toHaveLength(1);

    registerOAuthSecretFreshener(null);
    try {
      await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
        .rejects.toMatchObject({ details: { code: "oauth_secret_refresher_unavailable" } });
    } finally {
      registerSecretOAuthRefresher(db, runtime);
    }
  });

  it("does not refresh a short-lived token on every read", async () => {
    const app = appFor();
    providerState.expiresIn = 120;
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    calls.length = 0;
    await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    expect(calls).toHaveLength(0);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() + 20_000), lastRefreshedAt: new Date(Date.now() - 100_000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    expect(calls.filter((call) => call.params.get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  it("serves the stored token while it is valid when the provider is unavailable", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const stored = await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    const expiresIn = (ms: number) => db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() + ms), lastRefreshedAt: new Date(Date.now() - 1_500_000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    providerState.unavailable = true;
    await expiresIn(180_000);
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(stored);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ status: "connected", refreshLeaseId: null });
    expect(grant!.lastErrorCode).toBeTruthy();
    await expiresIn(30_000);
    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest")).rejects.toThrow();
  });

  it("rejects a callback from a different user and keeps the state for the owner", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const started = await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}).expect(200);
    const state = new URL(started.body.authorizationUrl).searchParams.get("state")!;
    const other = await request(appFor("someone-else")).get("/api/tools/oauth/callback").query({ state, code: "stolen" });
    expect(other.status).toBe(403);
    expect(await db.select().from(secretOauthStates).where(eq(secretOauthStates.state, state))).toHaveLength(1);
  });

  it("shows the interstitial on a cross-site return and reports a provider denial", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const started = await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}).expect(200);
    const state = new URL(started.body.authorizationUrl).searchParams.get("state")!;
    const crossSite = await request(app).get("/api/tools/oauth/callback").query({ state, error: "access_denied" })
      .set("accept", "text/html").set("sec-fetch-site", "cross-site").set("sec-fetch-mode", "navigate");
    expect(crossSite.status).toBe(200);
    expect(crossSite.text).toContain("http-equiv");
    const denied = await request(app).get("/api/tools/oauth/callback")
      .query({ state, error: "access_denied", error_description: "Requested wrong\u0007 apps scopes" })
      .set("accept", "text/html");
    expect(denied.status).toBe(303);
    expect(denied.headers.location).toContain("oauth=failed");
    expect(denied.headers.location).toContain("code=oauth_authorization_denied");
    expect(denied.headers.location).not.toContain("error_description");
    expect(denied.headers.location).not.toContain("Requested");
    const returned = new URL(denied.headers.location, "http://paperclip.test").searchParams;
    expect(returned.get("provider_error")).toBe("access_denied");

    const again = await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}).expect(200);
    const unlisted = await request(app).get("/api/tools/oauth/callback")
      .query({ state: new URL(again.body.authorizationUrl).searchParams.get("state")!, error: "call_this_number" })
      .set("accept", "text/html");
    expect(unlisted.headers.location).not.toContain("provider_error");
    expect(unlisted.headers.location).not.toContain("call_this_number");
    const third = await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}).expect(200);
    const json = await request(app).get("/api/tools/oauth/callback")
      .query({ state: new URL(third.body.authorizationUrl).searchParams.get("state")!, error: "invalid_scope", error_description: "planted text" });
    expect(json.status).toBe(400);
    expect(json.body.error).toBe("The authorization server rejected the requested permissions.");
    expect(JSON.stringify(json.body)).not.toContain("planted text");
  });

  it("keeps the OAuth marker out of the ordinary secret routes and refuses a pasted value", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);

    const patched = await request(app).patch(`/api/secrets/${secret.id}`)
      .send({ description: "edited", providerMetadata: {} }).expect(200);
    expect(patched.body.providerMetadata).toMatchObject({ oauthSecret: true });

    const forged = await request(app).post(`/api/companies/${companyId}/secrets`).send({
      name: `Forged ${randomUUID().slice(0, 8)}`, value: "plain", providerMetadata: { oauthSecret: true },
    });
    expect(forged.status).toBe(422);
    const plain = await request(app).post(`/api/companies/${companyId}/secrets`)
      .send({ name: `Plain ${randomUUID().slice(0, 8)}`, value: "plain" }).expect(201);
    await request(app).patch(`/api/secrets/${plain.body.id}`).send({ providerMetadata: { oauthSecret: true } }).expect(422);

    const rotated = await request(app).post(`/api/secrets/${secret.id}/rotate`).send({ value: "pasted" });
    expect(rotated.status).toBe(422);
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(`access-${providerState.issued}`);

    await db.delete(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
      .rejects.toMatchObject({ details: { code: "oauth_secret_not_connected" } });
  });

  it("does not let a refresh that lost to a new sign-in overwrite the new tokens", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    providerState.beforeResponse = async () => {
      await db.update(secretOauthGrants)
        .set({ refreshLeaseId: null, refreshLeaseExpiresAt: null, accessTokenExpiresAt: new Date(Date.now() + 3_600_000) })
        .where(eq(secretOauthGrants.secretId, secret.id));
    };
    const versionBefore = (await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id)))[0]!.latestVersion;
    const [grantBefore] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    const refreshVersionBefore = (await db.select().from(companySecrets)
      .where(eq(companySecrets.id, grantBefore!.refreshTokenSecretId!)))[0]!.latestVersion;

    await expect(secretOAuthService(db, runtime).refresh(secret.id, { force: true }))
      .rejects.toMatchObject({ details: { code: "oauth_refresh_superseded" } });
    expect((await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id)))[0]!.latestVersion).toBe(versionBefore);
    expect((await db.select().from(companySecrets)
      .where(eq(companySecrets.id, grantBefore!.refreshTokenSecretId!)))[0]!.latestVersion).toBe(refreshVersionBefore);
  });

  it("serves the new token to a reader whose refresh lost to a sign-in", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    providerState.beforeResponse = async () => {
      await db.update(secretOauthGrants)
        .set({ refreshLeaseId: null, refreshLeaseExpiresAt: null, accessTokenExpiresAt: new Date(Date.now() + 3_600_000) })
        .where(eq(secretOauthGrants.secretId, secret.id));
    };
    const stored = await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    expect(stored).toMatch(/^access-/);
  });

  it("does not contact the provider for a disabled secret", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await request(app).patch(`/api/secrets/${secret.id}`).send({ status: "disabled" }).expect(200);
    const callsBefore = calls.length;
    for (const action of ["refresh", "authorize"]) {
      const refused = await request(app).post(`/api/secrets/${secret.id}/oauth/${action}`);
      expect(refused.status).toBe(422);
      expect(refused.body.details).toMatchObject({ code: "oauth_secret_inactive" });
    }
    expect(calls.length).toBe(callsBefore);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ status: "connected", lastErrorCode: null });
  });

  it("drops the refresh token and pending sign-ins when the client changes", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const [before] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).expect(200);
    await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ usePkce: false }).expect(200);
    expect(await db.select().from(secretOauthStates).where(eq(secretOauthStates.grantId, before!.id))).toHaveLength(0);
    await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).expect(200);
    const updated = await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientId: "another-client" }).expect(200);
    expect(updated.body).toMatchObject({ status: "needs_reauthorization", hasRefreshToken: false });
    expect(await db.select().from(secretOauthStates).where(eq(secretOauthStates.grantId, before!.id))).toHaveLength(0);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, before!.refreshTokenSecretId!))).toHaveLength(0);
  });

  it("gives a run a narrow way to fetch the current token again", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://paperclip.test/api/");
    vi.stubEnv("BETTER_AUTH_SECRET", "test-signing-secret");
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name: "Token reader", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, permissions: {}, status: "idle",
    });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", contextSnapshot: {} });
    const svc = secretService(db);
    await svc.createBinding({
      companyId, secretId: secret.id, targetType: "agent", targetId: agentId, configPath: "env.ACCOUNTING_TOKEN",
    });
    const resolved = await svc.resolveAdapterConfigForRuntime(
      companyId,
      { env: { ACCOUNTING_TOKEN: { type: "secret_ref", secretId: secret.id, version: "latest" } } },
      { consumerType: "agent", consumerId: agentId, actorType: "agent", actorId: agentId, heartbeatRunId: runId },
    );
    const env = resolved.config.env as Record<string, string>;
    const first = env.ACCOUNTING_TOKEN!;
    expect(first).toBe(`access-${providerState.issued}`);
    expect(env.ACCOUNTING_TOKEN_FRESH_URL).toBe("http://paperclip.test/runtime-tools/secrets/fresh");
    const capability = env.ACCOUNTING_TOKEN_FRESH_TOKEN!;
    expect(capability).toBeTruthy();
    expect(resolved.secretKeys.has("ACCOUNTING_TOKEN_FRESH_TOKEN")).toBe(true);
    expect(reachableSecretFreshEnvironment({ kind: "local" }, env)).toBe(env);
    expect(reachableSecretFreshEnvironment({ kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd: "/workspace" }, env))
      .toEqual({ ACCOUNTING_TOKEN: first });

    const runtimeApp = express();
    runtimeApp.use(express.json());
    runtimeApp.use(runtimeConnectionIntentRoutes(db));
    runtimeApp.use(errorHandler);
    const post = () => request(runtimeApp).post("/runtime-tools/secrets/fresh");

    const same = await post().set("authorization", `Bearer ${capability}`).expect(200);
    expect(same.text).toBe(first);
    expect(same.headers["cache-control"]).toBe("no-store");

    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    const maskOutput = vi.fn();
    maskRefreshedSecretOutput(runId, env, maskOutput);
    const renewed = await post().set("authorization", `Bearer ${capability}`).expect(200);
    expect(renewed.text).toBe(`access-${providerState.issued}`);
    expect(renewed.text).not.toBe(first);
    expect(maskOutput).toHaveBeenCalledWith([renewed.text]);
    expect(await createRunOutputSecretStore(db).valuesForRun(companyId, runId)).toContain(renewed.text);

    await post().expect(401);
    await post().set("authorization", `Bearer ${capability.slice(0, -2)}xx`).expect(401);
    expect(verifyRuntimeToolsToken(capability)).toBeNull();
    expect(verifyRuntimeToolsToken(capability, "github_credentials")).toBeNull();
    const otherScope = createRuntimeToolsToken({ agentId, companyId, runId, responsibleUserId: userId, scope: "github_credentials" })!;
    await post().set("authorization", `Bearer ${otherScope.token}`).expect(401);
    const allClaims = {
      company_id: companyId, instance_id: resolvePaperclipInstanceId(), sub: agentId, agent_id: agentId, run_id: runId,
      responsible_user_id: userId, secret_id: secret.id, config_path: "env.ACCOUNTING_TOKEN",
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600,
    };
    const wrongScope = { ...allClaims, scope: "github_credentials" };
    const freshScope = { ...allClaims, scope: "secret_fresh" };
    await post().set("authorization", `Bearer ${signRuntimeToolsClaims(wrongScope)}`).expect(401);
    expect(verifyRuntimeToolsToken(signRuntimeToolsClaims(freshScope)!)).toBeNull();
    await post().set("authorization", `Bearer ${capability}`).set("origin", "https://evil.example").expect(403);

    await post().set("authorization", `Bearer ${capability}`).set("cookie", "session=1").expect(403);

    await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } })
      .where(eq(heartbeatRuns.id, runId));
    const stopped = await post().set("authorization", `Bearer ${capability}`);
    expect(stopped.status).toBe(403);
    expect(stopped.text).not.toContain("access-");
    await db.update(heartbeatRuns).set({ resultJson: { freshContinuationSupersededAt: new Date().toISOString() } })
      .where(eq(heartbeatRuns.id, runId));
    await post().set("authorization", `Bearer ${capability}`).expect(403);
    await db.update(heartbeatRuns).set({ resultJson: null }).where(eq(heartbeatRuns.id, runId));
    await post().set("authorization", `Bearer ${capability}`).expect(200);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    await post().set("authorization", `Bearer ${capability}`).expect(403);

    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    await post().set("authorization", `Bearer ${capability}`).expect(200);
    await db.delete(companySecretBindings).where(and(
      eq(companySecretBindings.secretId, secret.id), eq(companySecretBindings.targetId, agentId),
    ));
    const unbound = await post().set("authorization", `Bearer ${capability}`);
    expect(unbound.status).toBe(403);
    expect(unbound.text).not.toContain("access-");
  });

  it("refuses agents and users of another company, and logs every change", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const body = { name: "Blocked", authorizationUrl: `${origin}/authorize`, tokenUrl: `${origin}/token`, clientId: "c" };
    const statesBefore = (await db.select().from(secretOauthStates)).length;
    const outsiders: Array<[string, express.Express]> = [
      ["agent", appFor(userId, { type: "agent", agentId: randomUUID(), companyId, source: "agent_key" } as Express.Request["actor"])],
      ["other company", appFor("outsider", {
        type: "board", userId: "outsider", source: "session", isInstanceAdmin: false, companyIds: [randomUUID()],
      } as Express.Request["actor"])],
    ];
    for (const [who, outsider] of outsiders) {
      const responses = [
        await request(outsider).get(`/api/companies/${companyId}/secrets/oauth`),
        await request(outsider).post(`/api/companies/${companyId}/secrets/oauth`).send(body),
        await request(outsider).patch(`/api/secrets/${secret.id}/oauth`).send({ scopes: ["x"] }),
        await request(outsider).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}),
        await request(outsider).post(`/api/secrets/${secret.id}/oauth/refresh`).send({}),
      ];
      for (const response of responses) expect([who, response.status === 404 ? 403 : response.status]).toEqual([who, 403]);
      expect(JSON.stringify(responses.map((response) => response.body))).not.toContain("client-123");
    }
    expect(await db.select().from(secretOauthStates)).toHaveLength(statesBefore);

    await signIn(app, secret.id);
    await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientId: "client-456" }).expect(200);
    await signIn(app, secret.id);
    await request(app).post(`/api/secrets/${secret.id}/oauth/refresh`).send({}).expect(200);
    const logged = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityType, "secret"), eq(activityLog.entityId, secret.id)));
    expect(logged.map((row) => row.action).sort()).toEqual([
      "secret.created", "secret.oauth_connected", "secret.oauth_connected", "secret.oauth_refreshed",
      "secret.oauth_sign_in_started", "secret.oauth_sign_in_started", "secret.oauth_updated",
    ]);
    expect(JSON.stringify(logged)).not.toMatch(/access-\d|refresh-\d|client-secret-456/);
  });

  it("refuses to finish a sign-in for a user who became a viewer", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const started = await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}).expect(200);
    const state = new URL(started.body.authorizationUrl).searchParams.get("state")!;
    const membership = and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, userId));
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(membership);
    try {
      calls.length = 0;
      const callback = await request(app).get("/api/tools/oauth/callback").query({ state, code: "auth-code-1" });
      expect(callback.status).toBe(403);
      expect(callback.body.details).toMatchObject({ code: "oauth_sign_in_forbidden" });
      expect(calls).toHaveLength(0);
      const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
      expect(grant!.status).toBe("pending");
    } finally {
      await db.update(companyMemberships).set({ membershipRole: "admin" }).where(membership);
    }
  });

  it("does not keep the earlier refresh token when a new sign-in returns none", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const [first] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(first!.refreshTokenSecretId).toBeTruthy();

    providerState.omitRefreshToken = true;
    await request(app).post(`/api/secrets/${secret.id}/oauth/refresh`).expect(200);
    const [refreshed] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(refreshed!.refreshTokenSecretId).toBe(first!.refreshTokenSecretId);

    const { callback } = await signIn(app, secret.id);
    expect(callback.headers.location).toContain("oauth=connected");
    const [second] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(second).toMatchObject({ status: "connected", refreshTokenSecretId: null });
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, first!.refreshTokenSecretId!))).toHaveLength(0);
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(`access-${providerState.issued}`);
  });

  it("refuses a sign-in whose settings changed while the provider was answering", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    providerState.beforeResponse = async () => {
      await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientId: "replacement-client" }).expect(200);
    };
    const { callback } = await signIn(app, secret.id);
    expect(calls.at(-1)!.params.get("client_id")).toBe("client-123");
    expect(callback.headers.location).toContain("oauth=failed");
    expect(callback.headers.location).toContain("code=oauth_sign_in_superseded");
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ clientId: "replacement-client", status: "pending", refreshTokenSecretId: null });
    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
      .rejects.toMatchObject({ details: { code: "oauth_secret_not_connected" } });
  });

  it("finishes the first callback when a duplicate arrives during the token exchange", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const started = await request(app).post(`/api/secrets/${secret.id}/oauth/authorize`).send({}).expect(200);
    const state = new URL(started.body.authorizationUrl).searchParams.get("state")!;
    const callback = () => request(app).get("/api/tools/oauth/callback")
      .query({ state, code: "auth-code-1" }).set("accept", "text/html");
    const duplicate: { location: string | null } = { location: null };
    providerState.beforeResponse = async () => { duplicate.location = (await callback()).headers.location ?? ""; };
    calls.length = 0;
    const first = await callback();
    expect(first.headers.location).toContain("oauth=connected");
    expect(duplicate.location).not.toBeNull();
    expect(duplicate.location).not.toContain("oauth=connected");
    expect(calls).toHaveLength(1);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ status: "connected", lastErrorCode: null });
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(`access-${providerState.issued}`);
  });

  it("sends a replacement client secret only with the client it belongs to", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const [before] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    providerState.beforeResponse = async () => {
      await request(app).patch(`/api/secrets/${secret.id}/oauth`)
        .send({ clientId: "replacement-client", clientSecret: "replacement-secret" }).expect(200);
    };
    calls.length = 0;
    await expect(secretOAuthService(db, runtime).refresh(secret.id, { force: true }))
      .rejects.toMatchObject({ details: { code: "oauth_refresh_superseded" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.get("client_id")).toBe("client-123");
    expect(calls[0]!.params.get("client_secret")).toBe("client-secret-456");
    const [after] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(after).toMatchObject({ clientId: "replacement-client", status: "needs_reauthorization", refreshTokenSecretId: null });
    expect(after!.clientSecretSecretId).not.toBe(before!.clientSecretSecretId);
    expect(await companionValue(after!.clientSecretSecretId!)).toBe("replacement-secret");
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, before!.clientSecretSecretId!))).toHaveLength(0);
  });

  it("never writes a replacement client secret into the secret an earlier client used", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const grantRow = async () => (await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id)))[0]!;
    const original = (await grantRow()).clientSecretSecretId!;

    await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientId: "replacement-client" }).expect(200);
    expect((await grantRow()).clientSecretSecretId).toBe(original);
    expect(await companionValue(original)).toBe("client-secret-456");

    const saved = await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientSecret: "replacement-secret" }).expect(200);
    expect(saved.body.hasClientSecret).toBe(true);
    const replacement = (await grantRow()).clientSecretSecretId!;
    expect(replacement).not.toBe(original);
    expect(await companionValue(replacement)).toBe("replacement-secret");
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, original))).toHaveLength(0);

    const cleared = await request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientSecret: null }).expect(200);
    expect(cleared.body.hasClientSecret).toBe(false);
    expect((await grantRow()).clientSecretSecretId).toBeNull();
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, replacement))).toHaveLength(0);
  });

  it("does not undo a sign-in that finished while an expired token was being read", async () => {
    const app = appFor();
    providerState.omitRefreshToken = true;
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    await db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000), lastRefreshedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    let armed = true;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "update" || !armed) return Reflect.get(target, prop, receiver);
        return (table: unknown) => ({
          set: (values: unknown) => ({
            where: (condition: unknown) => ({
              returning: async (fields: unknown) => {
                armed = false;
                await signIn(app, secret.id);
                return (target.update as (...args: unknown[]) => any)(table).set(values).where(condition).returning(fields);
              },
            }),
          }),
        });
      },
    }) as typeof db;
    await secretOAuthService(racingDb, runtime).ensureFresh(secret.id);
    expect(armed).toBe(false);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant).toMatchObject({ status: "connected", lastErrorCode: null });
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(`access-${providerState.issued}`);
  });

  it("refuses a tool connection that pins a version of an OAuth secret", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const connection = (versionSelector: number | "latest") => request(app)
      .post(`/api/companies/${companyId}/tools/connections`).send({
        name: `OAuth credential ${randomUUID().slice(0, 8)}`,
        transport: "rest_api",
        authKind: "api_key",
        enabled: false,
        credentialSecretRefs: [{ secretId: secret.id, versionSelector, configPath: "credentials.apiKey" }],
      });
    const refused = await connection(1);
    expect(refused.status).toBe(422);
    expect(refused.body.details).toMatchObject({ code: "oauth_secret_version_pinned" });
    const saved = await connection("latest");
    expect(saved.status).toBe(201);
    const installation = await request(app).post(`/api/tool-connections/${saved.body.id}/grants/installations`).send({
      credentialSecretRefs: [{ secretId: secret.id, configPath: "credentials.apiKey", version: "latest", versionSelector: 1 }],
    });
    expect(installation.status).toBe(422);
    expect(installation.body.details).toMatchObject({ code: "oauth_secret_version_pinned" });
  });

  it("keeps a new sign-in's refresh token away from a refresh that started before it", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const grantRow = async () => (await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id)))[0]!;
    const earlier = (await grantRow()).refreshTokenSecretId!;
    let armed = true;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "update" || !armed) return Reflect.get(target, prop, receiver);
        return (table: unknown) => ({
          set: (values: unknown) => ({
            where: (condition: unknown) => ({
              returning: async () => {
                armed = false;
                const claimed = await (target.update as (...args: unknown[]) => any)(table).set(values).where(condition).returning();
                await signIn(app, secret.id);
                return claimed;
              },
            }),
          }),
        });
      },
    }) as typeof db;
    await expect(secretOAuthService(racingDb, runtime).refresh(secret.id, { force: true })).rejects.toBeInstanceOf(HttpError);
    expect(armed).toBe(false);
    const current = (await grantRow()).refreshTokenSecretId!;
    expect(current).not.toBe(earlier);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, earlier))).toHaveLength(0);
    expect(await companionValue(current)).toBe(providerState.refreshToken);
    await expect(secretOAuthService(db, runtime).refresh(secret.id, { force: true })).resolves.toMatchObject({ status: "connected" });
  });

  it("drops a sign-in that was started with settings a save replaced", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    let armed = true;
    let patched!: Promise<{ status: number }>;
    const racing = <T extends object>(client: T): T => new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (run: (tx: object) => unknown, ...rest: unknown[]) =>
            (target as any).transaction((tx: object) => run(racing(tx)), ...rest);
        }
        if (prop !== "insert" || !armed) return Reflect.get(target, prop, receiver);
        return (table: unknown) => {
          if (table !== secretOauthStates) return (target as any).insert(table);
          return {
            values: async (values: unknown) => {
              armed = false;
              patched = request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientId: "replacement-client" }).then((res) => res);
              await delay(300);
              return (target as any).insert(table).values(values);
            },
          };
        };
      },
    });
    const started = await secretOAuthService(racing(db), runtime).startAuthorization(secret.id, {
      redirectUri: "http://127.0.0.1:3100/api/tools/oauth/callback", userId,
    });
    expect(armed).toBe(false);
    expect((await patched).status).toBe(200);
    expect(new URL(started.authorizationUrl).searchParams.get("client_id")).toBe("client-123");
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    calls.length = 0;
    const callback = await request(app).get("/api/tools/oauth/callback").query({ state, code: "auth-code-1" }).set("accept", "application/json");
    expect(callback.status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(await db.select().from(secretOauthStates).where(eq(secretOauthStates.state, state))).toHaveLength(0);
  });

  it("asks for a new sign-in when the client changes while a sign-in is being saved", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    let lockHeld!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { lockHeld = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const signInWrite = withAccountHomeSecretMutationLock(undefined, companyId, async () => {
      lockHeld();
      await released;
      await db.update(secretOauthGrants).set({ status: "connected" }).where(eq(secretOauthGrants.id, grant!.id));
    });
    await held;
    const patched = request(app).patch(`/api/secrets/${secret.id}/oauth`).send({ clientId: "replacement-client" }).then((res) => res);
    await delay(300);
    release();
    await signInWrite;
    expect((await patched).body).toMatchObject({ clientId: "replacement-client", status: "needs_reauthorization" });
  });

  it("keeps serving a token that has no refresh token until it expires", async () => {
    const app = appFor();
    providerState.omitRefreshToken = true;
    const { secret } = await createOAuthSecret(app);
    await signIn(app, secret.id);
    const stored = await secretService(db).resolveSecretValue(companyId, secret.id, "latest");
    const grantRow = async () => (await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id)))[0]!;
    expect(await grantRow()).toMatchObject({ status: "connected", refreshTokenSecretId: null });
    const expiresIn = (ms: number) => db.update(secretOauthGrants)
      .set({ accessTokenExpiresAt: new Date(Date.now() + ms), lastRefreshedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(secretOauthGrants.secretId, secret.id));
    calls.length = 0;

    await expiresIn(180_000);
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(stored);
    const refused = await request(app).post(`/api/secrets/${secret.id}/oauth/refresh`);
    expect(refused.status).toBe(422);
    expect(refused.body.details).toMatchObject({ code: "oauth_refresh_token_missing" });
    expect(await grantRow()).toMatchObject({ status: "connected", lastErrorCode: null, refreshLeaseId: null });
    expect(await secretService(db).resolveSecretValue(companyId, secret.id, "latest")).toBe(stored);

    await expiresIn(-1000);
    await expect(secretService(db).resolveSecretValue(companyId, secret.id, "latest"))
      .rejects.toMatchObject({ details: { code: "oauth_reauthorization_required" } });
    expect(await grantRow()).toMatchObject({ status: "needs_reauthorization" });
    expect(calls).toHaveLength(0);
  });

  it("removes a refresh token that a sign-in stored just before the secret was deleted", async () => {
    const app = appFor();
    const { secret } = await createOAuthSecret(app);
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    expect(grant!.refreshTokenSecretId).toBeNull();
    let lockHeld!: () => void;
    let writeNow!: () => void;
    const held = new Promise<void>((resolve) => { lockHeld = resolve; });
    const write = new Promise<void>((resolve) => { writeNow = resolve; });
    let companionId = "";
    const signInWrite = withAccountHomeSecretMutationLock(undefined, companyId, async () => {
      lockHeld();
      await write;
      const companion = await secretService(db).create(companyId, {
        name: `Late OAuth refresh token ${randomUUID().slice(0, 8)}`,
        key: `oauth_secret.${randomUUID()}.refresh_token`,
        provider: "local_encrypted",
        value: "late-refresh-token",
      });
      companionId = companion.id;
      await db.update(secretOauthGrants).set({ refreshTokenSecretId: companion.id }).where(eq(secretOauthGrants.id, grant!.id));
    });
    await held;
    const deleted = request(app).delete(`/api/secrets/${secret.id}`).then((res) => res);
    await delay(300);
    writeNow();
    await signInWrite;
    expect((await deleted).status).toBeLessThan(300);
    expect(await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id))).toHaveLength(0);
    expect(await db.select().from(companySecrets).where(eq(companySecrets.id, companionId))).toHaveLength(0);
  });

  it("refuses reserved authorize parameters and removes companion secrets with the secret", async () => {
    const app = appFor();
    await request(app).post(`/api/companies/${companyId}/secrets/oauth`).send({
      name: "Bad params", authorizationUrl: `${origin}/authorize`, tokenUrl: `${origin}/token`, clientId: "c",
      authorizationParams: { redirect_uri: "https://evil.example/cb" },
    }).expect(422);

    const { secret } = await createOAuthSecret(app, { authorizationParams: { prompt: "consent" } });
    const { authorization } = await signIn(app, secret.id);
    expect(authorization.searchParams.get("prompt")).toBe("consent");
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id));
    const [refreshCompanion] = await db.select().from(companySecrets).where(eq(companySecrets.id, grant!.refreshTokenSecretId!));
    expect(refreshCompanion!.key).toMatch(/^oauth_secret\..+\.refresh_token$/);
    expect(refreshCompanion!.systemPurpose).toBe("oauth_secret");
    await expect(secretService(db).resolveSecretValue(companyId, refreshCompanion!.id, "latest"))
      .rejects.toMatchObject({ status: 403 });
    await expect(secretService(db).createBinding({
      companyId, secretId: refreshCompanion!.id, targetType: "agent", targetId: randomUUID(), configPath: "env.REFRESH_TOKEN",
    })).rejects.toMatchObject({ status: 403 });

    const refused = await request(app).delete(`/api/secrets/${grant!.refreshTokenSecretId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ code: "secret_used_by_oauth_secret" });
    expect(refused.body.error).toContain(secret.name);
    const disabled = await request(app).patch(`/api/secrets/${grant!.refreshTokenSecretId}`).send({ status: "disabled" });
    expect(disabled.status).toBe(409);
    expect(disabled.body.details).toMatchObject({ code: "secret_used_by_oauth_secret" });

    await request(app).delete(`/api/secrets/${secret.id}`).expect((res) => expect(res.status).toBeLessThan(300));
    expect(await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secret.id))).toHaveLength(0);
    const companionIds = [grant!.refreshTokenSecretId, grant!.clientSecretSecretId].filter((id): id is string => Boolean(id));
    expect(companionIds.length).toBeGreaterThan(0);
    expect(await db.select().from(companySecrets).where(inArray(companySecrets.id, companionIds))).toHaveLength(0);
  });
});
