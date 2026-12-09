import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import type { Db } from "@paperclipai/db";
import { companyMemberships, companySecrets, companySecretVersions, secretOauthGrants, secretOauthStates } from "@paperclipai/db";
import type { DeploymentExposure, DeploymentMode, OAuthSecretGrant, OAuthSecretStatus } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { secretService } from "./secrets.js";
import { registerOAuthSecretFreshener } from "./secret-oauth-hook.js";
import { createToolRemoteHttp } from "./tool-access/remote-http.js";
import { createOAuthEndpointPolicy } from "./tool-access/oauth/endpoint-policy.js";
import { createOAuthClientProtocol } from "./tool-access/oauth/client.js";
import { base64UrlSha256, randomOauthToken } from "./tool-access/oauth/authorization-constraints.js";
import { singleFlight } from "./tool-access/single-flight.js";
import { originOf } from "./tool-access/oauth/metadata.js";
import { normalizeOAuthProviderError, oauthProviderErrorMessage } from "./tool-access/oauth/provider-errors.js";
import type { OAuthTokenEndpointAuthMethod } from "./tool-access/oauth/types.js";
import type { RemoteHttpEndpointLookup } from "./remote-http-endpoint-guard.js";

type GrantRow = typeof secretOauthGrants.$inferSelect;
type TokenEndpointAuthMethod = Extract<OAuthTokenEndpointAuthMethod, "none" | "client_secret_basic" | "client_secret_post">;

const OAUTH_SECRET_COMPANION_KEY_PREFIX = "oauth_secret.";

const REFRESH_SKEW_MS = 5 * 60_000;
const STATE_TTL_MS = 10 * 60_000;
const LEASE_MS = 120_000;
const LEASE_WAIT_MS = 30_000;
const STORED_TOKEN_MIN_VALIDITY_MS = 60_000;
const LEASE_POLL_MS = 50;
const PENDING_VALUE = "oauth-secret-pending-sign-in";
const RESERVED_AUTHORIZATION_PARAMS = new Set([
  "response_type", "client_id", "redirect_uri", "state", "scope", "code_challenge", "code_challenge_method",
]);

export type SecretOAuthRuntimeOptions = {
  deploymentMode?: DeploymentMode;
  deploymentExposure?: DeploymentExposure;
  remoteHttpEndpointLookup?: RemoteHttpEndpointLookup;
  remoteHttpRequest?: (url: string, init: RequestInit) => Promise<Response>;
};

const PUBLIC_DEPLOYMENT: SecretOAuthRuntimeOptions = { deploymentMode: "authenticated", deploymentExposure: "public" };

const refreshFlights = new Map<string, Promise<unknown>>();

type SecretOAuthConfigInput = {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod | null;
  usePkce?: boolean;
  scopes?: string[];
  authorizationParams?: Record<string, string> | null;
};

type SecretActor = { userId?: string | null; agentId?: string | null };

function normalizeScopes(scopes: string[] | undefined | null): string[] {
  return [...new Set((scopes ?? []).flatMap((scope) => scope.split(/\s+/)).map((scope) => scope.trim()).filter(Boolean))];
}

