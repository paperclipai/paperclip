import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const resolveConnectionGrantSecret = vi.hoisted(() => vi.fn());
const guardedRemoteHttpFetch = vi.hoisted(() => vi.fn());
vi.mock("../../connection-credentials.js", () => ({ resolveConnectionGrantSecret, connectionSecretsUsedByOtherConsumers: async () => new Set<string>() }));
vi.mock("../../remote-http-fetch.js", () => ({ guardedRemoteHttpFetch }));

import { createManagedGoogleAccessRemoval, summarizeManagedGoogleAccess } from "./google-access-removal.js";
import { decodeCloudConnectorBrokerId } from "../oauth/relay-state.js";
import { PaperclipCloudConnectorError, type PaperclipCloudConnector } from "../../paperclip-cloud-connector.js";
import { LEGACY_OAUTH_BROKER_ID, pluginOAuthBrokerId } from "../../oauth-broker-plugin.js";
import { logger } from "../../../middleware/logger.js";

const companyId = "company-1";

let createdGrants: Array<{ providerTenant: unknown; credentialSecretRefs: unknown }> = [];

function fakeDb(rows: {
  grants?: unknown[];
  connections?: unknown[];
  lockedGrants?: Array<{ providerTenant: unknown; credentialSecretRefs: unknown }>;
} = {}) {
  const lockedQueue = rows.lockedGrants ? [...rows.lockedGrants] : null;
  let createdCursor = 0;
  const answer = (columns: Record<string, unknown>) => ("providerTenant" in columns
    ? (() => {
        const next = lockedQueue ? lockedQueue.shift() : createdGrants[createdCursor++];
        return next ? [next] : [];
      })()
    : "secretRefs" in columns ? rows.connections ?? []
      : "refs" in columns ? rows.grants ?? []
        : "latestVersion" in columns ? [{ latestVersion: 1 }]
          : "status" in columns ? [{ status: "revoked" }] : []);
  const db: Record<string, unknown> = {
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
    update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
    select: vi.fn((columns: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          const result = Promise.resolve(answer(columns));
          return Object.assign(result, { for: () => result });
        },
      }),
    })),
  };
  db.transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(db));
  return db as unknown as Db;
}

const scope = () => ({ removingConnection: true, removeSecret: vi.fn(async () => true) });

function connection(oauth: Record<string, unknown>, authKind = "oauth") {
  return { id: "connection-1", companyId, authKind, config: { oauth } } as never;
}

const managedGoogle = { strategy: "paperclip_cloud_connector", connectorProfile: "workspace.all", connectorSubjectUserId: "org-owner" };

function grant(
  id: string,
  kind: string,
  subject: { subjectUserId?: string; subjectAgentId?: string; consentSubject?: string },
  refreshSecretId = `${id}-refresh`,
) {
  const row = {
    id, companyId, connectionId: "connection-1", kind,
    subjectUserId: subject.subjectUserId ?? null,
    subjectAgentId: subject.subjectAgentId ?? null,
    providerTenant: subject.consentSubject ? { externalId: subject.consentSubject } : null,
    credentialSecretRefs: [
      { configPath: "oauth.access_token", secretId: `${id}-access` },
      { configPath: "oauth.refresh_token", secretId: refreshSecretId },
    ],
  };
  createdGrants.push({
    providerTenant: row.providerTenant,
    credentialSecretRefs: row.credentialSecretRefs,
  });
  return row as never;
}

type RevokeValues = Parameters<PaperclipCloudConnector["revoke"]>[0];

function connectorWith(revoke: (values: RevokeValues) => Promise<{ outcome?: string }>) {
  return { revoke: vi.fn(revoke) } as unknown as PaperclipCloudConnector & { revoke: ReturnType<typeof vi.fn> };
}

async function run(
  removal: ReturnType<typeof createManagedGoogleAccessRemoval>,
  oauth: Record<string, unknown>,
  grants: never[],
  authKind?: string,
) {
  const prepared = await removal.prepare(connection(oauth, authKind), grants, undefined, scope());
  return prepared ? prepared.send() : null;
}

