import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
} from "node:crypto";
import nodeFs, {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import { RunnerLaunchPreparationStore } from "../live/runner-launch-preparation-store.js";
import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  runnerProviderLaunchRequirements,
} from "../live/runner-provider-launch.js";
import { validatePrpEvent } from "../protocol/replay-contract.js";
import {
  DurablePrpControlPlane,
  type DurablePrpCheckpoint,
} from "./durable-prp-control-plane.js";
import type { DurableRecoveryIdentity } from "./prp-transport-types.js";
import {
  atomicPrivateWriteAsync,
  syncParentDirectoryAsync,
} from "./staged-private-write.js";

const expectedRunnerVersion = "0.3.0";
const expectedRunnerDigest = `sha256:${"a".repeat(64)}`;

function makeIdentity(index: number): DurableRecoveryIdentity {
  const suffix = String(index).padStart(12, "0");
  return {
    runnerInstanceId: `runner-perf-${index}`,
    environmentLeaseId: `lease-perf-${index}`,
    runId: `00000000-0000-4000-8000-${suffix}`,
    normalizedSessionId: `session-perf-${index}`,
    turnId: `turn-perf-${index}`,
    itemId: `item-perf-${index}`,
  };
}

function makeLaunchPreparation(identity: DurableRecoveryIdentity) {
  const requirements = runnerProviderLaunchRequirements(
    { provider: "codex" },
    identity,
    { model: "selected" },
    null,
    "Core instructions",
  );
  return {
    requirements,
    prepared: {
      configurationId: identity.runId,
      requirementsDigest: runnerLaunchRequirementsDigest(requirements),
      provider: createRunnerProviderLaunch(requirements, {
        options: { codexArgs: [] },
        root: "/guest/state",
        cwd: "/guest/work",
        codexHome: "/guest/.codex",
        codexCommand: "/guest/codex",
        providerNodeCommand: "",
        opencodeProxyPath: "",
        acpxSidecarPath: "",
      }),
    },
  };
}