function normalizeAuthorizationParams(params: Record<string, string> | null | undefined) {
  if (!params) return null;
  const entries = Object.entries(params)
    .map(([key, value]) => [key.trim(), String(value).trim()] as const)
    .filter(([key, value]) => key && value);
  for (const [key] of entries) {
    if (RESERVED_AUTHORIZATION_PARAMS.has(key.toLowerCase())) {
      throw unprocessable(`Authorization parameter "${key}" is set by Paperclip and cannot be overridden`, {
        code: "oauth_secret_reserved_parameter",
      });
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function errorCode(error: unknown): string | null {
  if (!(error instanceof HttpError)) return null;
  const details = error.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const code = (details as Record<string, unknown>).code;
  return typeof code === "string" ? code : null;
}

function toView(grant: GrantRow): OAuthSecretGrant {
  return {
    id: grant.id,
    secretId: grant.secretId,
    authorizationUrl: grant.authorizationUrl,
    tokenUrl: grant.tokenUrl,
    clientId: grant.clientId,
    hasClientSecret: Boolean(grant.clientSecretSecretId),
    hasRefreshToken: Boolean(grant.refreshTokenSecretId),
    tokenEndpointAuthMethod: (grant.tokenEndpointAuthMethod as TokenEndpointAuthMethod | null) ?? null,
    usePkce: grant.usePkce,
    scopes: grant.scopes ?? [],
    grantedScopes: grant.grantedScopes ?? null,
    authorizationParams: grant.authorizationParams ?? null,
    status: grant.status as OAuthSecretStatus,
    accessTokenExpiresAt: grant.accessTokenExpiresAt?.toISOString() ?? null,
    lastRefreshedAt: grant.lastRefreshedAt?.toISOString() ?? null,
    lastErrorCode: grant.lastErrorCode ?? null,
  };
}

export function secretOAuthService(db: Db, runtimeOptions: SecretOAuthRuntimeOptions = PUBLIC_DEPLOYMENT) {
  const secrets = secretService(db);
  const remoteHttp = createToolRemoteHttp(runtimeOptions);
  const { assertOAuthEndpointUrl } = createOAuthEndpointPolicy(remoteHttp.allowPrivateRemoteEndpoints);
  const { exchangeOAuthToken } = createOAuthClientProtocol({
    fetchRemoteHttpUrl: remoteHttp.fetchRemoteHttpUrl,
    assertOAuthEndpointUrl,
  });

  async function grantBySecretId(secretId: string): Promise<GrantRow | null> {
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secretId)).limit(1);
    return grant ?? null;
  }

  async function grantById(grantId: string): Promise<GrantRow | null> {
    const [grant] = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.id, grantId)).limit(1);
    return grant ?? null;
  }

  async function requireGrant(secretId: string): Promise<GrantRow> {
    const grant = await grantBySecretId(secretId);
    if (!grant) throw notFound("OAuth secret not found");
    return grant;
  }

  async function assertSecretActive(grant: GrantRow) {
    const [secret] = await db.select({ status: companySecrets.status }).from(companySecrets)
      .where(eq(companySecrets.id, grant.secretId)).limit(1);
    if (secret?.status !== "active") {
      throw unprocessable("Enable this secret before signing in or refreshing it", { code: "oauth_secret_inactive" });
    }
  }

  async function assertUserCanChangeSecrets(client: Pick<Db, "select">, companyId: string, userId: string, lock = false) {
    const query = client.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
      eq(companyMemberships.status, "active"),
      ne(companyMemberships.membershipRole, "viewer"),
    )).limit(1);
    const [membership] = lock ? await query.for("update") : await query;
    if (!membership) {
      throw forbidden("Your company membership no longer permits secret changes.", { code: "oauth_sign_in_forbidden" });
    }
  }

  function validatedEndpoints(input: Pick<SecretOAuthConfigInput, "authorizationUrl" | "tokenUrl">, redirectUri?: string) {
    const firstPartyOrigin = redirectUri ? originOf(redirectUri) : null;
    return {
      authorizationUrl: assertOAuthEndpointUrl("authorization", input.authorizationUrl, { firstPartyOrigin }),
      tokenUrl: assertOAuthEndpointUrl("token", input.tokenUrl, { firstPartyOrigin }),
    };
  }

  async function companionSecretValue(store: typeof secrets, companyId: string, secretId: string | null) {
    if (!secretId) return null;
    try {
      return await store.resolveSystemSecretValue(companyId, secretId, "latest", "oauth_secret", "oauth-secret");
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || errorCode(error) === "secret_inactive")) return null;
      throw error;
    }
  }

  async function writeCompanionSecret(input: {
    store: typeof secrets;
    grant: GrantRow;
    kind: "client_secret" | "refresh_token";
    existingSecretId: string | null;
    value: string;
    actor?: SecretActor;
  }): Promise<string> {
    const existing = input.existingSecretId ? await input.store.getById(input.existingSecretId) : null;
    if (existing?.status === "active") {
      await input.store.rotate(existing.id, { value: input.value, preserveAiSessionEpoch: true }, input.actor);
      return existing.id;
    }
    const owner = await input.store.getById(input.grant.secretId);
    const service = (owner?.name ?? "").replace(/\s+OAuth access token$/i, "").trim() || "OAuth sign-in";
    const label = input.kind === "refresh_token" ? "OAuth refresh token" : "OAuth client secret";
    const created = await input.store.createSystemSecret(
      input.grant.companyId,
      {
        name: `${service} ${label} ${randomUUID().slice(0, 8)}`,
        key: `${OAUTH_SECRET_COMPANION_KEY_PREFIX}${randomUUID()}.${input.kind}`,
        provider: "local_encrypted",
        value: input.value,
        description: `Credential for the ${service} OAuth sign-in.`,
      },
      "oauth_secret",
      input.actor,
    );
    return created.id;
  }

  async function create(
    companyId: string,
    input: SecretOAuthConfigInput & { name: string; key?: string; description?: string | null },
    actor?: SecretActor,
  ) {
    const endpoints = validatedEndpoints(input);
    const clientId = input.clientId.trim();
    if (!clientId) throw unprocessable("Client ID is required");
    const authorizationParams = normalizeAuthorizationParams(input.authorizationParams);
    const secret = await secrets.create(
      companyId,
      {
        name: input.name,
        key: input.key,
        provider: "local_encrypted",
        value: PENDING_VALUE,
        description: input.description ?? null,
        providerMetadata: { oauthSecret: true },
      },
      actor,
    );
    let clientSecretSecretId: string | null = null;
    try {
      let [grant] = await db.insert(secretOauthGrants).values({
        companyId,
        secretId: secret.id,
        authorizationUrl: endpoints.authorizationUrl,
        tokenUrl: endpoints.tokenUrl,
        clientId,
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? null,
        usePkce: input.usePkce ?? true,
        scopes: normalizeScopes(input.scopes),
        authorizationParams,
        status: "pending",
      }).returning() as [GrantRow];
      const clientSecret = input.clientSecret?.trim();
      if (clientSecret) {
        clientSecretSecretId = await writeCompanionSecret({
          store: secrets, grant, kind: "client_secret", existingSecretId: null, value: clientSecret, actor,
        });
        [grant] = await db.update(secretOauthGrants)
          .set({ clientSecretSecretId, updatedAt: new Date() })
          .where(eq(secretOauthGrants.id, grant.id))
          .returning() as [GrantRow];
      }
      return { secret, grant: toView(grant) };
    } catch (error) {
      await secrets.remove(secret.id).catch(() => undefined);
      if (clientSecretSecretId) await secrets.remove(clientSecretSecretId).catch(() => undefined);
      throw error;
    }
  }

  async function update(secretId: string, patch: Partial<SecretOAuthConfigInput>, actor?: SecretActor) {
    const { id: grantId, companyId } = await requireGrant(secretId);
    const { updated, replacedSecretIds } = await withAccountHomeSecretMutationLock(undefined, companyId, () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '10s'`);
        const [grant] = await tx.select().from(secretOauthGrants).where(eq(secretOauthGrants.id, grantId)).for("update");
        if (!grant) throw notFound("OAuth secret not found");
        const next: Partial<typeof secretOauthGrants.$inferInsert> = { updatedAt: new Date() };
        let identityChanged = false;
        if (patch.authorizationUrl !== undefined || patch.tokenUrl !== undefined) {
          const endpoints = validatedEndpoints({
            authorizationUrl: patch.authorizationUrl ?? grant.authorizationUrl,
            tokenUrl: patch.tokenUrl ?? grant.tokenUrl,
          });
          if (endpoints.tokenUrl !== grant.tokenUrl) identityChanged = true;
          next.authorizationUrl = endpoints.authorizationUrl;
          next.tokenUrl = endpoints.tokenUrl;
        }
        if (patch.clientId !== undefined) {
          const clientId = patch.clientId.trim();
          if (!clientId) throw unprocessable("Client ID is required");
          if (clientId !== grant.clientId) identityChanged = true;
          next.clientId = clientId;
        }
        if (patch.tokenEndpointAuthMethod !== undefined) next.tokenEndpointAuthMethod = patch.tokenEndpointAuthMethod;
        if (patch.usePkce !== undefined) next.usePkce = patch.usePkce;
        if (patch.scopes !== undefined) next.scopes = normalizeScopes(patch.scopes);
        if (patch.authorizationParams !== undefined) {
          next.authorizationParams = normalizeAuthorizationParams(patch.authorizationParams);
        }
        const replacedSecretIds: string[] = [];
        const clientSecret = patch.clientSecret?.trim();
        if (clientSecret) {
          next.clientSecretSecretId = await writeCompanionSecret({
            store: secretService(tx),
            grant,
            kind: "client_secret",
            existingSecretId: null,
            value: clientSecret,
            actor,
          });
          if (grant.clientSecretSecretId && grant.clientSecretSecretId !== next.clientSecretSecretId) {
            replacedSecretIds.push(grant.clientSecretSecretId);
          }
        } else if (patch.clientSecret === null && grant.clientSecretSecretId) {
          next.clientSecretSecretId = null;
          replacedSecretIds.push(grant.clientSecretSecretId);
        }
        if (identityChanged) {
          next.refreshLeaseId = null;
          next.refreshLeaseExpiresAt = null;
          if (grant.status === "connected") next.status = "needs_reauthorization";
          next.refreshTokenSecretId = null;
          if (grant.refreshTokenSecretId) replacedSecretIds.push(grant.refreshTokenSecretId);
        }
        const [row] = await tx.update(secretOauthGrants).set(next).where(eq(secretOauthGrants.id, grant.id)).returning();
        if (identityChanged || row!.usePkce !== grant.usePkce) {
          await tx.delete(secretOauthStates).where(eq(secretOauthStates.grantId, grant.id));
        }
        return { updated: row!, replacedSecretIds };
      }));
    const removedSecrets = await removeCompanionSecrets(replacedSecretIds);
    return { grant: toView(updated), removedSecrets };
  }

  async function list(companyId: string): Promise<OAuthSecretGrant[]> {
    const rows = await db.select().from(secretOauthGrants).where(eq(secretOauthGrants.companyId, companyId));
    return rows.map(toView);
  }

  async function startAuthorization(secretId: string, input: {
    redirectUri: string;
    userId: string;
    sessionId?: string | null;
  }) {
    await assertSecretActive(await requireGrant(secretId));
    const now = Date.now();
    await db.delete(secretOauthStates).where(lt(secretOauthStates.expiresAt, new Date(now)));
    const state = randomOauthToken(32);
    const codeVerifier = randomOauthToken(48);
    const grant = await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '10s'`);
      const [locked] = await tx.select().from(secretOauthGrants).where(eq(secretOauthGrants.secretId, secretId)).for("update");
      if (!locked) throw notFound("OAuth secret not found");
      await tx.insert(secretOauthStates).values({
        state,
        companyId: locked.companyId,
        grantId: locked.id,
        codeVerifier,
        redirectUri: input.redirectUri,
        createdByUserId: input.userId,
        createdBySessionId: input.sessionId ?? null,
        expiresAt: new Date(now + STATE_TTL_MS),
      });
      return locked;
    });
    const endpoints = validatedEndpoints(grant, input.redirectUri);
    const url = new URL(endpoints.authorizationUrl);
    for (const [key, value] of Object.entries(grant.authorizationParams ?? {})) url.searchParams.set(key, value);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", grant.clientId);
    url.searchParams.set("redirect_uri", input.redirectUri);
    url.searchParams.set("state", state);
    if (grant.scopes.length > 0) url.searchParams.set("scope", grant.scopes.join(" "));
    if (grant.usePkce) {
      url.searchParams.set("code_challenge", base64UrlSha256(codeVerifier));
      url.searchParams.set("code_challenge_method", "S256");
    }
    return { authorizationUrl: url.toString(), redirectUri: input.redirectUri };
  }

  async function peekState(state: string) {
    if (!state) return null;
    const [row] = await db
      .select({ companyId: secretOauthStates.companyId, grantId: secretOauthStates.grantId, secretId: secretOauthGrants.secretId })
      .from(secretOauthStates)
      .innerJoin(secretOauthGrants, eq(secretOauthGrants.id, secretOauthStates.grantId))
      .where(eq(secretOauthStates.state, state))
      .limit(1);
    return row ?? null;
  }

  async function saveTokens(grantId: string, token: {
    accessToken: string;
    refreshToken: string | null;
    expiresIn: number | null;
    scope: string | null;
  }, options: {
    leaseId?: string | null;
    signIn?: { userId: string; tokenUrl: string; clientId: string };
    actor?: SecretActor;
  }) {
    const companyId = (await grantById(grantId))?.companyId;
    if (!companyId) throw notFound("OAuth secret not found");
    return withAccountHomeSecretMutationLock(undefined, companyId, () => db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '10s'`);
      const [grant] = await tx.select().from(secretOauthGrants).where(eq(secretOauthGrants.id, grantId)).for("update");
      if (!grant) throw notFound("OAuth secret not found");
      if (options.leaseId && (grant.refreshLeaseId !== options.leaseId || grant.status !== "connected")) {
        throw conflict("OAuth secret refresh was superseded", { code: "oauth_refresh_superseded" });
      }
      if (options.signIn) {
        await assertUserCanChangeSecrets(tx, grant.companyId, options.signIn.userId, true);
        if (grant.tokenUrl !== options.signIn.tokenUrl || grant.clientId !== options.signIn.clientId) {
          throw conflict("The sign-in settings changed during this sign-in. Sign in again.", {
            code: "oauth_sign_in_superseded",
          });
        }
      }
      const store = secretService(tx);
      let refreshTokenSecretId = options.signIn && !token.refreshToken ? null : grant.refreshTokenSecretId;
      if (token.refreshToken) {
        const existingSecretId = options.signIn ? null : grant.refreshTokenSecretId;
        const current = await companionSecretValue(store, grant.companyId, existingSecretId).catch(() => null);
        if (current !== token.refreshToken) {
          refreshTokenSecretId = await writeCompanionSecret({
            store, grant, kind: "refresh_token", existingSecretId, value: token.refreshToken,
            actor: options.actor,
          });
        }
      }
      await store.rotate(grant.secretId, { value: token.accessToken, preserveAiSessionEpoch: true }, options.actor);
      const now = new Date();
      const [updated] = await tx.update(secretOauthGrants).set({
        status: "connected",
        refreshTokenSecretId,
        grantedScopes: token.scope ? normalizeScopes([token.scope]) : grant.grantedScopes ?? grant.scopes,
        accessTokenExpiresAt: token.expiresIn ? new Date(now.getTime() + token.expiresIn * 1000) : null,
        lastRefreshedAt: now,
        lastErrorCode: null,
        refreshLeaseId: null,
        refreshLeaseExpiresAt: null,
        updatedAt: now,
      }).where(eq(secretOauthGrants.id, grant.id)).returning();
      const replacedRefreshTokenSecretId = grant.refreshTokenSecretId && grant.refreshTokenSecretId !== refreshTokenSecretId
        ? grant.refreshTokenSecretId : null;
      return { grant: updated!, replacedRefreshTokenSecretId };
    }));
  }

  async function completeAuthorization(input: {
    state: string;
    code: string | null;
    error: string | null;
    userId: string | null;
    sessionId?: string | null;
  }) {
    const [pending] = await db.select().from(secretOauthStates).where(eq(secretOauthStates.state, input.state)).limit(1);
    if (!pending) throw badRequest("OAuth state was not found or has already been used", { code: "oauth_state_missing" });
    if (pending.expiresAt.getTime() <= Date.now()) throw badRequest("OAuth state has expired", { code: "oauth_state_expired" });
    if (!input.userId || input.userId !== pending.createdByUserId) {
      throw forbidden("OAuth sign-in must be completed by the user who started it", { code: "oauth_session_mismatch" });
    }
    if (pending.createdBySessionId && pending.createdBySessionId !== (input.sessionId ?? null)) {
      throw forbidden("OAuth sign-in must be completed from the same authenticated session", { code: "oauth_session_mismatch" });
    }
    const grant = await grantById(pending.grantId);
    if (!grant) throw notFound("OAuth secret not found");
    await assertSecretActive(grant);
    await assertUserCanChangeSecrets(db, grant.companyId, input.userId);
    const [claimed] = await db.delete(secretOauthStates).where(eq(secretOauthStates.state, input.state))
      .returning({ state: secretOauthStates.state });
    if (!claimed) throw badRequest("OAuth state was not found or has already been used", { code: "oauth_state_missing" });
    const actor = { userId: input.userId, agentId: null };
    if (input.error || !input.code) {
      const code = input.error ? "oauth_authorization_denied" : "oauth_code_missing";
      await db.update(secretOauthGrants).set({ lastErrorCode: code, updatedAt: new Date() }).where(eq(secretOauthGrants.id, grant.id));
      const providerError = normalizeOAuthProviderError(input.error);
      throw badRequest(
        input.error
          ? oauthProviderErrorMessage(providerError, "The authorization server denied the request.")
          : "The provider returned no authorization code",
        { code, providerError },
      );
    }
    try {
      const clientSecret = await companionSecretValue(secrets, grant.companyId, grant.clientSecretSecretId);
      const token = await exchangeOAuthToken({
        tokenUrl: grant.tokenUrl,
        clientId: grant.clientId,
        clientSecret,
        tokenEndpointAuthMethod: (grant.tokenEndpointAuthMethod as TokenEndpointAuthMethod | null) ?? undefined,
        grantType: "authorization_code",
        code: input.code,
        redirectUri: pending.redirectUri,
        codeVerifier: grant.usePkce ? pending.codeVerifier : null,
      });
      const saved = await saveTokens(grant.id, token, {
        signIn: { userId: input.userId, tokenUrl: grant.tokenUrl, clientId: grant.clientId },
        actor,
      });
      const removedSecrets = saved.replacedRefreshTokenSecretId
        ? await removeCompanionSecrets([saved.replacedRefreshTokenSecretId]) : [];
      return { companyId: grant.companyId, secretId: grant.secretId, grant: toView(saved.grant), removedSecrets };
    } catch (error) {
      await db.update(secretOauthGrants)
        .set({ lastErrorCode: errorCode(error) ?? "oauth_token_exchange_failed", updatedAt: new Date() })
        .where(eq(secretOauthGrants.id, grant.id));
      throw error;
    }
  }

  async function acquireLease(grantId: string, force: boolean): Promise<{ grant: GrantRow; leaseId: string } | null> {
    const deadline = Date.now() + LEASE_WAIT_MS;
    const startedAt = new Date();
    for (;;) {
      const grant = await grantById(grantId);
      if (!grant) throw notFound("OAuth secret not found");
      if (grant.status !== "connected") {
        throw unprocessable("OAuth secret needs a new sign-in", { code: "oauth_reauthorization_required" });
      }
      const refreshedMeanwhile = grant.lastRefreshedAt && grant.lastRefreshedAt.getTime() > startedAt.getTime();
      if (refreshedMeanwhile || (!force && !needsRefresh(grant))) return null;
      if (!grant.refreshLeaseId) {
        const leaseId = randomUUID();
        const [claimed] = await db.update(secretOauthGrants)
          .set({ refreshLeaseId: leaseId, refreshLeaseExpiresAt: new Date(Date.now() + LEASE_MS) })
          .where(and(eq(secretOauthGrants.id, grantId), isNull(secretOauthGrants.refreshLeaseId)))
          .returning();
        if (claimed) return { grant: claimed, leaseId };
        continue;
      }
      if (grant.refreshLeaseExpiresAt && grant.refreshLeaseExpiresAt.getTime() <= Date.now()) {
        await db.update(secretOauthGrants).set({
          status: "needs_reauthorization",
          lastErrorCode: "oauth_refresh_outcome_unknown",
          refreshLeaseId: null,
          refreshLeaseExpiresAt: null,
          updatedAt: new Date(),
        }).where(and(eq(secretOauthGrants.id, grantId), eq(secretOauthGrants.refreshLeaseId, grant.refreshLeaseId)));
        throw unprocessable("An earlier token refresh did not finish. Sign in again.", {
          code: "oauth_refresh_outcome_unknown",
        });
      }
      if (Date.now() >= deadline) throw conflict("OAuth secret refresh is in progress", { code: "oauth_refresh_in_progress" });
      await delay(LEASE_POLL_MS);
    }
  }

  function needsRefresh(grant: GrantRow) {
    if (!grant.accessTokenExpiresAt) return false;
    const expiresAt = grant.accessTokenExpiresAt.getTime();
    const lifetime = grant.lastRefreshedAt ? expiresAt - grant.lastRefreshedAt.getTime() : Number.POSITIVE_INFINITY;
    return expiresAt <= Date.now() + Math.min(REFRESH_SKEW_MS, Math.max(0, lifetime / 4));
  }

  async function refresh(secretId: string, options: { force?: boolean; actor?: SecretActor } = {}) {
    const grant = await requireGrant(secretId);
    await assertSecretActive(grant);
    return refreshGrant(grant.id, options);
  }

  async function refreshGrant(grantId: string, options: { force?: boolean; actor?: SecretActor } = {}) {
    return singleFlight(refreshFlights, grantId, async () => {
      const lease = await acquireLease(grantId, options.force === true);
      if (!lease) return toView((await grantById(grantId))!);
      const { grant, leaseId } = lease;
      const releaseLease = (patch: Partial<typeof secretOauthGrants.$inferInsert> = {}) =>
        db.update(secretOauthGrants)
          .set({ ...patch, refreshLeaseId: null, refreshLeaseExpiresAt: null, updatedAt: new Date() })
          .where(and(eq(secretOauthGrants.id, grant.id), eq(secretOauthGrants.refreshLeaseId, leaseId)));
      let token: Awaited<ReturnType<typeof exchangeOAuthToken>>;
      try {
        const refreshToken = await companionSecretValue(secrets, grant.companyId, grant.refreshTokenSecretId);
        if (!refreshToken) {
          throw unprocessable("The provider issued no refresh token, so this sign-in cannot be refreshed.", {
            code: "oauth_refresh_token_missing",
          });
        }
        const clientSecret = await companionSecretValue(secrets, grant.companyId, grant.clientSecretSecretId);
        token = await exchangeOAuthToken({
          tokenUrl: grant.tokenUrl,
          clientId: grant.clientId,
          clientSecret,
          tokenEndpointAuthMethod: (grant.tokenEndpointAuthMethod as TokenEndpointAuthMethod | null) ?? undefined,
          grantType: "refresh_token",
          refreshToken,
        });
      } catch (error) {
        const code = errorCode(error) ?? "oauth_refresh_failed";
        await releaseLease(code === "oauth_refresh_token_missing" ? {} : {
          lastErrorCode: code,
          ...(code === "oauth_reauthorization_required" ? { status: "needs_reauthorization" } : {}),
        });
        throw error;
      }
      try {
        return toView((await saveTokens(grant.id, token, { leaseId, actor: options.actor })).grant);
      } catch (error) {
        if (errorCode(error) === "oauth_refresh_superseded") throw error;
        logger.warn({ err: error, grantId }, "OAuth secret tokens could not be saved after a refresh");
        await releaseLease({ status: "needs_reauthorization", lastErrorCode: "oauth_refresh_outcome_unknown" });
        throw unprocessable("The refreshed tokens could not be saved. Sign in again.", {
          code: "oauth_refresh_outcome_unknown",
        });
      }
    });
  }

  async function ensureFresh(secretId: string, options: { refresh: boolean } = { refresh: true }): Promise<void> {
    const grant = await grantBySecretId(secretId);
    if (!grant || grant.status === "pending") {
      throw unprocessable(
        "This OAuth secret has not been signed in yet. A board user must sign in from Settings → Secrets.",
        { code: "oauth_secret_not_connected" },
      );
    }
    if (grant.status !== "connected") {
      throw unprocessable(
        "This OAuth secret needs a new sign-in. A board user must sign in again from Settings → Secrets.",
        { code: "oauth_reauthorization_required" },
      );
    }
    if (!needsRefresh(grant)) return;
    const expired = grant.accessTokenExpiresAt!.getTime() <= Date.now();
    if (!grant.refreshTokenSecretId && !expired) return;
    if (options.refresh && !grant.refreshTokenSecretId) {
      const [marked] = await db.update(secretOauthGrants)
        .set({ status: "needs_reauthorization", lastErrorCode: "oauth_reauthorization_required", updatedAt: new Date() })
        .where(and(
          eq(secretOauthGrants.id, grant.id),
          eq(secretOauthGrants.status, "connected"),
          isNull(secretOauthGrants.refreshTokenSecretId),
          lte(secretOauthGrants.accessTokenExpiresAt, new Date()),
        ))
        .returning({ id: secretOauthGrants.id });
      if (!marked) return ensureFresh(secretId, options);
      throw unprocessable(
        "The access token has expired and the provider issued no refresh token. A board user must sign in again from Settings → Secrets.",
        { code: "oauth_reauthorization_required" },
      );
    }
    if (options.refresh) {
      try {
        await refreshGrant(grant.id);
      } catch (error) {
        const current = await grantById(grant.id);
        const expiresAt = current?.accessTokenExpiresAt?.getTime() ?? 0;
        if (current?.status !== "connected" || expiresAt <= Date.now() + STORED_TOKEN_MIN_VALIDITY_MS) throw error;
      }
    } else if (expired) {
      throw unprocessable("The access token has expired and cannot be refreshed here.", {
        code: "oauth_refresh_unavailable",
      });
    }
  }

  async function removeCompanionSecrets(ids: string[]) {
    const removed = [];
    for (const id of ids) {
      const secret = await secrets.remove(id);
      if (secret) removed.push(secret);
    }
    return removed;
  }

  return {
    create, update, list, startAuthorization, peekState, completeAuthorization, refresh, ensureFresh,
    removeCompanionSecrets,
  };
}

export function registerSecretOAuthRefresher(db: Db, runtimeOptions?: SecretOAuthRuntimeOptions) {
  registerOAuthSecretFreshener(async (stale, options) => {
    await secretOAuthService(db, runtimeOptions).ensureFresh(stale.id, options);
    const [secret] = await db.select().from(companySecrets).where(eq(companySecrets.id, stale.id)).limit(1);
    if (!secret) throw notFound("Secret not found");
    const [version] = await db.select().from(companySecretVersions).where(and(
      eq(companySecretVersions.secretId, secret.id), eq(companySecretVersions.version, secret.latestVersion),
    )).limit(1);
    return { secret, version: version ?? null };
  });
}
