import { sql } from "drizzle-orm";
import http from "node:http";
import { actorMiddleware } from "../middleware/auth.js";
import { logger } from "../middleware/logger.js";
import { createCloudWarmStandby } from "../services/cloud-warm-standby.js";
import { cloudWarmStandbyMiddleware } from "../middleware/cloud-warm-standby.js";
import { generateKeyPairSync, sign } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, healthDb, instanceSettings } from "@paperclipai/db";
import {
  applyCloudRuntimeIdentityAssertion,
  CLOUD_RUNTIME_IDENTITY_AUDIENCE,
  CLOUD_RUNTIME_IDENTITY_ISSUER,
  CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
  getCloudRuntimeIdentity,
  initializeCloudRuntimeIdentity,
  resetCloudRuntimeIdentityForTests,
  runtimePublicOrigin,
} from "../services/cloud-runtime-identity.js";
import { routineWebhookUrl } from "../services/routines.js";
import { paperclipCloudConnectorEnrollmentStatus } from "../services/paperclip-cloud-connector-enrollment.js";
import { cloudRuntimeIdentityMiddleware } from "../middleware/cloud-runtime-identity.js";
import { idleAdmissionMiddleware, trackIdleRequestHandlers } from "../middleware/idle-admission.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { healthRoutes } from "../routes/health.js";
import { createPostHogDirectTransport, type PostHogNodeClient } from "../services/posthog-direct/transport.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const STACK_ID = "stack-pool-123";
const POOL_ORIGIN = "https://pool-123.staging.paperclip.app";
const CANONICAL_ORIGIN = "https://gonzo.staging.paperclip.app";
const NOW = new Date("2099-01-01T00:00:00.000Z");