function domainDigest(domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHash("sha256")
    .update(domain)
    .update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function domainHmac(
  key: Buffer,
  domain: string,
  parts: readonly Buffer[],
): Buffer {
  const digest = createHmac("sha256", key)
    .update(domain)
    .update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function credentialMaterial(token: string): {
  credentialId: string;
  authKey: Buffer;
} {
  const bytes = Buffer.from(token);
  const authKey = domainDigest("paperclip-runner-auth-key-v1", [bytes]);
  return {
    credentialId: `sha256:${domainDigest("paperclip-runner-credential-id-v1", [bytes]).toString("hex")}`,
    authKey,
  };
}

class ServerFrameReader {
  #buffer = Buffer.alloc(0);
  #frames: Array<Record<string, unknown> | null> = [];
  #waiters: Array<(value: Record<string, unknown> | null) => void> = [];

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#drain();
    });
    socket.once("close", () => this.#publish(null));
  }

  next(timeoutMs: number | null = 2_000): Promise<Record<string, unknown> | null> {
    const queued = this.#frames.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolveFrame, rejectFrame) => {
      const timer = timeoutMs === null ? undefined : setTimeout(
        () => rejectFrame(new Error("Server WebSocket frame timed out.")),
        timeoutMs,
      );
      this.#waiters.push((value) => {
        clearTimeout(timer);
        resolveFrame(value);
      });
    });
  }

  #publish(value: Record<string, unknown> | null): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(value);
    else this.#frames.push(value);
  }

  #drain(): void {
    while (this.#buffer.length >= 2) {
      let length = this.#buffer[1]! & 0x7f;
      let cursor = 2;
      if (length === 126) {
        if (this.#buffer.length < 4) return;
        length = this.#buffer.readUInt16BE(2);
        cursor = 4;
      } else if (length === 127) {
        if (this.#buffer.length < 10) return;
        length = Number(this.#buffer.readBigUInt64BE(2));
        cursor = 10;
      }
      if (this.#buffer.length < cursor + length) return;
      const payload = this.#buffer.subarray(cursor, cursor + length);
      this.#buffer = this.#buffer.subarray(cursor + length);
      this.#publish(
        JSON.parse(payload.toString("utf8")) as Record<string, unknown>,
      );
    }
  }
}

async function upgradeSocket(url: string): Promise<{
  socket: Socket;
  reader: ServerFrameReader;
}> {
  const parsed = new URL(url);
  const socket = await new Promise<Socket>((resolveSocket, rejectSocket) => {
    const candidate = connect(Number(parsed.port), parsed.hostname);
    let response = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      response = Buffer.concat([response, chunk]);
      const boundary = response.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      candidate.off("data", onData);
      const status = Number(
        response.toString("utf8").match(/^HTTP\/1\.1 (\d{3})/)?.[1],
      );
      if (status !== 101) {
        candidate.destroy();
        rejectSocket(new Error(`WebSocket upgrade returned ${String(status)}`));
      } else {
        resolveSocket(candidate);
      }
    };
    candidate.once("error", rejectSocket);
    candidate.once("connect", () => {
      candidate.write(
        [
          `GET ${parsed.pathname} HTTP/1.1`,
          `Host: ${parsed.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "\r\n",
        ].join("\r\n"),
      );
    });
    candidate.on("data", onData);
  });
  return { socket, reader: new ServerFrameReader(socket) };
}

function sendMaskedJson(socket: Socket, value: unknown): void {
  const payload = Buffer.from(JSON.stringify(value));
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const header: number[] = [0x81];
  if (payload.length <= 125) {
    header.push(0x80 | payload.length);
  } else if (payload.length <= 0xffff) {
    header.push(0x80 | 126, payload.length >>> 8, payload.length & 0xff);
  } else {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(payload.length));
    header.push(0x80 | 127, ...length);
  }
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) {
    masked[index] = masked[index]! ^ mask[index % mask.length]!;
  }
  socket.write(Buffer.concat([Buffer.from(header), mask, masked]));
}

interface AuthenticatedClient {
  socket: Socket;
  reader: ServerFrameReader;
  authKey: Buffer;
  sessionId: string;
  sendCounter: bigint;
  receiveCounter: bigint;
  leaseToken: string | null;
}

function secureNonce(prefix: "P3C1" | "P3S1", counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.write(prefix, 0, "ascii");
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

function secureAad(
  client: AuthenticatedClient,
  direction: "client_to_core" | "core_to_client",
  counter: bigint,
): Buffer {
  return Buffer.from(
    `paperclip.runner.secure-frame.v1\0${client.sessionId}\0${direction}\0${counter}`,
  );
}

function sendSecure(
  client: AuthenticatedClient,
  value: Record<string, unknown>,
): void {
  const binding = Buffer.from(client.sessionId.slice("sha256:".length), "hex");
  const key = domainHmac(
    client.authKey,
    "paperclip-runner-client-to-core-key-v1",
    [binding],
  );
  const counter = client.sendCounter;
  const cipher = createCipheriv(
    "aes-256-gcm",
    key,
    secureNonce("P3C1", counter),
  );
  cipher.setAAD(secureAad(client, "client_to_core", counter));
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(value))),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  sendMaskedJson(client.socket, {
    schema: "paperclip.runner.secure-frame.v1",
    counter: Number(counter),
    ciphertext: encrypted.toString("hex"),
  });
  client.sendCounter += 1n;
}

async function receiveSecure(
  client: AuthenticatedClient,
  frameTimeoutMs: number | null = 2_000,
): Promise<Record<string, unknown> | null> {
  const frame = await client.reader.next(frameTimeoutMs);
  if (frame === null) return null;
  const counter = BigInt(frame.counter as number);
  expect(counter).toBe(client.receiveCounter);
  const binding = Buffer.from(client.sessionId.slice("sha256:".length), "hex");
  const key = domainHmac(
    client.authKey,
    "paperclip-runner-core-to-client-key-v1",
    [binding],
  );
  const sealed = Buffer.from(String(frame.ciphertext), "hex");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    secureNonce("P3S1", counter),
  );
  decipher.setAAD(secureAad(client, "core_to_client", counter));
  decipher.setAuthTag(sealed.subarray(-16));
  const value = JSON.parse(
    Buffer.concat([
      decipher.update(sealed.subarray(0, -16)),
      decipher.final(),
    ]).toString("utf8"),
  ) as Record<string, unknown>;
  client.receiveCounter += 1n;
  return value;
}

async function authenticate(
  controlPlane: DurablePrpControlPlane,
  token: string,
  selectedIdentity: DurableRecoveryIdentity,
): Promise<AuthenticatedClient> {
  const { socket, reader } = await upgradeSocket(controlPlane.connectUrl);
  const material = credentialMaterial(token);
  const hello = {
    protocol: "paperclip.runner",
    version: 1,
    kind: "auth_hello",
    payload: {
      credentialId: material.credentialId,
      clientNonce: "client-nonce-test",
      protocolMin: 1,
      protocolMax: 1,
      warmTransitionVersion: 1,
      recoveryCursorVersion: 1,
      resume: { ackedSourceSeq: 0, nextSourceEventSeq: 1 },
      ...selectedIdentity,
      runnerVersion: expectedRunnerVersion,
      runnerDigest: expectedRunnerDigest,
    },
  };
  sendMaskedJson(socket, hello);
  const challenge = await reader.next();
  if (challenge === null) throw new Error("Unexpected close during auth");
  const challengePayload = challenge.payload as Record<string, unknown>;
  const serverProof = challengePayload.serverProof as string;
  const canonicalPayload = { ...challengePayload };
  delete canonicalPayload.serverProof;
  const canonicalChallenge = canonicalJson(canonicalPayload);
  const clientProof = domainHmac(
    material.authKey,
    "paperclip-runner-client-proof-v1",
    [Buffer.from(canonicalChallenge), Buffer.from(serverProof)],
  ).toString("hex");
  sendMaskedJson(socket, {
    protocol: "paperclip.runner",
    version: challengePayload.selectedVersion,
    kind: "auth_response",
    payload: {
      credentialId: material.credentialId,
      clientNonce: challengePayload.clientNonce,
      serverNonce: challengePayload.serverNonce,
      clientProof,
    },
  });
  const binding = domainDigest("paperclip-runner-session-binding-v1", [
    Buffer.from(canonicalChallenge),
    Buffer.from(serverProof),
    Buffer.from(clientProof),
  ]);
  const client: AuthenticatedClient = {
    socket,
    reader,
    authKey: material.authKey,
    sessionId: `sha256:${binding.toString("hex")}`,
    sendCounter: 0n,
    receiveCounter: 0n,
    leaseToken: null,
  };
  const welcome = await receiveSecure(client);
  if (welcome === null) throw new Error("Unexpected close before welcome");
  expect(welcome.kind).toBe("welcome");
  const leaseToken = (welcome.payload as Record<string, unknown>).connectionLeaseToken;
  client.leaseToken = typeof leaseToken === "string" ? leaseToken : null;
  return client;
}

function makeStreamingEvent(
  selectedIdentity: DurableRecoveryIdentity,
  sourceSeq: number,
): Record<string, unknown> {
  const payload = {
    sourceSeq,
    sourceEventId: `stream-event-${selectedIdentity.runId}-${sourceSeq}`,
    sourceInstanceId: selectedIdentity.runnerInstanceId,
    sourceKind: "runner",
    runId: selectedIdentity.runId,
    normalizedSessionId: selectedIdentity.normalizedSessionId,
    turnId: selectedIdentity.turnId,
    itemId: selectedIdentity.itemId,
    eventType: "item.delta",
    schema: "paperclip.prp.event.v1",
    schemaVersion: 1,
    priority: 2,
    emittedAt: "2026-08-25T18:00:00.000Z",
    payload: { delta: "chunk" },
  };
  expect(validatePrpEvent(payload)).toMatchObject({ ok: true });
  return {
    protocol: "paperclip.runner",
    version: 1,
    kind: "event",
    runnerInstanceId: selectedIdentity.runnerInstanceId,
    environmentLeaseId: selectedIdentity.environmentLeaseId,
    runId: selectedIdentity.runId,
    normalizedSessionId: selectedIdentity.normalizedSessionId,
    turnId: selectedIdentity.turnId,
    itemId: selectedIdentity.itemId,
    payload,
  };
}

describe("async fsync performance", () => {
  it("atomicPrivateWriteAsync and syncParentDirectoryAsync perform zero fsyncSync calls", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-private-write-"));
    const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
    syncBuiltinESMExports();
    try {
      const target = resolve(root, "state.json");
      await atomicPrivateWriteAsync(target, JSON.stringify({ ok: true }));
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ ok: true });
      if (process.platform !== "win32") {
        expect(statSync(target).mode & 0o777).toBe(0o600);
      }
      await syncParentDirectoryAsync(target);
      expect(fsyncSpy).not.toHaveBeenCalled();
    } finally {
      fsyncSpy.mockRestore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("RunnerLaunchPreparationStore.saveAsync writes atomically with zero fsyncSync calls", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-prep-store-"));
    const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
    syncBuiltinESMExports();
    try {
      const store = new RunnerLaunchPreparationStore(root);
      const id = makeIdentity(1);
      const prep = makeLaunchPreparation(id);
      await store.saveAsync(prep.requirements, prep.prepared, id);
      expect(fsyncSpy).not.toHaveBeenCalled();
      expect(store.load(id)).toEqual(prep);
      if (process.platform !== "win32") {
        expect(statSync(resolve(root, "launch-preparation.json")).mode & 0o777).toBe(0o600);
      }
      await expect(
        store.saveAsync(
          prep.requirements,
          { ...prep.prepared, configurationId: "conflict" },
          id,
        ),
      ).rejects.toThrow("runner_prepared_launch_recovery_changed");
      await store.saveAsync(
        prep.requirements,
        { ...prep.prepared, configurationId: "replaced" },
        id,
        { replaceExisting: true },
      );
      expect(store.load(id)?.prepared.configurationId).toBe("replaced");
      expect(fsyncSpy).not.toHaveBeenCalled();
    } finally {
      fsyncSpy.mockRestore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("DurableCoreStore.commitEvent syncs parent directory asynchronously without fsyncSync and absorbs concurrent saves", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-commit-event-"));
    const id = makeIdentity(2);
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity: id,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const http = createServer((_req, res) => res.end("ok"));
    let releaseDirSync!: () => void;
    const dirSyncBarrier = new Promise<void>((r) => {
      releaseDirSync = r;
    });
    let dirSyncEntered!: () => void;
    const dirSyncWaiting = new Promise<void>((r) => {
      dirSyncEntered = r;
    });
    const originalOpen = fsPromises.open;
    const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === root) {
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => {
          dirSyncEntered();
          await dirSyncBarrier;
          await origSync();
        };
      }
      return handle;
    });
    let client: AuthenticatedClient | null = null;
    try {
      await core.start();
      await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
      client = await authenticate(core, core.issueBootstrapTicket(), id);
      const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
      syncBuiltinESMExports();
      try {
        sendSecure(client, makeStreamingEvent(id, 1));
        await dirSyncWaiting;
        const address = http.address() as { port: number };
        expect(await (await fetch(`http://127.0.0.1:${address.port}`)).text()).toBe("ok");
        expect(fsyncSpy).not.toHaveBeenCalled();
        expect(core.store.state.ackedSourceSeq).toBe(0);
        releaseDirSync();
        const ack = await receiveSecure(client);
        expect(ack).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
        expect(core.store.state.ackedSourceSeq).toBe(1);
        expect(fsyncSpy).not.toHaveBeenCalled();
      } finally {
        fsyncSpy.mockRestore();
        syncBuiltinESMExports();
      }
    } finally {
      releaseDirSync();
      openSpy.mockRestore();
      client?.socket.destroy();
      http.close();
      await core.stop();
      await core.drainPendingConnectionProcessing();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("absorbs concurrent save() during syncParentDirectoryAsync and fails closed on dir sync error", async () => {
    for (const failDirSync of [false, true]) {
      const root = mkdtempSync(resolve(tmpdir(), `async-commit-race-${failDirSync ? "err" : "save"}-`));
      const id = makeIdentity(failDirSync ? 5 : 4);
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity: id,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      let releaseDirSync!: () => void;
      const dirSyncBarrier = new Promise<void>((r) => {
        releaseDirSync = r;
      });
      let dirSyncEntered!: () => void;
      const dirSyncWaiting = new Promise<void>((r) => {
        dirSyncEntered = r;
      });
      let intercepted = false;
      const originalOpen = fsPromises.open;
      const openSpy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (!intercepted && String(args[0]) === root) {
          intercepted = true;
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            dirSyncEntered();
            await dirSyncBarrier;
            if (failDirSync) throw new Error("simulated_dir_sync_error");
            await origSync();
          };
        }
        return handle;
      });
      let client: AuthenticatedClient | null = null;
      try {
        await core.start();
        client = await authenticate(core, core.issueBootstrapTicket(), id);
        sendSecure(client, makeStreamingEvent(id, 1));
        await dirSyncWaiting;
        if (!failDirSync) {
          core.queueCommand("session.snapshot", {}, "cmd_during_dir_sync");
          expect(core.store.state.ackedSourceSeq).toBe(1);
          expect(core.store.state.commands.some((c) => c.commandId === "cmd_during_dir_sync")).toBe(true);
        }
        releaseDirSync();
        if (failDirSync) {
          expect(await receiveSecure(client)).toBeNull();
          expect(() => core.queueCommand("session.snapshot", {})).toThrow("indeterminate");
        } else {
          const ack = await receiveSecure(client);
          expect(ack).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
          expect(core.store.state.ackedSourceSeq).toBe(1);
        }
      } finally {
        releaseDirSync();
        openSpy.mockRestore();
        client?.socket.destroy();
        await core.stop();
        await core.drainPendingConnectionProcessing();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("externalPersistence: true startup performs zero fsyncSync calls and fails closed on reopen", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "async-external-startup-"));
    const id = makeIdentity(3);
    const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
    syncBuiltinESMExports();
    let checkpoints: DurablePrpCheckpoint[] = [];
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity: id,
      expectedRunnerVersion,
      expectedRunnerDigest,
      externalPersistence: true,
    });
    try {
      const prep = makeLaunchPreparation(id);
      core.persistPreparedLaunchConfiguration(id, prep.prepared.configurationId);
      core.persistRunAttachTemplate({ provider: prep.prepared.provider });
      core.queueCommand("run.prepare", { provider: prep.prepared.provider });
      core.queueCommand("session.open", { reuse: "same_session" });
      core.setCheckpointPersistence(async (checkpoint) => {
        checkpoints.push(checkpoint);
      });
      await core.flushCheckpoint();
      expect(fsyncSpy).not.toHaveBeenCalled();
      expect(checkpoints).toHaveLength(1);
      const marker = JSON.parse(readFileSync(core.store.path, "utf8")) as {
        schema: string;
        identity: DurableRecoveryIdentity;
      };
      expect(marker.schema).toBe("paperclip.runner.external-control-plane-state.v1");
      expect(marker.identity).toEqual(id);
      expect(() => new DurablePrpControlPlane({
        stateDirectory: root,
        identity: id,
        expectedRunnerVersion,
        expectedRunnerDigest,
        externalPersistence: true,
      })).toThrow("Restore the external checkpoint before opening this controller.");
    } finally {
      fsyncSpy.mockRestore();
      syncBuiltinESMExports();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("eliminates synchronous fsyncSync calls across 30 concurrent sessions", async () => {
    const roots: string[] = [];
    const runBatch = async (asyncMode: boolean) => {
      const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync");
      syncBuiltinESMExports();
      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      const planes: DurablePrpControlPlane[] = [];
      const clients: AuthenticatedClient[] = [];
      try {
        const started = performance.now();
        await Promise.all(
          Array.from({ length: 30 }, async (_, idx) => {
            const root = mkdtempSync(resolve(tmpdir(), `async-batch-${asyncMode ? "async" : "sync"}-${idx}-`));
            roots.push(root);
            const id = makeIdentity(100 + idx);
            const prep = makeLaunchPreparation(id);
            const core = new DurablePrpControlPlane({
              stateDirectory: root,
              identity: id,
              expectedRunnerVersion,
              expectedRunnerDigest,
              externalPersistence: asyncMode,
            });
            planes.push(core);
            const store = new RunnerLaunchPreparationStore(root);
            if (asyncMode) {
              await store.saveAsync(prep.requirements, prep.prepared, id);
            } else {
              store.save(prep.requirements, prep.prepared, id);
            }
            core.persistPreparedLaunchConfiguration(id, prep.prepared.configurationId);
            core.persistRunAttachTemplate({ provider: prep.prepared.provider });
            core.queueCommand("run.prepare", { provider: prep.prepared.provider });
            core.queueCommand("session.open", { reuse: "same_session" });
            core.setCheckpointPersistence(async () => {});
            await core.start();
            const ticket = core.issueBootstrapTicket();
            await core.flushCheckpoint();
            const client = await authenticate(core, ticket, id);
            clients.push(client);
            sendSecure(client, makeStreamingEvent(id, 1));
            const ack = await receiveSecure(client);
            expect(ack).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
          }),
        );
        const durationMs = performance.now() - started;
        histogram.disable();
        return {
          fsyncSyncCalls: fsyncSpy.mock.calls.length,
          p99DelayMs: histogram.percentile(99) / 1e6,
          maxDelayMs: histogram.max / 1e6,
          durationMs,
        };
      } finally {
        fsyncSpy.mockRestore();
        syncBuiltinESMExports();
        for (const client of clients) client.socket.destroy();
        await Promise.all(planes.map(async (core) => {
          await core.stop();
          await core.drainPendingConnectionProcessing();
        }));
      }
    };

    try {
      const legacy = await runBatch(false);
      const optimized = await runBatch(true);
      console.info(JSON.stringify({ benchmark: "30_sessions_async_fsync", legacy, optimized }));
      expect(legacy.fsyncSyncCalls).toBeGreaterThanOrEqual(300);
      expect(optimized.fsyncSyncCalls).toBe(0);
      expect(optimized.maxDelayMs).toBeLessThanOrEqual(legacy.maxDelayMs + 50);
    } finally {
      for (const root of roots) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
