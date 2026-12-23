import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import express from "express";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, controllerInstances, createDb, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { createApp } from "../app.js";
import { drainHttpRequestWork } from "../middleware/idle-admission.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  adapterExecutionControls,
  createAdapterExecutionControl,
  registerPreparationAbortController,
} from "./adapter-execution-control.js";
import {
  createHeartbeatRunControl,
  PEER_IPC_TOPIC_RUN_CONTROL,
  registerPeerRunControlHandler,
  steerRunViaPeer,
  type PeerRunControlDeliveryResult,
} from "./heartbeat/run-control.js";
import { NativeSessionSteeringError } from "./native-runtime/native-session-executor.js";
import {
  deliverSteeredMessage,
  getSteerableSessionDisposition,
  steeringDeliveryIsUncertain,
} from "./queued-comment-steering.js";
import { startTaskDrain, stopTaskDrain } from "./task-admission.js";
import { callbacks } from "./heartbeat/__tests__/run-control-fixtures.js";
import {
  createPeerIpcService,
  normalizePeerInternalUrl,
  parsePeerInternalUrl,
  PEER_IPC_HEADERS,
  PEER_IPC_MESSAGE_PATH,
  PEER_IPC_PROTOCOL_VERSION,
  registerPeerTopicHandler,
  resetPeerIpcForTests,
  resolveControllerCohortId,
  resolveControllerInternalUrl,
  resolveControllerPeerMetadata,
  resolveControllerProcessRole,
  resolvePeerIpcKey,
} from "./peer-ipc.js";

async function startNodeServer(handler: RequestListener): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

