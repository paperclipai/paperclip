import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
} from "node:crypto";
import { connect, type Socket } from "node:net";

import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  runnerProviderLaunchRequirements,
} from "../../live/runner-provider-launch.js";
import { validatePrpEvent } from "../../protocol/replay-contract.js";
import type { DurablePrpControlPlane } from "../durable-prp-control-plane.js";
import type { DurableRecoveryIdentity } from "../prp-transport-types.js";

export const TEST_RUNNER_VERSION = "0.3.0";
export const TEST_RUNNER_DIGEST = `sha256:${"a".repeat(64)}`;

export function makeTestIdentity(index: number): DurableRecoveryIdentity {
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

export function makeTestLaunchPreparation(identity: DurableRecoveryIdentity) {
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

export function credentialMaterial(token: string): {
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

export class ServerFrameReader {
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

export async function upgradeSocket(url: string): Promise<{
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

export function sendMaskedJson(socket: Socket, value: unknown): void {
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

export interface AuthenticatedClient {
  socket: Socket;
  reader: ServerFrameReader;
  authKey: Buffer;
  sessionId: string;
  sendCounter: bigint;
  receiveCounter: bigint;
  leaseToken: string | null;
  welcome: Record<string, unknown>;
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

export function sendSecure(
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

export async function receiveSecure(
  client: AuthenticatedClient,
  frameTimeoutMs: number | null = 2_000,
): Promise<Record<string, unknown> | null> {
  const frame = await client.reader.next(frameTimeoutMs);
  if (frame === null) return null;
  const counter = BigInt(frame.counter as number);
  if (counter !== client.receiveCounter) {
    throw new Error(
      `Unexpected secure frame counter ${counter.toString()} !== ${client.receiveCounter.toString()}`,
    );
  }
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

export async function authenticatePrpClient(
  controlPlane: DurablePrpControlPlane,
  token: string,
  selectedIdentity: DurableRecoveryIdentity,
  runnerVersion = TEST_RUNNER_VERSION,
  runnerDigest = TEST_RUNNER_DIGEST,
): Promise<AuthenticatedClient> {
  const { socket, reader } = await upgradeSocket(controlPlane.connectUrl);
  const material = credentialMaterial(token);
  sendMaskedJson(socket, {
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
      runnerVersion,
      runnerDigest,
    },
  });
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
    welcome: {},
  };
  const welcome = await receiveSecure(client);
  if (welcome === null) throw new Error("Unexpected close before welcome");
  if (welcome.kind !== "welcome") {
    throw new Error(`Expected welcome frame, received ${String(welcome.kind)}`);
  }
  client.welcome = welcome;
  const leaseToken = (welcome.payload as Record<string, unknown>).connectionLeaseToken;
  client.leaseToken = typeof leaseToken === "string" ? leaseToken : null;
  return client;
}

export function makeStreamingEvent(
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
  const validation = validatePrpEvent(payload);
  if (!validation.ok) {
    throw new Error(`Invalid test PRP event: ${JSON.stringify(validation)}`);
  }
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