const pair = generateKeyPairSync("ed25519");
const publicJwk = {
  ...pair.publicKey.export({ format: "jwk" }),
  kid: "runtime-identity-test-key",
  use: "sig",
  alg: "EdDSA",
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function encodeJson(value: Record<string, unknown>) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function assertion(input: {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  signingKey?: typeof pair.privateKey;
} = {}) {
  const iat = Math.floor(NOW.getTime() / 1000);
  const header = encodeJson({
    alg: "EdDSA",
    typ: CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
    kid: publicJwk.kid,
    ...input.header,
  });
  const payload = encodeJson({
    v: 1,
    iss: CLOUD_RUNTIME_IDENTITY_ISSUER,
    aud: CLOUD_RUNTIME_IDENTITY_AUDIENCE,
    sub: STACK_ID,
    claimId: "pool-entry-123",
    previousOrigin: POOL_ORIGIN,
    canonicalOrigin: CANONICAL_ORIGIN,
    stackSlug: "gonzo",
    iat,
    exp: iat + 300,
    ...input.claims,
  });
  const signature = sign(
    null,
    Buffer.from(`${header}.${payload}`, "ascii"),
    input.signingKey ?? pair.privateKey,
  ).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

describeEmbeddedPostgres("Cloud runtime identity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cloud-runtime-identity-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(async () => {
    await db.delete(instanceSettings);
    resetCloudRuntimeIdentityForTests();
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "test-tenant-server-token";
    process.env.PAPERCLIP_CLOUD_STACK_ID = STACK_ID;
    process.env.PAPERCLIP_CLOUD_API_ORIGIN = "https://my-staging.paperclip.app";
    process.env.PAPERCLIP_PUBLIC_URL = POOL_ORIGIN;
    process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL = POOL_ORIGIN;
    process.env.PAPERCLIP_API_URL = POOL_ORIGIN;
    process.env.PAPERCLIP_PRIMARY_HOST = "pool-123.staging.paperclip.app";
    process.env.PAPERCLIP_STACK_SLUG = "pool-123";
    process.env.PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS = JSON.stringify({ keys: [publicJwk] });
    process.env.PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID = "managed-instance";
    process.env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY = "managed-signing-key";
    process.env.PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY = "managed-sealing-key";
    process.env.PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT = "staging";
    process.env.PAPERCLIP_CLOUD_CONNECTOR_BASE_URL = "https://my-staging.paperclip.app";
    await initializeCloudRuntimeIdentity(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of [
      "PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS",
      "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN",
      "PAPERCLIP_CLOUD_STACK_ID",
      "PAPERCLIP_CLOUD_API_ORIGIN",
      "PAPERCLIP_PUBLIC_URL",
      "PAPERCLIP_AUTH_PUBLIC_BASE_URL",
      "PAPERCLIP_API_URL",
      "PAPERCLIP_PRIMARY_HOST",
      "PAPERCLIP_STACK_SLUG",
      "PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS",
      "PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID",
      "PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY",
      "PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY",
      "PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT",
      "PAPERCLIP_CLOUD_CONNECTOR_BASE_URL",
      "PAPERCLIP_RUNTIME_API_CANDIDATES_JSON",
    ]) {
      const original = originalEnv[key];
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
    resetCloudRuntimeIdentityForTests();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("persists and immediately applies a valid one-time claim", async () => {
    const applied = await applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: assertion(),
      now: NOW,
    });

    expect(applied.canonicalOrigin).toBe(CANONICAL_ORIGIN);
    expect(getCloudRuntimeIdentity()?.stackSlug).toBe("gonzo");
    expect(runtimePublicOrigin()).toBe(CANONICAL_ORIGIN);
    expect(process.env.PAPERCLIP_PUBLIC_URL).toBe(CANONICAL_ORIGIN);
    expect(process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL).toBe(CANONICAL_ORIGIN);
    expect(process.env.PAPERCLIP_API_URL).toBe(CANONICAL_ORIGIN);
    expect(process.env.PAPERCLIP_PRIMARY_HOST).toBe("gonzo.staging.paperclip.app");
    expect(process.env.PAPERCLIP_STACK_SLUG).toBe("gonzo");
    expect(routineWebhookUrl("hook-1")).toBe(
      "https://gonzo.staging.paperclip.app/api/routine-triggers/public/hook-1/fire",
    );
    expect(paperclipCloudConnectorEnrollmentStatus()).toMatchObject({
      configured: true,
      status: "active",
      origins: [CANONICAL_ORIGIN],
    });
  });

  it("re-identifies the PostHog workspace group with the claimed slug and host", async () => {
    const captured: Array<Parameters<PostHogNodeClient["capture"]>[0]> = [];
    const groupIdentifies: Array<Parameters<PostHogNodeClient["capture"]>[0]> = [];
    const flush = vi.fn(async () => {});
    const fakeClient: PostHogNodeClient = {
      capture: (message) => {
        captured.push(message);
        if (message.event === "$groupidentify") groupIdentifies.push(message);
      },
      groupIdentify: () => {},
      flush,
      shutdown: async () => {},
    };
    const transport = createPostHogDirectTransport(
      {
        token: "phc_test",
        host: "http://127.0.0.1:1",
        environment: "staging",
        stackId: STACK_ID,
        directEnabled: true,
        browserEnabled: false,
        replayEnabled: false,
        replayWorkContentEnabled: false,
        cloudTrialInferenceEnabled: false,
      },
      { factory: async () => fakeClient },
    );

    try {
      await transport.announceWorkspace({
        stackSlug: "pool-123",
        primaryHost: "pool-123.staging.paperclip.app",
        app: "paperclip",
        schemaVersion: "1",
        version: "1.0.0",
        installId: "install-1",
        installHash: "hash-1",
      });

      expect(groupIdentifies).toHaveLength(1);
      expect(groupIdentifies[0]?.properties?.$group_set).toMatchObject({
        stack_slug: "pool-123",
        primary_host: "pool-123.staging.paperclip.app",
        stack_url: "https://pool-123.staging.paperclip.app",
      });

      await applyCloudRuntimeIdentityAssertion({
        db,
        compactJws: assertion(),
        now: NOW,
      });

      await vi.waitFor(() => {
        expect(groupIdentifies).toHaveLength(2);
      });
      expect(groupIdentifies[1]?.properties).toMatchObject({
        $group_type: "workspace",
        $group_key: STACK_ID,
        $group_set: {
          stack_slug: "gonzo",
          primary_host: "gonzo.staging.paperclip.app",
          stack_url: CANONICAL_ORIGIN,
          environment: "staging",
        },
      });
      expect(flush).toHaveBeenCalledTimes(2);

      // Events sent after a warm-pool claim carry the claimed stack_url.
      await transport.send({
        app: "paperclip",
        schemaVersion: "1",
        installId: "install-1",
        version: "1.0.0",
        batchId: "batch-claimed",
        events: [
          {
            event: {
              name: "agent.task_run",
              occurredAt: NOW.toISOString(),
              dimensions: { agent_id: "agent-1", state: "failed" },
            },
            context: { companyId: "co-1", runId: "run-claimed-1" },
          },
        ],
      });
      const claimedRun = captured.find((message) => message.event === "agent.task_run");
      expect(claimedRun?.properties).toMatchObject({
        stack_id: STACK_ID,
        stack_url: CANONICAL_ORIGIN,
        run_id: "run-claimed-1",
      });

      // Idempotent retry of the same claim does not spam duplicate groupIdentify calls.
      await applyCloudRuntimeIdentityAssertion({
        db,
        compactJws: assertion(),
        now: NOW,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(groupIdentifies).toHaveLength(2);
    } finally {
      await transport.shutdown();
    }
  });

  it("uses the claimed slug and host when the claim arrives while PostHog client loading is in flight", async () => {
    const groupIdentifies: Array<Parameters<PostHogNodeClient["capture"]>[0]> = [];
    const fakeClient: PostHogNodeClient = {
      capture: (message) => {
        if (message.event === "$groupidentify") groupIdentifies.push(message);
      },
      groupIdentify: () => {},
      flush: async () => {},
      shutdown: async () => {},
    };
    let resolveFactory!: (client: PostHogNodeClient) => void;
    const factoryPromise = new Promise<PostHogNodeClient>((resolve) => {
      resolveFactory = resolve;
    });
    const transport = createPostHogDirectTransport(
      {
        token: "phc_test",
        host: "http://127.0.0.1:1",
        environment: "staging",
        stackId: STACK_ID,
        directEnabled: true,
        browserEnabled: false,
        replayEnabled: false,
        replayWorkContentEnabled: false,
        cloudTrialInferenceEnabled: false,
      },
      { factory: () => factoryPromise },
    );

    try {
      const announcePromise = transport.announceWorkspace({
        stackSlug: "pool-123",
        primaryHost: "pool-123.staging.paperclip.app",
        app: "paperclip",
        schemaVersion: "1",
        version: "1.0.0",
        installId: "install-1",
        installHash: "hash-1",
      });

      await applyCloudRuntimeIdentityAssertion({
        db,
        compactJws: assertion(),
        now: NOW,
      });

      resolveFactory(fakeClient);
      await announcePromise;

      expect(groupIdentifies).toHaveLength(1);
      expect(groupIdentifies[0]?.properties).toMatchObject({
        $group_type: "workspace",
        $group_key: STACK_ID,
        $group_set: {
          stack_slug: "gonzo",
          primary_host: "gonzo.staging.paperclip.app",
          environment: "staging",
        },
      });
    } finally {
      await transport.shutdown();
    }
  });

  it("applies the assertion on the existing health request and acknowledges the exact origin", async () => {
    const requestTime = Math.floor(Date.now() / 1000);
    const app = express();
    app.use(cloudRuntimeIdentityMiddleware(db));
    app.use("/api/health", healthRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      authReady: true,
      companyDeletionEnabled: false,
    }));

    const response = await request(app)
      .get("/api/health")
      .set("x-paperclip-cloud-runtime-identity", assertion({
        claims: { iat: requestTime, exp: requestTime + 300 },
      }));

    expect(response.status).toBe(200);
    expect(response.body.cloud.runtimeIdentity).toEqual({
      canonicalOrigin: CANONICAL_ORIGIN,
      stackSlug: "gonzo",
    });
  });

  it("logs verified phases through owner setup and health after a real client disconnect", async () => {
    process.env.PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS = "1";
    const records: Array<Record<string, any>> = [];
    const queries: Array<Record<string, any>> = [];
    const disconnected = deferred();
    const completed = deferred();
    vi.spyOn(logger, "info").mockImplementation(((record: Record<string, any>) => {
      if (record.event === "cloud.bootstrap.database.v1") queries.push(...record.queries);
      if (record.event !== "cloud.bootstrap.diagnostics.v1") return;
      records.push(record);
      if (record.state === "client_disconnected") disconnected.resolve();
      if (record.state === "completed") completed.resolve();
    }) as typeof logger.info);
    const entered = deferred();
    const release = deferred();
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return transaction(...args);
    });
    const app = express();
    app.use(cloudRuntimeIdentityMiddleware(db));
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    app.use("/api/health", healthRoutes(db, {
      deploymentMode: "authenticated", deploymentExposure: "public",
      authReady: true, companyDeletionEnabled: false,
    }));
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as import("node:net").AddressInfo;
    const requestTime = Math.floor(Date.now() / 1000);
    const client = http.get({ hostname: "127.0.0.1", port: address.port, path: "/api/health", headers: {
      "x-paperclip-cloud-runtime-identity": assertion({ claims: { iat: requestTime, exp: requestTime + 300 } }),
      "x-paperclip-cloud-tenant-token": "test-tenant-server-token",
      "x-paperclip-cloud-user-id": "bootstrap-diagnostics-fixture",
      "x-paperclip-cloud-user-email": "bootstrap@example.test",
      "x-paperclip-cloud-stack-id": STACK_ID,
      "x-paperclip-cloud-stack-role": "owner",
    } });
    client.on("error", () => {});
    try {
      await entered.promise;
      client.destroy();
      await disconnected.promise;
      expect(records.map(record => record.state)).toEqual(["started", "client_disconnected"]);
      expect(records[1]?.phases).toContainEqual(expect.objectContaining({ name: "identity.transaction_open", running: 1 }));
      release.resolve();
      await completed.promise;
      expect(records[2]).toMatchObject({ state: "completed", outcome: "ready", clientDisconnected: true });
      expect(records[2]?.phases.map((phase: any) => phase.name)).toEqual(expect.arrayContaining([
        "identity.transaction_open", "identity.read", "identity.write", "identity.read_back",
        "identity.transaction_settle", "owner.authentication", "owner.user_upsert",
        "owner.company_setup", "owner.membership_transaction", "owner.permission_grants",
        "owner.sync_wait", "health.database_probe", "health.details",
      ]));
      expect(records[2]?.phases.every((phase: any) => phase.running === 0)).toBe(true);
      expect(queries).toContainEqual(expect.objectContaining({ statement: "begin", phase: "identity.transaction_open" }));
      expect(queries).toContainEqual(expect.objectContaining({ statement: "commit", phase: "identity.transaction_settle" }));
      expect(queries.some(query => query.statement === "commit" && query.phase === "identity.transaction_open")).toBe(false);
      for (const value of [STACK_ID, CANONICAL_ORIGIN, "bootstrap@example.test", "test-tenant-server-token"]) {
        expect(JSON.stringify(records)).not.toContain(value);
      }
    } finally {
      release.resolve();
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await db.execute(sql`TRUNCATE TABLE companies, "user" CASCADE`);
    }
  });

  it("emits no diagnostics for unsigned, forged, expired, cross-stack or wrong-endpoint requests", async () => {
    process.env.PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS = "1";
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const requestTime = Math.floor(Date.now() / 1000);
    const app = express();
    app.use(cloudRuntimeIdentityMiddleware(db));
    app.get("/api/health", (_req, res) => res.sendStatus(204));
    expect((await request(app).get("/api/health")).status).toBe(204);
    for (const signed of [
      assertion({ signingKey: generateKeyPairSync("ed25519").privateKey }),
      assertion({ claims: { iat: requestTime - 600, exp: requestTime - 300 } }),
      assertion({ claims: { sub: "another-stack", iat: requestTime, exp: requestTime + 300 } }),
    ]) {
      expect((await request(app).get("/api/health").set("x-paperclip-cloud-runtime-identity", signed)).status).toBe(401);
    }
    expect((await request(app).post("/api/health").set("x-paperclip-cloud-runtime-identity", assertion())).status).toBe(400);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([false, true])("counts exempt bootstrap writes until they settle (failure=%s)", async (fail) => {
    process.env.PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS = "1";
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    let enterWrite!: () => void, finishWrite!: () => void;
    const entered = new Promise<void>(resolve => { enterWrite = resolve; });
    const pending = new Promise<void>(resolve => { finishWrite = resolve; });
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (...args) => {
      enterWrite();
      await pending;
      if (fail) throw new Error("fixture bootstrap write failed");
      return transaction(...args);
    });
    const app = express();
    app.use(idleAdmissionMiddleware);
    app.use(cloudRuntimeIdentityMiddleware(db));
    app.get("/api/health", (_req, res) => res.sendStatus(204));
    trackIdleRequestHandlers(app);
    const requestTime = Math.floor(Date.now() / 1000);
    const accepted = request(app).get("/api/health")
      .set("x-paperclip-cloud-runtime-identity", assertion({ claims: { iat: requestTime, exp: requestTime + 300 } }))
      .then(response => response);
    try {
      await entered;
      expect(idleWorkSnapshot().active).toBe(1);
    } finally {
      finishWrite();
      const response = await accepted;
      expect(response.status).toBe(fail ? 401 : 204);
    }
    expect(idleWorkSnapshot().active).toBe(0);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      event: "cloud.bootstrap.diagnostics.v1", state: "completed", outcome: fail ? "failed" : "not_ready",
      phases: expect.arrayContaining([expect.objectContaining({ name: "identity.transaction_open", failures: fail ? 1 : 0 })]),
    }), "Cloud signed bootstrap diagnostics");
  });

  it("keeps probes idle until a verified durable claim and stays active across restart", async () => {
    const env = { ...process.env, PAPERCLIP_CLOUD_WARM_STANDBY: "1" };
    const isStandby = await createCloudWarmStandby(db, env);
    const execute = vi.spyOn(healthDb(db), "execute");
    const health = healthRoutes(db, {
      deploymentMode: "authenticated", deploymentExposure: "public",
      authReady: true, companyDeletionEnabled: false, isWarmStandby: isStandby,
    });
    const app = express();
    app.use(cloudRuntimeIdentityMiddleware(db));
    app.use(cloudWarmStandbyMiddleware(isStandby, health));
    app.use("/api/health", health);
    expect((await request(app).get("/api/health")).body.warmStandby).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    const requestTime = Math.floor(Date.now() / 1000);
    const invalid = await request(app).get("/api/health").set("x-paperclip-cloud-runtime-identity", assertion({
      claims: { sub: "another-stack", iat: requestTime, exp: requestTime + 300 },
    }));
    expect(invalid.status).toBe(401);
    expect(isStandby()).toBe(true);
    const signed = assertion({ claims: { iat: requestTime, exp: requestTime + 300 } });
    const claimed = await request(app).get("/api/health").set("x-paperclip-cloud-runtime-identity", signed);
    expect(claimed.status).toBe(200);
    expect(claimed.body.warmStandby).toBeUndefined();
    expect(isStandby()).toBe(false);
    expect(execute).toHaveBeenCalledOnce();
    expect((await request(app).get("/api/health").set("x-paperclip-cloud-runtime-identity", signed)).status).toBe(200);
    resetCloudRuntimeIdentityForTests();
    process.env.PAPERCLIP_PUBLIC_URL = POOL_ORIGIN;
    await initializeCloudRuntimeIdentity(db);
    expect((await createCloudWarmStandby(db, env))()).toBe(false);
  });

  it("restores the canonical identity before consumers read stale startup variables", async () => {
    await applyCloudRuntimeIdentityAssertion({ db, compactJws: assertion(), now: NOW });
    resetCloudRuntimeIdentityForTests();
    process.env.PAPERCLIP_PUBLIC_URL = POOL_ORIGIN;
    process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL = POOL_ORIGIN;
    process.env.PAPERCLIP_API_URL = POOL_ORIGIN;

    await initializeCloudRuntimeIdentity(db);

    expect(runtimePublicOrigin()).toBe(CANONICAL_ORIGIN);
    expect(process.env.PAPERCLIP_API_URL).toBe(CANONICAL_ORIGIN);
  });

  it("accepts the identical claim after a restart with already-aligned provider variables", async () => {
    await applyCloudRuntimeIdentityAssertion({ db, compactJws: assertion(), now: NOW });
    resetCloudRuntimeIdentityForTests();
    process.env.PAPERCLIP_PUBLIC_URL = CANONICAL_ORIGIN;
    process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL = CANONICAL_ORIGIN;
    process.env.PAPERCLIP_API_URL = CANONICAL_ORIGIN;
    await initializeCloudRuntimeIdentity(db);

    await expect(applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: assertion(),
      now: NOW,
    })).resolves.toMatchObject({ canonicalOrigin: CANONICAL_ORIGIN });
  });

  it("accepts an identical replay but rejects a different claim or destination", async () => {
    await applyCloudRuntimeIdentityAssertion({ db, compactJws: assertion(), now: NOW });
    await expect(applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: assertion(),
      now: NOW,
    })).resolves.toMatchObject({ canonicalOrigin: CANONICAL_ORIGIN });
    await expect(applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: assertion({ claims: { claimId: "another-claim" } }),
      now: NOW,
    })).rejects.toThrow("already claimed");
  });

  it.each([
    ["expired", { exp: Math.floor(NOW.getTime() / 1000) - 1 }],
    ["cross-stack", { sub: "stack-someone-else" }],
    ["wrong previous origin", { previousOrigin: "https://another.staging.paperclip.app" }],
    ["path-bearing destination", { canonicalOrigin: `${CANONICAL_ORIGIN}/GON` }],
    ["slug mismatch", { stackSlug: "kermit" }],
  ])("rejects %s assertions", async (_label, claims) => {
    await expect(applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: assertion({ claims }),
      now: NOW,
    })).rejects.toThrow();
  });

  it("rejects unknown keys and altered signed destinations", async () => {
    await expect(applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: assertion({ header: { kid: "unknown" } }),
      now: NOW,
    })).rejects.toThrow("unknown signing key");

    const valid = assertion();
    const [header, payload, signature] = valid.split(".");
    const altered = encodeJson({
      ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")),
      canonicalOrigin: "https://attacker.example.com",
    });
    await expect(applyCloudRuntimeIdentityAssertion({
      db,
      compactJws: `${header}.${altered}.${signature}`,
      now: NOW,
    })).rejects.toThrow("signature is invalid");
  });
});