async function closeServer(server: Server | null | undefined): Promise<void> {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function buildSignedHeaders(input: {
  key: Buffer;
  originBootId: string;
  topic: string;
  body: Buffer;
  timestampMs?: number;
  nonce?: string;
  bodySha256Override?: string;
  signatureOverride?: string;
}): Record<string, string> {
  const timestamp = String(input.timestampMs ?? Date.now());
  const nonce = input.nonce ?? randomBytes(16).toString("hex");
  const bodySha256 = input.bodySha256Override ?? createHash("sha256").update(input.body).digest("hex");
  const canonical = [
    `v${PEER_IPC_PROTOCOL_VERSION}`,
    "POST",
    PEER_IPC_MESSAGE_PATH,
    timestamp,
    nonce,
    input.originBootId,
    input.topic,
    bodySha256,
  ].join("\n");
  const signature = input.signatureOverride ?? createHmac("sha256", input.key).update(canonical).digest("hex");
  return {
    "content-type": "application/json",
    [PEER_IPC_HEADERS.version]: PEER_IPC_PROTOCOL_VERSION,
    [PEER_IPC_HEADERS.bootId]: input.originBootId,
    [PEER_IPC_HEADERS.topic]: input.topic,
    [PEER_IPC_HEADERS.timestamp]: timestamp,
    [PEER_IPC_HEADERS.nonce]: nonce,
    [PEER_IPC_HEADERS.bodySha256]: bodySha256,
    [PEER_IPC_HEADERS.signature]: signature,
  };
}

describe("peer-ipc SSRF URL validation and metadata resolution", () => {
  it("accepts loopback, RFC1918, ULA, explicitly allowed origins, and configured host suffixes", () => {
    expect(parsePeerInternalUrl("http://127.0.0.1:4101")).toEqual({ ok: true, url: "http://127.0.0.1:4101" });
    expect(parsePeerInternalUrl("https://127.0.0.1:4101/")).toEqual({ ok: true, url: "https://127.0.0.1:4101" });
    expect(parsePeerInternalUrl("http://localhost:4101")).toEqual({ ok: true, url: "http://localhost:4101" });
    expect(parsePeerInternalUrl("http://[::1]:4101")).toEqual({ ok: true, url: "http://[::1]:4101" });
    expect(parsePeerInternalUrl("http://10.20.30.40:4101")).toEqual({ ok: true, url: "http://10.20.30.40:4101" });
    expect(parsePeerInternalUrl("http://172.16.5.9:4101")).toEqual({ ok: true, url: "http://172.16.5.9:4101" });
    expect(parsePeerInternalUrl("http://172.31.255.254:4101")).toEqual({ ok: true, url: "http://172.31.255.254:4101" });
    expect(parsePeerInternalUrl("http://192.168.10.2:4101")).toEqual({ ok: true, url: "http://192.168.10.2:4101" });
    expect(parsePeerInternalUrl("http://[fd12:3456:789a::1]:4101")).toEqual({
      ok: true,
      url: "http://[fd12:3456:789a::1]:4101",
    });
    expect(parsePeerInternalUrl("http://[::ffff:127.0.0.1]:4101")).toEqual({
      ok: true,
      url: "http://[::ffff:7f00:1]:4101",
    });
    expect(
      parsePeerInternalUrl("https://worker-a.mesh.internal:8443", {
        env: { PAPERCLIP_PEER_IPC_ALLOWED_ORIGINS: "https://worker-a.mesh.internal:8443" },
      }),
    ).toEqual({ ok: true, url: "https://worker-a.mesh.internal:8443" });
    expect(
      parsePeerInternalUrl("http://worker-2.svc.mesh.internal:4101", {
        env: { PAPERCLIP_PEER_IPC_ALLOWED_HOST_SUFFIXES: ".mesh.internal" },
      }),
    ).toEqual({ ok: true, url: "http://worker-2.svc.mesh.internal:4101" });
    // Unconfigured internal DNS suffixes are rejected by default (no hardcoded deployment policy in Core).
    expect(parsePeerInternalUrl("http://worker-2.railway.internal:4101", { env: {} })).toEqual({
      ok: false,
      reason: "host_not_allowed",
    });
  });

  it("rejects SSRF targets, metadata IPs, credentials, paths, queries, fragments, and non-HTTP schemes", () => {
    const rejected: Array<[string, string]> = [
      ["http://169.254.169.254", "host_not_allowed"],
      ["http://169.254.169.254:80", "host_not_allowed"],
      ["http://[::ffff:169.254.169.254]:80", "host_not_allowed"],
      ["http://[fe80::1]:4101", "host_not_allowed"],
      ["http://metadata.google.internal", "host_not_allowed"],
      ["https://evil.example.com", "host_not_allowed"],
      ["http://8.8.8.8:4101", "host_not_allowed"],
      ["http://0.0.0.0:4101", "host_not_allowed"],
      ["http://[::]:4101", "host_not_allowed"],
      ["http://172.32.0.1:4101", "host_not_allowed"],
      ["http://100.64.0.1:4101", "host_not_allowed"],
      ["http://worker.railway.internal.:4101", "invalid_host"],
      ["http://user:pass@127.0.0.1:4101", "credentials_not_allowed"],
      ["http://user@127.0.0.1:4101", "credentials_not_allowed"],
      ["http://127.0.0.1:4101/internal/peer/v1/messages", "path_not_allowed"],
      ["http://127.0.0.1:4101/?x=1", "query_not_allowed"],
      ["http://127.0.0.1:4101?", "query_not_allowed"],
      ["http://127.0.0.1:4101/#frag", "hash_not_allowed"],
      ["http://127.0.0.1:0", "invalid_port"],
      ["file:///etc/passwd", "unsupported_protocol"],
      ["ftp://127.0.0.1:21", "unsupported_protocol"],
      ["ws://127.0.0.1:4101", "unsupported_protocol"],
      ["http://127.0.0.1:4101\r\nX-Injected: 1", "invalid_characters"],
    ];
    for (const [candidate, expectedReason] of rejected) {
      expect(parsePeerInternalUrl(candidate), candidate).toEqual({ ok: false, reason: expectedReason });
      expect(normalizePeerInternalUrl(candidate), candidate).toBeNull();
    }
  });

  it("derives distinct HKDF subkeys from PAPERCLIP_PEER_IPC_SECRET vs BETTER_AUTH_SECRET", () => {
    const dedicated = resolvePeerIpcKey({ PAPERCLIP_PEER_IPC_SECRET: "shared-secret" });
    const derived = resolvePeerIpcKey({ BETTER_AUTH_SECRET: "shared-secret" });
    expect(dedicated).toBeInstanceOf(Buffer);
    expect(derived).toBeInstanceOf(Buffer);
    expect(dedicated!.length).toBe(32);
    expect(derived!.length).toBe(32);
    // Domain separation ensures derived key never equals dedicated key or raw secret.
    expect(dedicated!.equals(derived!)).toBe(false);
    expect(derived!.toString("utf8")).not.toBe("shared-secret");
    expect(resolvePeerIpcKey({})).toBeNull();
  });

  it("resolves controller peer metadata from generic Paperclip env vars", () => {
    expect(
      resolveControllerPeerMetadata({
        PAPERCLIP_PEER_IPC_URL: "http://worker-1.mesh.internal:4101/",
        PAPERCLIP_PEER_IPC_ALLOWED_HOST_SUFFIXES: ".mesh.internal",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_CONTROLLER_COHORT_ID: "cohort-123",
      }),
    ).toEqual({
      internalUrl: "http://worker-1.mesh.internal:4101",
      processRole: "worker",
      cohortId: "cohort-123",
    });

    expect(resolveControllerProcessRole({ PAPERCLIP_PROCESS_ROLE: "invalid" })).toBeNull();
    expect(resolveControllerCohortId({ PAPERCLIP_CONTROLLER_COHORT_ID: "cohort-a" })).toBe("cohort-a");
    expect(resolveControllerCohortId({})).toBeNull();
    expect(resolveControllerInternalUrl({ PAPERCLIP_PEER_IPC_URL: "http://169.254.169.254" })).toBeNull();
  });
});

describe("peer-ipc HMAC authentication, replay protection, and body limits", () => {
  let server: Server | null = null;
  let origin = "";
  let currentNow = 1_700_000_000_000;
  const secret = "test-peer-ipc-secret-material";
  const key = resolvePeerIpcKey({}, secret)!;
  let service!: ReturnType<typeof createPeerIpcService>;

  beforeAll(async () => {
    service = createPeerIpcService({
      localBootId: "receiver-boot",
      secret,
      maxBodyBytes: 1_024,
      now: () => currentNow,
    });
    service.registerTopicHandler<{ ping: string }, { pong: string }>("echo", (payload) => ({
      pong: payload.ping,
    }));
    const started = await startNodeServer((req, res) => {
      void service.handleNodeRequest(req, res);
    });
    server = started.server;
    origin = started.origin;
  });

  afterAll(async () => {
    await closeServer(server);
  });

  it("accepts validly signed requests and rejects tampered body, bad signature, replay, stale timestamp, and oversized payloads", async () => {
    const body = Buffer.from(JSON.stringify({ ping: "hello" }), "utf8");
    const nonce = randomBytes(16).toString("hex");
    const validHeaders = buildSignedHeaders({
      key,
      originBootId: "sender-boot",
      topic: "echo",
      body,
      timestampMs: currentNow,
      nonce,
    });

    const okRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: validHeaders,
      body,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, result: { pong: "hello" } });

    // Exact replay with same (originBootId, nonce) is rejected.
    const replayRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: validHeaders,
      body,
    });
    expect(replayRes.status).toBe(401);
    expect(await replayRes.json()).toMatchObject({ ok: false, error: "replay_detected" });

    // Tampered body with original headers is rejected.
    const tamperedBodyRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: buildSignedHeaders({
        key,
        originBootId: "sender-boot",
        topic: "echo",
        body,
        timestampMs: currentNow,
      }),
      body: Buffer.from(JSON.stringify({ ping: "tampered" }), "utf8"),
    });
    expect(tamperedBodyRes.status).toBe(401);
    expect(await tamperedBodyRes.json()).toMatchObject({ ok: false, error: "body_digest_mismatch" });

    // Wrong key signature is rejected.
    const wrongKey = resolvePeerIpcKey({}, "different-secret")!;
    const badSigRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: buildSignedHeaders({
        key: wrongKey,
        originBootId: "sender-boot",
        topic: "echo",
        body,
        timestampMs: currentNow,
      }),
      body,
    });
    expect(badSigRes.status).toBe(401);
    expect(await badSigRes.json()).toMatchObject({ ok: false, error: "invalid_signature" });

    // Timestamps outside ±60s window are rejected.
    for (const driftMs of [-61_000, 61_000]) {
      const staleRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({
          key,
          originBootId: "sender-boot",
          topic: "echo",
          body,
          timestampMs: currentNow + driftMs,
        }),
        body,
      });
      expect(staleRes.status).toBe(401);
      expect(await staleRes.json()).toMatchObject({ ok: false, error: "timestamp_out_of_window" });
    }

    // Oversized body (> 1024 bytes) with valid signature is rejected with 413.
    const hugeBody = Buffer.from(JSON.stringify({ ping: "x".repeat(2_048) }), "utf8");
    // Unauthenticated forged signature with oversized body is rejected at 401 BEFORE reading body.
    const forgedHugeRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: buildSignedHeaders({
        key: wrongKey,
        originBootId: "sender-boot",
        topic: "echo",
        body: hugeBody,
        timestampMs: currentNow,
      }),
      body: hugeBody,
    });
    expect(forgedHugeRes.status).toBe(401);
    expect(await forgedHugeRes.json()).toMatchObject({ ok: false, error: "invalid_signature" });

    const hugeRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: buildSignedHeaders({
        key,
        originBootId: "sender-boot",
        topic: "echo",
        body: hugeBody,
        timestampMs: currentNow,
      }),
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);
    expect(await hugeRes.json()).toMatchObject({ ok: false, error: "payload_too_large" });

    // Unknown topic returns 404 after authentication.
    const unknownTopicRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, {
      method: "POST",
      headers: buildSignedHeaders({
        key,
        originBootId: "sender-boot",
        topic: "nonexistent-topic",
        body,
        timestampMs: currentNow,
      }),
      body,
    });
    expect(unknownTopicRes.status).toBe(404);

    // Non-POST method returns 405.
    const getRes = await fetch(`${origin}${PEER_IPC_MESSAGE_PATH}`, { method: "GET" });
    expect(getRes.status).toBe(405);
  });

  it("fails closed with 503 when no secret is configured and works via Express router", async () => {
    const unconfigured = createPeerIpcService({ localBootId: "unconf", env: {} });
    const startedUnconf = await startNodeServer((req, res) => {
      void unconfigured.handleNodeRequest(req, res);
    });
    try {
      const res = await fetch(`${startedUnconf.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(503);
    } finally {
      await closeServer(startedUnconf.server);
    }

    const app = express();
    const expressPeer = createPeerIpcService({
      localBootId: "express-peer",
      env: { BETTER_AUTH_SECRET: "express-auth-secret" },
      maxBodyBytes: 512,
    });
    expressPeer.registerTopicHandler<{ msg?: string }, { ok: string }>("health-ping", (payload) => ({
      ok: payload.msg ?? "pong",
    }));
    // Mount global express.json with verify rawBody capture BEFORE createRouter(),
    // matching server/src/app.ts middleware ordering.
    app.use(
      express.json({
        verify: (req, _res, buf) => {
          (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
        },
      }),
    );
    app.use(expressPeer.createRouter());
    const startedExpress = await startNodeServer(app);
    try {
      const derivedKey = resolvePeerIpcKey({ BETTER_AUTH_SECRET: "express-auth-secret" })!;
      const body = Buffer.from(JSON.stringify({ msg: "via-raw-body" }), "utf8");
      const res = await fetch(`${startedExpress.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({ key: derivedKey, originBootId: "caller", topic: "health-ping", body }),
        body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, result: { ok: "via-raw-body" } });

      // Pre-captured rawBody exceeding maxBodyBytes is still rejected with 413.
      const bigBody = Buffer.from(JSON.stringify({ msg: "y".repeat(600) }), "utf8");
      const bigRes = await fetch(`${startedExpress.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({ key: derivedKey, originBootId: "caller", topic: "health-ping", body: bigBody }),
        body: bigBody,
      });
      expect(bigRes.status).toBe(413);
    } finally {
      await closeServer(startedExpress.server);
    }
  });

  it("fails closed with 429 when the nonce cache is full of unexpired entries instead of evicting replay protection", async () => {
    let clock = 1_700_000_000_000;
    const capSecret = "nonce-cap-secret";
    const capKey = resolvePeerIpcKey({}, capSecret)!;
    const capped = createPeerIpcService({
      localBootId: "capped-peer",
      secret: capSecret,
      maxNonces: 2,
      replayWindowMs: 60_000,
      now: () => clock,
    });
    capped.registerTopicHandler("ping", () => ({ ok: true }));
    const started = await startNodeServer((req, res) => {
      void capped.handleNodeRequest(req, res);
    });
    try {
      const body = Buffer.from("{}", "utf8");
      const firstHeaders = buildSignedHeaders({
        key: capKey,
        originBootId: "peer-1",
        topic: "ping",
        body,
        timestampMs: clock,
        nonce: "nonce-aaaaaaaaaaaa0001",
      });
      const secondHeaders = buildSignedHeaders({
        key: capKey,
        originBootId: "peer-1",
        topic: "ping",
        body,
        timestampMs: clock,
        nonce: "nonce-aaaaaaaaaaaa0002",
      });
      const thirdHeaders = buildSignedHeaders({
        key: capKey,
        originBootId: "peer-1",
        topic: "ping",
        body,
        timestampMs: clock,
        nonce: "nonce-aaaaaaaaaaaa0003",
      });

      expect((await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, { method: "POST", headers: firstHeaders, body })).status).toBe(200);
      expect((await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, { method: "POST", headers: secondHeaders, body })).status).toBe(200);

      // Cache is full of unexpired nonces -> third request fails closed with 429.
      const overflow = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, { method: "POST", headers: thirdHeaders, body });
      expect(overflow.status).toBe(429);
      expect(await overflow.json()).toEqual({ ok: false, error: "nonce_cache_full" });

      // First nonce was NOT evicted, so replaying it is still rejected with 401 replay_detected.
      const replayFirst = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, { method: "POST", headers: firstHeaders, body });
      expect(replayFirst.status).toBe(401);
      expect(await replayFirst.json()).toEqual({ ok: false, error: "replay_detected" });

      // Once entries expire, lazy pruning frees capacity for fresh requests.
      clock += 121_000;
      const freshHeaders = buildSignedHeaders({
        key: capKey,
        originBootId: "peer-1",
        topic: "ping",
        body,
        timestampMs: clock,
        nonce: "nonce-aaaaaaaaaaaa0004",
      });
      expect((await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, { method: "POST", headers: freshHeaders, body })).status).toBe(200);
    } finally {
      await closeServer(started.server);
    }
  });

  it("re-derives the signing key when the env secret rotates and clears the cache on resetForTests", async () => {
    let activeSecret = "peer-secret-rotation-a";
    let clock = 1_700_000_000_000;
    const dynamicService = createPeerIpcService({
      localBootId: "receiver-rot",
      env: () => (activeSecret ? { PAPERCLIP_PEER_IPC_SECRET: activeSecret } : {}),
      now: () => clock,
    });
    dynamicService.registerTopicHandler("ping", () => ({ pong: true }));
    const started = await startNodeServer((req, res) => {
      void dynamicService.handleNodeRequest(req, res);
    });
    try {
      const body = Buffer.from(JSON.stringify({ ok: 1 }), "utf8");
      const keyA = resolvePeerIpcKey({ PAPERCLIP_PEER_IPC_SECRET: "peer-secret-rotation-a" })!;
      const keyB = resolvePeerIpcKey({ PAPERCLIP_PEER_IPC_SECRET: "peer-secret-rotation-b" })!;

      expect(dynamicService.isConfigured()).toBe(true);
      const resA = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({
          key: keyA,
          originBootId: "peer-1",
          topic: "ping",
          body,
          timestampMs: clock,
          nonce: "nonce-rotation-000001",
        }),
        body,
      });
      expect(resA.status).toBe(200);

      activeSecret = "peer-secret-rotation-b";
      const staleAfterRotate = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({
          key: keyA,
          originBootId: "peer-1",
          topic: "ping",
          body,
          timestampMs: clock,
          nonce: "nonce-rotation-000002",
        }),
        body,
      });
      expect(staleAfterRotate.status).toBe(401);
      expect(await staleAfterRotate.json()).toEqual({ ok: false, error: "invalid_signature" });

      const resB = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({
          key: keyB,
          originBootId: "peer-1",
          topic: "ping",
          body,
          timestampMs: clock,
          nonce: "nonce-rotation-000003",
        }),
        body,
      });
      expect(resB.status).toBe(200);

      activeSecret = "";
      expect(dynamicService.isConfigured()).toBe(false);
      const unsetRes = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({
          key: keyB,
          originBootId: "peer-1",
          topic: "ping",
          body,
          timestampMs: clock,
          nonce: "nonce-rotation-000004",
        }),
        body,
      });
      expect(unsetRes.status).toBe(503);

      activeSecret = "peer-secret-rotation-b";
      dynamicService.resetForTests();
      dynamicService.registerTopicHandler("ping", () => ({ pong: true }));
      const afterReset = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: buildSignedHeaders({
          key: keyB,
          originBootId: "peer-1",
          topic: "ping",
          body,
          timestampMs: clock,
          nonce: "nonce-rotation-000005",
        }),
        body,
      });
      expect(afterReset.status).toBe(200);
    } finally {
      await closeServer(started.server);
    }
  });
});

const support = await getEmbeddedPostgresTestSupport();
const dbSuite = support.supported ? describe : describe.skip;

dbSuite("peer-ipc multi-process mesh and cross-process run control (embedded Postgres)", () => {
  let db!: Db;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  const activeServers: Server[] = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-peer-ipc-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Peer IPC Co",
      issuePrefix: "PIP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker Agent",
      adapterType: "codex_local",
      status: "running",
    });
  }, 30_000);

  afterEach(async () => {
    while (activeServers.length > 0) {
      await closeServer(activeServers.pop());
    }
    adapterExecutionControls.clear();
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(controllerInstances);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  async function spawnPeer(input: {
    bootId?: string;
    role: "all" | "web" | "worker";
    cohortId?: string | null;
    secret: string;
    timeoutMs?: number;
  }) {
    const bootId = input.bootId ?? randomUUID();
    const peer = createPeerIpcService({
      localBootId: bootId,
      secret: input.secret,
      timeoutMs: input.timeoutMs,
    });
    const started = await startNodeServer((req, res) => {
      void peer.handleNodeRequest(req, res);
    });
    activeServers.push(started.server);
    await peer.registerPeerEndpoint(db, {
      internalUrl: started.origin,
      processRole: input.role,
      cohortId: input.cohortId ?? "cohort-1",
    });
    return { bootId, peer, server: started.server, origin: started.origin };
  }

  function createRunControlForPeer(
    peer: ReturnType<typeof createPeerIpcService>,
    hooks?: { onGetAgentStart?: () => void },
  ) {
    const deps = callbacks(db);
    deps.options.peerIpc = peer;
    deps.options.localBootId = peer.localBootId;
    deps.getRun.mockImplementation(async (runId: string) => {
      const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      return row ?? null;
    });
    deps.getAgent.mockImplementation(async (id: string) => {
      hooks?.onGetAgentStart?.();
      const [row] = await db.select().from(agents).where(eq(agents.id, id));
      return row ?? null;
    });
    deps.setRunStatusFromLive.mockImplementation(async (runId: string, status: string, _from, patch) => {
      const [updated] = await db
        .update(heartbeatRuns)
        .set({
          status,
          finishedAt: patch?.finishedAt ?? new Date(),
          error: patch?.error ?? null,
          errorCode: patch?.errorCode ?? null,
          resultJson: patch?.resultJson,
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, runId))
        .returning();
      return { run: updated ?? null, updated: Boolean(updated) };
    });
    return createHeartbeatRunControl(db, deps);
  }

  it("cancels a live run owned by Peer B (worker) from Peer A (web) in <50ms after persisting durable DB state", async () => {
    const secret = "mesh-shared-secret";
    const peerA = await spawnPeer({ role: "web", secret });
    const peerB = await spawnPeer({ role: "worker", secret });

    // Idle peer endpoint registration must NOT extend lease_expires_at into the future (sleep safety).
    const [peerBRow] = await db
      .select({
        internalUrl: controllerInstances.internalUrl,
        processRole: controllerInstances.processRole,
        cohortId: controllerInstances.cohortId,
        leaseInFuture: sql<boolean>`${controllerInstances.leaseExpiresAt} > now()`,
      })
      .from(controllerInstances)
      .where(eq(controllerInstances.bootId, peerB.bootId));
    expect(peerBRow).toEqual({
      internalUrl: peerB.origin,
      processRole: "worker",
      cohortId: "cohort-1",
      leaseInFuture: false,
    });

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(),
      controllerBootId: peerB.bootId,
    });

    // Peer B holds the live in-memory adapter abort controller + preparation abort handle.
    const liveControl = createAdapterExecutionControl();
    adapterExecutionControls.set(runId, liveControl);
    const prepController = new AbortController();
    const unregisterPrep = registerPreparationAbortController(runId, prepController);

    // Observe the exact DB state visible to Peer B when the "run-control" HTTP nudge arrives.
    let dbCancellationPersistedBeforeNudge = false;
    let abortedAtMs = 0;
    liveControl.controller.signal.addEventListener("abort", () => {
      abortedAtMs = performance.now();
    });

    const unregisterHandler = registerPeerRunControlHandler(db, {
      peerIpc: peerB.peer,
      onLocalRunControl: async () => {
        const [persisted] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        dbCancellationPersistedBeforeNudge = Boolean(
          persisted &&
          (persisted.status === "cancelled" ||
            (persisted.resultJson && "cancellation" in persisted.resultJson)),
        );
      },
    });

    try {
      let agentReadStartedAtMs = 0;
      const runControlA = createRunControlForPeer(peerA.peer, {
        onGetAgentStart: () => {
          agentReadStartedAtMs = performance.now();
        },
      });
      // Note: Peer A's local process does NOT own this run (clear adapterExecutionControls check by
      // letting Peer A see only DB? Wait: both Peer A and Peer B share the same test process Map,
      // so we simulate cross-process isolation by moving liveControl into Peer B's handler scope!).
      adapterExecutionControls.delete(runId);

      // Re-attach liveControl inside Peer B's handler so Peer A sees !control locally,
      // just as two separate OS processes do.
      unregisterHandler();
      const unregisterPeerB = registerPeerRunControlHandler(db, {
        peerIpc: peerB.peer,
        onLocalRunControl: async (message) => {
          let handled = false;
          if (message.action === "cancel" || message.action === "interrupt") {
            liveControl.controller.abort(new Error(message.reason));
            handled = true;
          }
          const [persisted] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          dbCancellationPersistedBeforeNudge = Boolean(
            persisted &&
            (persisted.status === "cancelled" ||
              (persisted.resultJson && "cancellation" in persisted.resultJson)),
          );
          return handled;
        },
      });

      const originalTransaction = db.transaction.bind(db);
      let persistedAtMs = 0;
      const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof db.transaction>) => {
        const result = await originalTransaction(...args);
        if (persistedAtMs === 0) {
          persistedAtMs = performance.now();
        }
        return result;
      }) as typeof db.transaction);

      try {
        const cancelled = await runControlA.cancelRunInternal(runId, "Operator stop from web");
        expect(cancelled?.status).toBe("cancelled");
        expect(liveControl.controller.signal.aborted).toBe(true);
        expect(prepController.signal.aborted).toBe(true);
        expect(dbCancellationPersistedBeforeNudge).toBe(true);
        expect(persistedAtMs).toBeGreaterThan(0);
        expect(abortedAtMs).toBeGreaterThanOrEqual(persistedAtMs);
        expect(agentReadStartedAtMs).toBeGreaterThanOrEqual(abortedAtMs);
        expect(abortedAtMs - persistedAtMs).toBeLessThan(50);
      } finally {
        transactionSpy.mockRestore();
        unregisterPeerB();
      }
    } finally {
      unregisterPrep();
    }
  });

  it("refuses un-persisted cancel nudges (authoritative DB truth) and routes interrupt + steer to the owning peer", async () => {
    const secret = "mesh-steer-secret";
    const peerA = await spawnPeer({ role: "web", secret });
    const peerB = await spawnPeer({ role: "worker", secret });

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      runtimeMode: "native",
      controllerBootId: peerB.bootId,
    });

    const steerSpy = vi.fn(async () => ({ turnId: "turn-42" }));
    const receivedActions: string[] = [];
    const unregister = registerPeerRunControlHandler(db, {
      peerIpc: peerB.peer,
      steerNative: steerSpy,
      onLocalRunControl: (msg) => {
        receivedActions.push(msg.action);
        return false;
      },
    });

    try {
      // Un-persisted cancel nudge must be refused by Peer B because Postgres has no cancellation state.
      const unpersisted = await peerA.peer.sendToPeer<PeerRunControlDeliveryResult>(
        db,
        peerB.bootId,
        PEER_IPC_TOPIC_RUN_CONTROL,
        { action: "cancel", runId, companyId, reason: "rogue nudge" },
      );
      expect(unpersisted.ok).toBe(true);
      if (unpersisted.ok) {
        expect(unpersisted.result).toMatchObject({
          delivered: false,
          ignoredReason: "cancellation_not_persisted",
        });
      }
      expect(receivedActions).toEqual([]);

      // Same-turn steering routes across peers to the owning worker.
      const steered = await steerRunViaPeer(db, {
        runId,
        companyId,
        messageId: "msg-1",
        message: "Please focus on the failing test",
        peerIpc: peerA.peer,
        localBootId: peerA.bootId,
      });
      expect(steered).toEqual({ delivered: true, routedToPeer: true, turnId: "turn-42" });
      expect(steerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          runId,
          correlationId: "msg-1",
          message: "Please focus on the failing test",
        }),
      );

      // Interrupt persists durable state first, then delivers action "interrupt" to Peer B.
      let agentReadStartedAtMs = 0;
      const runControlA = createRunControlForPeer(peerA.peer, {
        onGetAgentStart: () => {
          agentReadStartedAtMs = performance.now();
        },
      });
      // Mark legacy for clean local settlement without remote native session mock.
      await db.update(heartbeatRuns).set({ runtimeMode: "legacy", runtimeModeResolvedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      const interrupted = await runControlA.interruptRunInternal(runId, "Board comment interrupt");
      expect(interrupted?.status).toBe("cancelled");
      expect(receivedActions).toContain("interrupt");
    } finally {
      unregister();
    }
  });

  it("falls back cleanly without throwing when Peer B is dead, invalidates cached peer URL, and enforces SSRF checks on DB rows", async () => {
    const secret = "mesh-fallback-secret";
    const peerA = await spawnPeer({ role: "web", secret });
    const peerB = await spawnPeer({ role: "worker", secret, timeoutMs: 200 });

    // Warm peerA's URL cache with a successful send.
    peerB.peer.registerTopicHandler("ping", () => ({ ok: true }));
    const warm = await peerA.peer.sendToPeer(db, peerB.bootId, "ping", { n: 1 });
    expect(warm.ok).toBe(true);

    // Kill Peer B's HTTP server while its controller_instances row remains live.
    await closeServer(peerB.server);

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(),
      controllerBootId: peerB.bootId,
    });

    // Cancellation from Peer A still succeeds cleanly without throwing when Peer B is dead.
    const runControlA = createRunControlForPeer(peerA.peer);
    const cancelled = await runControlA.cancelRunInternal(runId, "Stop dead peer run");
    expect(cancelled?.status).toBe("cancelled");

    // Restart Peer B on a brand new port and update controller_instances.internal_url.
    // Because the failed send invalidated Peer A's cache, the next send succeeds immediately.
    const restarted = await startNodeServer((req, res) => {
      void peerB.peer.handleNodeRequest(req, res);
    });
    activeServers.push(restarted.server);
    await db
      .update(controllerInstances)
      .set({ internalUrl: restarted.origin })
      .where(eq(controllerInstances.bootId, peerB.bootId));

    const afterRestart = await peerA.peer.sendToPeer(db, peerB.bootId, "ping", { n: 2 });
    expect(afterRestart.ok).toBe(true);

    // Tampered DB internal_url (SSRF to cloud metadata IP) is refused without making a network request.
    peerA.peer.invalidatePeerCache(db, peerB.bootId);
    await db
      .update(controllerInstances)
      .set({ internalUrl: "http://169.254.169.254" })
      .where(eq(controllerInstances.bootId, peerB.bootId));
    const blocked = await peerA.peer.sendToPeer(db, peerB.bootId, "ping", { n: 3 });
    expect(blocked).toMatchObject({ ok: false, bootId: peerB.bootId, reason: "invalid_internal_url" });
  });

  it("broadcasts concurrently with role/cohort filters, skips self/stopped/fenced peers, and enforces timeoutMs", async () => {
    const secret = "mesh-broadcast-secret";
    const peerA = await spawnPeer({ role: "web", cohortId: "c1", secret, timeoutMs: 100 });
    const peerB = await spawnPeer({ role: "worker", cohortId: "c1", secret });
    const peerC = await spawnPeer({ role: "worker", cohortId: "c2", secret });
    const stoppedPeer = await spawnPeer({ role: "worker", cohortId: "c1", secret });
    await db
      .update(controllerInstances)
      .set({ stoppedAt: sql`now()` })
      .where(eq(controllerInstances.bootId, stoppedPeer.bootId));

    const seenB: unknown[] = [];
    const seenC: unknown[] = [];
    peerB.peer.registerTopicHandler("cache-invalidation", (payload) => { seenB.push(payload); });
    peerC.peer.registerTopicHandler("cache-invalidation", (payload) => { seenC.push(payload); });

    // Skip self
    const selfRes = await peerA.peer.sendToPeer(db, peerA.bootId, "cache-invalidation", { k: 1 });
    expect(selfRes).toEqual({ ok: false, bootId: peerA.bootId, reason: "self" });

    // Broadcast filtered to cohort c1 & role worker reaches only peerB (skips peerA, peerC, stoppedPeer).
    const filtered = await peerA.peer.broadcastToPeers(
      db,
      "cache-invalidation",
      { scope: "memberships" },
      { processRole: "worker", cohortId: "c1" },
    );
    expect(filtered.attempted).toBe(1);
    expect(filtered.delivered).toBe(1);
    expect(seenB).toEqual([{ scope: "memberships" }]);
    expect(seenC).toEqual([]);

    // Unfiltered broadcast reaches both live peers B and C concurrently.
    const all = await peerA.peer.broadcastToPeers(db, "cache-invalidation", { scope: "all" });
    expect(all.attempted).toBe(2);
    expect(all.delivered).toBe(2);
    expect(seenC).toEqual([{ scope: "all" }]);

    // Hanging peer times out cleanly within timeoutMs without throwing.
    const hangingServer = await startNodeServer(() => {
      // Intentionally never respond to verify AbortSignal.timeout handling.
    });
    activeServers.push(hangingServer.server);
    const hangingBootId = randomUUID();
    await db.insert(controllerInstances).values({
      bootId: hangingBootId,
      processSpace: "hang-space",
      pid: 9999,
      leaseExpiresAt: sql`now()`,
      internalUrl: hangingServer.origin,
      processRole: "worker",
      cohortId: "c1",
    });
    const started = performance.now();
    const timedOut = await peerA.peer.sendToPeer(db, hangingBootId, "cache-invalidation", { hang: true }, { timeoutMs: 80 });
    expect(timedOut).toMatchObject({ ok: false, bootId: hangingBootId, reason: "timeout" });
    expect(performance.now() - started).toBeLessThan(800);
  });

  it("re-resolves remoteOwnerBootId after cancellation fence when a worker claims a run mid-flight, and enforces bounded peer cache", async () => {
    const secret = "mesh-fence-reresolve-secret";
    let currentLocalBootId: string = randomUUID();
    const peerA = createPeerIpcService({
      localBootId: () => currentLocalBootId,
      secret,
      maxCachedPeers: 2,
    });
    const peerB = await spawnPeer({ role: "worker", cohortId: "c1", secret });
    const peerC = await spawnPeer({ role: "worker", cohortId: "c1", secret });
    const peerD = await spawnPeer({ role: "worker", cohortId: "c1", secret });

    // Bounded peer cache (maxCachedPeers: 2) handles >2 peers cleanly without leaking or breaking discovery.
    peerB.peer.registerTopicHandler("ping", () => ({ peer: "B" }));
    peerC.peer.registerTopicHandler("ping", () => ({ peer: "C" }));
    peerD.peer.registerTopicHandler("ping", () => ({ peer: "D" }));
    expect((await peerA.sendToPeer(db, peerB.bootId, "ping", {})).ok).toBe(true);
    expect((await peerA.sendToPeer(db, peerC.bootId, "ping", {})).ok).toBe(true);
    expect((await peerA.sendToPeer(db, peerD.bootId, "ping", {})).ok).toBe(true);
    // Changing localBootId invalidates peerListCache key cleanly.
    const broadcast1 = await peerA.broadcastToPeers(db, "ping", {});
    expect(broadcast1.delivered).toBe(3);
    currentLocalBootId = peerB.bootId;
    const broadcast2 = await peerA.broadcastToPeers(db, "ping", {});
    expect(broadcast2.delivered).toBe(2);
    currentLocalBootId = randomUUID();

    // Simulate a running run whose controllerBootId was null when cancelRun first read it,
    // and then stamped by Peer B right before the durable fence updated the row.
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      runtimeMode: "legacy",
      runtimeModeResolvedAt: null,
      controllerBootId: null,
    });

    const nudged: string[] = [];
    const unregister = registerPeerRunControlHandler(db, {
      peerIpc: peerB.peer,
      onLocalRunControl: (msg) => {
        nudged.push(`${msg.action}:${msg.runId}`);
        return true;
      },
    });
    try {
      const deps = callbacks(db);
      deps.options.peerIpc = peerA;
      deps.options.localBootId = currentLocalBootId;
      let reads = 0;
      deps.getRun.mockImplementation(async (id: string) => {
        reads += 1;
        const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id));
        if (reads === 1 && row) {
          // Immediately after Peer A's first read (seeing controllerBootId: null),
          // Peer B stamps its controllerBootId on the DB row before the fence commits.
          await db.update(heartbeatRuns).set({ controllerBootId: peerB.bootId }).where(eq(heartbeatRuns.id, id));
        }
        return row ?? null;
      });
      deps.getAgent.mockImplementation(async (id: string) => {
        const [row] = await db.select().from(agents).where(eq(agents.id, id));
        return row ?? null;
      });
      deps.setRunStatusFromLive.mockImplementation(async (id: string, status: string, _from, patch) => {
        const [updated] = await db
          .update(heartbeatRuns)
          .set({ status, finishedAt: patch?.finishedAt ?? new Date(), error: patch?.error ?? null, errorCode: patch?.errorCode ?? null, resultJson: patch?.resultJson, updatedAt: new Date() })
          .where(eq(heartbeatRuns.id, id))
          .returning();
        return { run: updated ?? null, updated: Boolean(updated) };
      });

      const runControlA = createHeartbeatRunControl(db, deps);
      const cancelled = await runControlA.cancelRunInternal(runId, "Stop after mid-flight claim");
      expect(cancelled?.status).toBe("cancelled");
      expect(nudged).toEqual([`cancel:${runId}`]);
    } finally {
      unregister();
    }
  });

  it("routes deliverSteeredMessage across peers with acknowledgement and NativeSessionSteeringError propagation", async () => {
    const secret = "mesh-deliver-steer-secret";
    const peerA = await spawnPeer({ role: "web", secret, timeoutMs: 250 });
    const peerB = await spawnPeer({ role: "worker", secret });

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      runtimeMode: "native",
      controllerBootId: peerB.bootId,
    });

    const onAcknowledged = vi.fn(async () => undefined);
    let mode: "ok" | "unsupported" | "timeout" = "ok";
    const unregister = registerPeerRunControlHandler(db, {
      peerIpc: peerB.peer,
      probeSteeringState: async () => ({ disposition: "available", activeTurnId: "turn-remote-99" }),
      steerNative: async () => {
        if (mode === "unsupported") {
          throw new NativeSessionSteeringError("steering_unsupported", "Unsupported");
        }
        if (mode === "timeout") {
          throw new NativeSessionSteeringError("steering_timeout", "Timed out");
        }
        return { turnId: "turn-remote-99" };
      },
    });

    try {
      // Board steering availability probe routes across peers when the run is owned by Peer B.
      const disposition = await getSteerableSessionDisposition(db, {
        companyId,
        runId,
        peerIpc: peerA.peer,
        localBootId: peerA.bootId,
      });
      expect(disposition).toBe("available");

      const ack = await deliverSteeredMessage(db, {
        companyId,
        runId,
        messageId: randomUUID(),
        message: "Steer across web -> worker",
        identity: null,
        onAcknowledged,
        peerIpc: peerA.peer,
        localBootId: peerA.bootId,
      });
      expect(ack).toEqual({ turnId: "turn-remote-99" });
      await vi.waitFor(() => expect(onAcknowledged).toHaveBeenCalledTimes(1));

      mode = "unsupported";
      let unsupportedErr: unknown;
      try {
        await deliverSteeredMessage(db, {
          companyId,
          runId,
          messageId: randomUUID(),
          message: "Unsupported steer",
          identity: null,
          peerIpc: peerA.peer,
          localBootId: peerA.bootId,
        });
      } catch (err) {
        unsupportedErr = err;
      }
      expect(unsupportedErr).toBeInstanceOf(NativeSessionSteeringError);
      expect((unsupportedErr as NativeSessionSteeringError).code).toBe("steering_unsupported");
      expect(steeringDeliveryIsUncertain(unsupportedErr, true)).toBe(false);

      mode = "timeout";
      let timeoutErr: unknown;
      try {
        await deliverSteeredMessage(db, {
          companyId,
          runId,
          messageId: randomUUID(),
          message: "Timeout steer",
          identity: null,
          peerIpc: peerA.peer,
          localBootId: peerA.bootId,
        });
      } catch (err) {
        timeoutErr = err;
      }
      expect(timeoutErr).toBeInstanceOf(NativeSessionSteeringError);
      expect((timeoutErr as NativeSessionSteeringError).code).toBe("steering_timeout");
      expect(steeringDeliveryIsUncertain(timeoutErr, true)).toBe(true);

      // Transport failure after connection (dropped socket / network_error) MUST remain uncertain
      // so callers do not discard the pending identity when the peer may have accepted steering.
      const dropServer = await startNodeServer((req) => {
        req.socket.destroy();
      });
      activeServers.push(dropServer.server);
      const dropBootId = randomUUID();
      await db.insert(controllerInstances).values({
        bootId: dropBootId,
        processSpace: "drop-space",
        pid: 4242,
        leaseExpiresAt: sql`now()`,
        internalUrl: dropServer.origin,
        processRole: "worker",
        cohortId: "cohort-1",
      });
      await db.update(heartbeatRuns).set({ controllerBootId: dropBootId }).where(eq(heartbeatRuns.id, runId));
      let droppedErr: unknown;
      try {
        await deliverSteeredMessage(db, {
          companyId,
          runId,
          messageId: randomUUID(),
          message: "Dropped connection steer",
          identity: null,
          peerIpc: peerA.peer,
          localBootId: peerA.bootId,
        });
      } catch (err) {
        droppedErr = err;
      }
      expect(droppedErr).toBeInstanceOf(NativeSessionSteeringError);
      expect((droppedErr as NativeSessionSteeringError).code).toBe("steering_timeout");
      expect(steeringDeliveryIsUncertain(droppedErr, true)).toBe(true);

      // Definite pre-handler HTTP rejection (429 nonce_cache_full) MUST NOT look uncertain
      // so callers release the reserved identity instead of stranding future steering.
      const reject429Server = await startNodeServer((_req, res) => {
        res.statusCode = 429;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "nonce_cache_full" }));
      });
      activeServers.push(reject429Server.server);
      const reject429BootId = randomUUID();
      await db.insert(controllerInstances).values({
        bootId: reject429BootId,
        processSpace: "reject429-space",
        pid: 4243,
        leaseExpiresAt: sql`now()`,
        internalUrl: reject429Server.origin,
        processRole: "worker",
        cohortId: "cohort-1",
      });
      await db.update(heartbeatRuns).set({ controllerBootId: reject429BootId }).where(eq(heartbeatRuns.id, runId));
      let rejected429Err: unknown;
      try {
        await deliverSteeredMessage(db, {
          companyId,
          runId,
          messageId: randomUUID(),
          message: "Rejected by full nonce cache",
          identity: null,
          peerIpc: peerA.peer,
          localBootId: peerA.bootId,
        });
      } catch (err) {
        rejected429Err = err;
      }
      expect(rejected429Err).toBeInstanceOf(NativeSessionSteeringError);
      expect((rejected429Err as NativeSessionSteeringError).code).toBe("steering_temporarily_unavailable");
      expect(steeringDeliveryIsUncertain(rejected429Err, true)).toBe(false);

      // Post-handler 500 error MUST remain uncertain (steering_timeout).
      const error500Server = await startNodeServer((_req, res) => {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "handler_failed" }));
      });
      activeServers.push(error500Server.server);
      const error500BootId = randomUUID();
      await db.insert(controllerInstances).values({
        bootId: error500BootId,
        processSpace: "error500-space",
        pid: 4244,
        leaseExpiresAt: sql`now()`,
        internalUrl: error500Server.origin,
        processRole: "worker",
        cohortId: "cohort-1",
      });
      await db.update(heartbeatRuns).set({ controllerBootId: error500BootId }).where(eq(heartbeatRuns.id, runId));
      let err500: unknown;
      try {
        await deliverSteeredMessage(db, {
          companyId,
          runId,
          messageId: randomUUID(),
          message: "Failed inside handler",
          identity: null,
          peerIpc: peerA.peer,
          localBootId: peerA.bootId,
        });
      } catch (err) {
        err500 = err;
      }
      expect(err500).toBeInstanceOf(NativeSessionSteeringError);
      expect((err500 as NativeSessionSteeringError).code).toBe("steering_timeout");
      expect(steeringDeliveryIsUncertain(err500, true)).toBe(true);

      // Definite pre-delivery failure (peer_not_found) stays steering_temporarily_unavailable (not uncertain).
      await db.update(heartbeatRuns).set({ controllerBootId: randomUUID() }).where(eq(heartbeatRuns.id, runId));
      let missingPeerErr: unknown;
      try {
        await deliverSteeredMessage(db, {
          companyId,
          runId,
          messageId: randomUUID(),
          message: "Missing peer steer",
          identity: null,
          peerIpc: peerA.peer,
          localBootId: peerA.bootId,
        });
      } catch (err) {
        missingPeerErr = err;
      }
      expect(missingPeerErr).toBeInstanceOf(NativeSessionSteeringError);
      expect((missingPeerErr as NativeSessionSteeringError).code).toBe("steering_temporarily_unavailable");
      expect(steeringDeliveryIsUncertain(missingPeerErr, true)).toBe(false);
    } finally {
      unregister();
    }
  });

  it("mounts /internal/peer/v1/messages in assembled createApp() before express.json and actorMiddleware", async () => {
    const appSecret = "assembled-app-peer-secret";
    vi.stubEnv("PAPERCLIP_PEER_IPC_SECRET", appSecret);
    resetPeerIpcForTests();
    const storageDir = await mkdtemp(join(tmpdir(), "peer-ipc-app-"));
    const unregister = registerPeerRunControlHandler(db);
    let app: Awaited<ReturnType<typeof createApp>> | null = null;
    let appServer: Server | null = null;
    try {
      app = await createApp(db, {
        uiMode: "none",
        serverPort: 0,
        bindHost: "127.0.0.1",
        allowedHostnames: ["127.0.0.1"],
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authReady: true,
        companyDeletionEnabled: false,
        managedPluginAutoInstall: [],
        storageService: createStorageService(createLocalDiskStorageProvider(storageDir)),
        decisionServiceOptions: { wakeOriginAgent: async () => null },
      });
      await app.locals.bundledPluginsStartup;
      const started = await startNodeServer(app);
      appServer = started.server;

      // Unauthenticated request is rejected at 401 by peer-ipc (not redirected or 403 by privateHostnameGuard/actorMiddleware).
      const unauthRes = await fetch(`${started.origin}${PEER_IPC_MESSAGE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(unauthRes.status).toBe(401);

      // Register the assembled app as worker Peer B and deliver a signed cancel from Peer A.
      const workerBootId = randomUUID();
      await db.insert(controllerInstances).values({
        bootId: workerBootId,
        processSpace: "app-space",
        pid: process.pid,
        leaseExpiresAt: sql`now()`,
        internalUrl: started.origin,
        processRole: "worker",
        cohortId: "app-cohort",
      });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "on_demand",
        runtimeMode: "legacy",
        controllerBootId: workerBootId,
        resultJson: { cancellation: { reason: "assembled stop", expected: false } },
      });
      const liveControl = createAdapterExecutionControl();
      adapterExecutionControls.set(runId, liveControl);

      const peerA = createPeerIpcService({ localBootId: randomUUID(), secret: appSecret });
      // Even while an idle drain is active on the worker (normal API routes return 503),
      // authenticated peer Stop messages bypass idleAdmissionMiddleware and abort the run.
      startTaskDrain({ purpose: "idle", ttlMs: 30_000 });
      try {
        const drainedApiRes = await fetch(`${started.origin}/api/companies`);
        expect(drainedApiRes.status).toBe(503);

        const sent = await peerA.sendToPeer<PeerRunControlDeliveryResult>(
          db,
          workerBootId,
          PEER_IPC_TOPIC_RUN_CONTROL,
          { action: "cancel", runId, companyId, reason: "assembled stop during drain" },
        );
        expect(sent.ok).toBe(true);
        if (sent.ok) {
          expect(sent.result).toMatchObject({ delivered: true, abortedAdapter: true });
        }
        expect(liveControl.controller.signal.aborted).toBe(true);

        // Verify drainHttpRequestWork waits for an in-flight authenticated peer request before shutdown.
        let enteredHandler!: () => void;
        let releaseHandler!: () => void;
        const handlerEntered = new Promise<void>((resolve) => { enteredHandler = resolve; });
        const handlerReleased = new Promise<void>((resolve) => { releaseHandler = resolve; });
        const unregisterSlow = registerPeerTopicHandler("slow-shutdown-check", async () => {
          enteredHandler();
          await handlerReleased;
          return { drained: true };
        });
        try {
          const inFlight = peerA.sendToPeer(db, workerBootId, "slow-shutdown-check", { check: 1 });
          await handlerEntered;
          let shutdownDrained = false;
          const drainPromise = drainHttpRequestWork(app, AbortSignal.timeout(5_000)).then(() => {
            shutdownDrained = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 25));
          expect(shutdownDrained).toBe(false);
          releaseHandler();
          const slowResult = await inFlight;
          expect(slowResult.ok).toBe(true);
          await drainPromise;
          expect(shutdownDrained).toBe(true);
        } finally {
          releaseHandler?.();
          unregisterSlow();
        }
      } finally {
        stopTaskDrain();
      }
    } finally {
      stopTaskDrain();
      unregister();
      resetPeerIpcForTests();
      vi.unstubAllEnvs();
      await app?.locals.paperclipShutdown?.();
      await closeServer(appServer);
      await rm(storageDir, { recursive: true, force: true });
    }
  }, 60_000);
});