describe("managed Google access removal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    createdGrants = [];
    resolveConnectionGrantSecret.mockReset();
    resolveConnectionGrantSecret.mockImplementation(async (_db, _connection, _grant, ref: { secretId: string }) => ({ value: `token-for-${ref.secretId}`, latestVersion: 1 }));
    guardedRemoteHttpFetch.mockReset();
    guardedRemoteHttpFetch.mockResolvedValue(new Response("", { status: 200 }));
  });

  it("revokes per-user, per-agent and organization grants each under the subject that consented", async () => {
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await expect(run(removal, managedGoogle, [
      grant("user-grant", "user", { subjectUserId: "user-1", consentSubject: "user-1" }),
      grant("agent-grant", "agent", { subjectAgentId: "agent-1", consentSubject: "agent:agent-1" }),
      grant("org-grant", "organization", { consentSubject: "first-consenter" }),
      grant("old-org-grant", "organization", {}),
    ])).resolves.toEqual({ provider: "google", result: "ended", outcomes: ["revoked", "revoked", "revoked", "revoked"] });
    expect(connector.revoke.mock.calls.map(([values]) => [values.subject, values.token, values.profile])).toEqual([
      ["user-1", "token-for-user-grant-refresh", "workspace.all"],
      ["agent:agent-1", "token-for-agent-grant-refresh", "workspace.all"],
      ["first-consenter", "token-for-org-grant-refresh", "workspace.all"],
      ["org-owner", "token-for-old-org-grant-refresh", "workspace.all"],
    ]);
  });

  it("sends a refresh token shared by two grants once", async () => {
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await run(removal, managedGoogle, [
      grant("org-grant", "organization", {}, "shared-refresh"),
      grant("user-grant", "user", { subjectUserId: "org-owner" }, "shared-refresh"),
    ]);
    expect(connector.revoke).toHaveBeenCalledTimes(1);
  });

  it("sends two grants of one user one after the other and reports access ended but unconfirmed", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const outcomes = ["other_connections_remain", "revoked"];
    const connector = connectorWith(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { outcome: outcomes.shift() };
    });
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await expect(run(removal, managedGoogle, [
      grant("org-grant", "organization", { consentSubject: "user-1" }),
      grant("user-grant", "user", { subjectUserId: "user-1", consentSubject: "user-1" }),
    ])).resolves.toEqual({ provider: "google", result: "ended_unconfirmed", outcomes: ["other_connections_remain", "revoked"] });
    expect(maxInFlight).toBe(1);
    expect(connector.revoke.mock.calls.map(([values]) => values.token)).toEqual([
      "token-for-org-grant-refresh", "token-for-user-grant-refresh",
    ]);
  });

  it.each([
    "binding_not_known", "provider_revocation_failed", "revocation_in_progress",
  ])("reports access not ended when one token was revoked and another reports %s", async (later) => {
    const outcomes = ["revoked", later];
    const connector = connectorWith(async () => ({ outcome: outcomes.shift() }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await expect(run(removal, managedGoogle, [
      grant("a", "user", { consentSubject: "user-1" }),
      grant("b", "organization", { consentSubject: "user-1" }),
    ])).resolves.toMatchObject({ result: "not_ended" });
  });

  it.each([
    ["a managed GitHub connection", { strategy: "paperclip_cloud_connector", connectorProfile: "github.code" }, "oauth"],
    ["a customer-owned non-Google connection", { strategy: "direct_oauth", provider: "github", tokenUrl: "https://github.com/login/oauth/access_token" }, "oauth"],
    ["a non-OAuth connection", managedGoogle, "api_key"],
  ])("makes no broker or Google revoke call for %s", async (_label, oauth, authKind) => {
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await expect(run(removal, oauth, [grant("user-grant", "user", { subjectUserId: "user-1" })], authKind)).resolves.toBeNull();
    expect(connector.revoke).not.toHaveBeenCalled();
    expect(guardedRemoteHttpFetch).not.toHaveBeenCalled();
    expect(resolveConnectionGrantSecret).not.toHaveBeenCalled();
  });

  it.each([
    ["provider=google", { strategy: "authorization_code", provider: "google" }, {}],
    ["Google tokenUrl", { strategy: "direct_oauth", tokenUrl: "https://oauth2.googleapis.com/token" }, {}],
    ["Google authorizationUrl", { strategy: "direct_oauth", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth" }, {}],
    ["Google sourceTemplateKey", { strategy: "direct_oauth" }, { sourceTemplateKey: "gmail" }],
  ])("revokes a customer-owned Google OAuth token directly at Google (%s) without calling the Cloud broker", async (_label, oauth, extraConfig) => {
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => null });
    const targetConnection = { id: "connection-1", companyId, authKind: "oauth", config: { ...extraConfig, oauth } } as never;
    const prepared = await removal.prepare(targetConnection, [grant("user-grant", "user", { subjectUserId: "user-1" })], undefined, scope());
    await expect(prepared?.send()).resolves.toEqual({ provider: "google", result: "ended", outcomes: ["revoked"] });
    expect(connector.revoke).not.toHaveBeenCalled();
    expect(guardedRemoteHttpFetch).toHaveBeenCalledTimes(1);
    const [url, init] = guardedRemoteHttpFetch.mock.calls[0]!;
    expect(String(url)).toBe("https://oauth2.googleapis.com/revoke");
    expect(init).toMatchObject({
      method: "POST",
      headers: expect.objectContaining({ "content-type": "application/x-www-form-urlencoded" }),
      body: "token=token-for-user-grant-refresh",
    });
  });

  it("treats HTTP 400 invalid_token from Google's revoke endpoint as terminal ended and retries 5xx failures", async () => {
    const directOauth = { strategy: "direct_oauth", tokenUrl: "https://oauth2.googleapis.com/token" };
    guardedRemoteHttpFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "invalid_token" }), { status: 400 }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => null });
    await expect(run(removal, directOauth, [grant("user-grant", "user", { subjectUserId: "user-1" })]))
      .resolves.toEqual({ provider: "google", result: "ended", outcomes: ["revoked"] });

    guardedRemoteHttpFetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await expect(run(removal, directOauth, [grant("user-grant", "user", { subjectUserId: "user-1" })]))
      .resolves.toEqual({ provider: "google", result: "not_ended", outcomes: ["provider_revocation_failed"] });
  });

  it("falls back to revoking the access token when a customer-owned Google OAuth grant has no refresh token", async () => {
    const directOauth = { strategy: "direct_oauth", tokenUrl: "https://oauth2.googleapis.com/token" };
    const accessOnlyGrant = {
      id: "access-only",
      companyId,
      connectionId: "connection-1",
      kind: "organization",
      subjectUserId: null,
      subjectAgentId: null,
      providerTenant: null,
      credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: "access-only-secret" }],
    };
    const removal = createManagedGoogleAccessRemoval(
      fakeDb({
        lockedGrants: [{
          providerTenant: accessOnlyGrant.providerTenant,
          credentialSecretRefs: accessOnlyGrant.credentialSecretRefs,
        }],
      }),
      { currentCloudConnector: () => null },
    );
    await expect(run(removal, directOauth, [accessOnlyGrant as never]))
      .resolves.toEqual({ provider: "google", result: "ended", outcomes: ["revoked"] });
    expect(guardedRemoteHttpFetch).toHaveBeenCalledWith(
      "https://oauth2.googleapis.com/revoke",
      expect.objectContaining({ body: "token=token-for-access-only-secret" }),
      expect.any(Object),
    );
  });

  it("reports access not ended when Paperclip Cloud is not configured or the token is unreadable", async () => {
    resolveConnectionGrantSecret.mockRejectedValueOnce(new Error("missing"));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => null });
    await expect(run(removal, managedGoogle, [
      grant("user-grant", "user", { subjectUserId: "user-1" }),
      grant("agent-grant", "agent", { subjectAgentId: "agent-1" }),
    ])).resolves.toEqual({ provider: "google", result: "not_ended", outcomes: ["credential_unavailable", "broker_unavailable"] });
  });

  it("reports access not ended when creating the Paperclip Cloud client throws", async () => {
    const removal = createManagedGoogleAccessRemoval(fakeDb(), {
      currentCloudConnector: () => { throw new Error("instance key is invalid"); },
    });
    await expect(run(removal, managedGoogle, [grant("user-grant", "user", { subjectUserId: "user-1" })]))
      .resolves.toEqual({ provider: "google", result: "not_ended", outcomes: ["broker_unavailable"] });
  });

  it("logs an unexpected failure without the token and reports access not ended", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    const broken = { ...(grant("user-grant", "user", { subjectUserId: "user-1" }) as object) };
    Object.defineProperty(broken, "credentialSecretRefs", { get() { throw new TypeError("token-for-user-grant-refresh"); } });
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await expect(run(removal, managedGoogle, [broken as never]))
      .resolves.toEqual({ provider: "google", result: "not_ended", outcomes: ["unexpected_error"] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("token-for-user-grant-refresh");
    expect(connector.revoke).not.toHaveBeenCalled();
  });

  it("bounds all broker calls of one removal by a single deadline", async () => {
    let clock = 0;
    const connector = connectorWith(async (values) => {
      clock += values.timeoutMs ?? 0;
      return { outcome: "other_connections_remain" };
    });
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector, timeoutMs: 5_000, now: () => clock });
    await expect(run(removal, managedGoogle, [
      grant("a", "user", { consentSubject: "user-1" }),
      grant("b", "user", { consentSubject: "user-2" }),
    ])).resolves.toEqual({ provider: "google", result: "not_ended", outcomes: ["other_connections_remain", "broker_unavailable"] });
    expect(connector.revoke).toHaveBeenCalledTimes(1);
    expect(connector.revoke).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 5_000 }));
  });

  it("reports a per-agent connection whose last agent grant was revoked as ended but unconfirmed", async () => {
    const outcomes = ["other_connections_remain", "revoked"];
    const connector = connectorWith(async () => ({ outcome: outcomes.shift() }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    await expect(run(removal, managedGoogle, [
      grant("agent-a", "agent", { subjectAgentId: "a", consentSubject: "agent:a" }),
      grant("agent-b", "agent", { subjectAgentId: "b", consentSubject: "agent:b" }),
    ])).resolves.toMatchObject({ result: "ended_unconfirmed" });
  });

  it.each([
    [["revoked", "revoked"], "ended"],
    [["broker_unavailable", "revoked"], "not_ended"],
    [["other_connections_remain", "binding_not_known"], "not_ended"],
    [["revoked", "unexpected_error"], "not_ended"],
    [["other_connections_remain", "other_connections_remain"], "other_connections_remain"],
    [["other_connections_remain", "revoked"], "ended_unconfirmed"],
    [["revoked", "other_connections_remain"], "ended_unconfirmed"],
  ] as const)("summarizes %j as %s", (outcomes, result) => {
    expect(summarizeManagedGoogleAccess([...outcomes]).result).toBe(result);
  });
  it("records each result, including ended_unconfirmed, as its own audit event", async () => {
    const values = vi.fn(async () => undefined);
    const db = { ...fakeDb(), insert: vi.fn(() => ({ values })) } as unknown as Db;
    const outcomes = ["other_connections_remain", "revoked"];
    const connector = connectorWith(async () => ({ outcome: outcomes.shift() }));
    const removal = createManagedGoogleAccessRemoval(db, { currentCloudConnector: () => connector });
    const prepared = await removal.prepare(connection(managedGoogle), [
      grant("agent-a", "agent", { subjectAgentId: "a", consentSubject: "agent:a" }),
      grant("agent-b", "agent", { subjectAgentId: "b", consentSubject: "agent:b" }),
    ], undefined, { ...scope(), grantId: "agent-a" });
    await prepared!.send();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      action: "connection.google_access_removal",
      reasonCode: "ended_unconfirmed",
      details: { grantId: "agent-a", providerAccess: { provider: "google", result: "ended_unconfirmed", outcomes: ["other_connections_remain", "revoked"] } },
    }));
    expect(JSON.stringify(values.mock.calls)).not.toContain("token-for");
  });
  it("deletes each sent refresh token only after the broker answered, whatever the outcome", async () => {
    const order: string[] = [];
    const connector = connectorWith(async (values) => { order.push(`revoke:${values.token}`); return { outcome: "provider_revocation_failed" }; });
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector: () => connector });
    const removeSecret = vi.fn(async (secretId: string) => { order.push(`delete:${secretId}`); });
    const prepared = await removal.prepare(connection(managedGoogle), [grant("user-grant", "user", { consentSubject: "user-1" })], undefined, { removingConnection: true, removeSecret });
    await prepared!.send();
    expect(order).toEqual(["revoke:token-for-user-grant-refresh", "delete:user-grant-refresh"]);
  });

  it("neither sends nor deletes a refresh token that a live connection or grant still uses", async () => {
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const db = fakeDb({ connections: [{ id: "connection-1", refs: [], secretRefs: [{ secretId: "org-grant-refresh" }] }] });
    const removal = createManagedGoogleAccessRemoval(db, { currentCloudConnector: () => connector });
    const removeSecret = vi.fn();
    await expect(removal.prepare(connection(managedGoogle), [grant("org-grant", "organization", { consentSubject: "user-1" })], undefined, { removingConnection: false, removeSecret }))
      .resolves.toBeNull();
    expect(connector.revoke).not.toHaveBeenCalled();
    expect(removeSecret).not.toHaveBeenCalled();
  });

  it("recalculates remaining revocation budget after an async broker lookup", async () => {
    let clock = 1_000;
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), {
      currentCloudConnector: async () => {
        clock += 2_000;
        return connector;
      },
      timeoutMs: 5_000,
      now: () => clock,
    });
    await expect(run(removal, managedGoogle, [
      grant("a", "user", { consentSubject: "user-1" }),
    ])).resolves.toEqual({ provider: "google", result: "ended", outcomes: ["revoked"] });
    expect(connector.revoke).toHaveBeenCalledTimes(1);
    expect(connector.revoke).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 3_000 }));
  });

  it("skips broker revocation when the async broker lookup consumes the entire removal deadline", async () => {
    let clock = 1_000;
    const connector = connectorWith(async () => ({ outcome: "revoked" }));
    const removal = createManagedGoogleAccessRemoval(fakeDb(), {
      currentCloudConnector: async () => {
        clock += 6_000;
        return connector;
      },
      timeoutMs: 5_000,
      now: () => clock,
    });
    await expect(run(removal, managedGoogle, [
      grant("a", "user", { consentSubject: "user-1" }),
    ])).resolves.toEqual({ provider: "google", result: "not_ended", outcomes: ["broker_unavailable"] });
    expect(connector.revoke).not.toHaveBeenCalled();
  });

  it("bounds a hanging async broker lookup by the shared removal timeout", async () => {
    vi.useFakeTimers();
    try {
      const connector = connectorWith(async () => ({ outcome: "revoked" }));
      const removal = createManagedGoogleAccessRemoval(fakeDb(), {
        currentCloudConnector: () => new Promise(() => undefined),
        timeoutMs: 5_000,
      });
      const prepared = await removal.prepare(
        connection(managedGoogle),
        [grant("a", "user", { consentSubject: "user-1" })],
        undefined,
        scope(),
      );
      const pending = prepared!.send();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toEqual({
        provider: "google",
        result: "not_ended",
        outcomes: ["broker_unavailable"],
      });
      expect(connector.revoke).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins legacy pre-upgrade cloud connector state verifiers to legacy", () => {
    expect(decodeCloudConnectorBrokerId("paperclip-cloud-connector")).toBe("legacy");
  });

  it("pins pre-existing legacy managed Google grants without oauth.brokerId to legacy on revoke and never leaks tokens to an active broker plugin", async () => {
    const pluginConnector = connectorWith(async () => ({ outcome: "revoked" }));
    const currentCloudConnector = vi.fn(async (_companyId?: string, pinnedBrokerId?: string) => {
      if (pinnedBrokerId === LEGACY_OAUTH_BROKER_ID) {
        throw new PaperclipCloudConnectorError("Pinned legacy OAuth broker is unavailable", "CONNECTOR_UNAVAILABLE");
      }
      return Object.assign(pluginConnector, { brokerId: pluginOAuthBrokerId("acme.oauth-broker") });
    });
    const removal = createManagedGoogleAccessRemoval(fakeDb(), { currentCloudConnector });

    await expect(
      run(removal, managedGoogle, [
        grant("legacy-grant", "user", { subjectUserId: "user-1", consentSubject: "user-1" }),
      ]),
    ).resolves.toEqual({
      provider: "google",
      result: "not_ended",
      outcomes: ["broker_unavailable"],
    });

    expect(currentCloudConnector).toHaveBeenCalledWith(companyId, LEGACY_OAUTH_BROKER_ID);
    expect(pluginConnector.revoke).not.toHaveBeenCalled();
  });

  it("pairs the resolved refresh token with the locked grant row's brokerId when concurrent reauthorization switches brokers", async () => {
    const pluginBrokerId = pluginOAuthBrokerId("acme.oauth-broker");
    const legacyConnector = connectorWith(async () => ({ outcome: "revoked" }));
    const pluginConnector = connectorWith(async () => ({ outcome: "revoked" }));
    const currentCloudConnector = vi.fn(async (_companyId?: string, pinnedBrokerId?: string) => {
      if (pinnedBrokerId === pluginBrokerId) return Object.assign(pluginConnector, { brokerId: pluginBrokerId });
      return Object.assign(legacyConnector, { brokerId: LEGACY_OAUTH_BROKER_ID });
    });
    const staleGrant = grant("reauth-grant", "user", { subjectUserId: "user-1", consentSubject: "user-1" });
    resolveConnectionGrantSecret.mockResolvedValueOnce({ value: "new-plugin-refresh-token", latestVersion: 2 });
    const db = fakeDb({
      lockedGrants: [{
        providerTenant: { externalId: "user-1", oauth: { brokerId: pluginBrokerId } },
        credentialSecretRefs: [
          { configPath: "oauth.access_token", secretId: "reauth-grant-access" },
          { configPath: "oauth.refresh_token", secretId: "reauth-grant-refresh" },
        ],
      }],
    });
    const removal = createManagedGoogleAccessRemoval(db, { currentCloudConnector });

    await expect(run(removal, managedGoogle, [staleGrant])).resolves.toEqual({
      provider: "google",
      result: "ended",
      outcomes: ["revoked"],
    });

    expect(currentCloudConnector).toHaveBeenCalledWith(companyId, pluginBrokerId);
    expect(legacyConnector.revoke).not.toHaveBeenCalled();
    expect(pluginConnector.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ token: "new-plugin-refresh-token", subject: "user-1" }),
    );
  });
});
