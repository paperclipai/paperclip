import { createCipheriv, createDecipheriv, createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { digestPaperclipSemanticContent } from "../semantic-tools/receipts.js";
import {
  DurablePrpControlPlane,
  type DurablePrpCheckpoint,
  type PrpWireConnection,
} from "./durable-prp-control-plane.js";
import type { DurableRecoveryIdentity } from "./prp-transport-types.js";

const expectedRunnerVersion = "0.0.0-burst-test";
const expectedRunnerDigest = `sha256:${"b".repeat(64)}`;
const identity: DurableRecoveryIdentity = {
  runnerInstanceId: "runner-burst-1",
  environmentLeaseId: "lease-burst-1",
  runId: "run-burst-1",
  normalizedSessionId: "session-burst-1",
  turnId: "turn-burst-1",
  itemId: "item-burst-1",
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function domainDigest(domain: string, parts: Buffer[]): Buffer {
  const hash = createHash("sha256");
  hash.update(domain);
  hash.update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    hash.update(length);
    hash.update(part);
  }
  return hash.digest();
}

function domainHmac(key: Buffer, domain: string, parts: Buffer[]): Buffer {
  const hmac = createHmac("sha256", key);
  hmac.update(domain);
  hmac.update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    hmac.update(length);
    hmac.update(part);
  }
  return hmac.digest();
}

function secureNonce(prefix: "P3C1" | "P3S1", counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.write(prefix, 0, "ascii");
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

class InMemoryPrpPeer {
  readonly sentToClient: Record<string, unknown>[] = [];
  readonly decryptedFromServer: Record<string, unknown>[] = [];
  #onJson: ((value: unknown) => void) | null = null;
  #onClose: (() => void)[] = [];
  #sendKey: Buffer | null = null;
  #receiveKey: Buffer | null = null;
  #sessionId = "";
  #sendCounter = 0n;
  #receiveCounter = 0n;
  #closed = false;
  #waiters: Array<() => void> = [];

  readonly wire: PrpWireConnection = {
    sendJson: (value: unknown) => {
      const record = value as Record<string, unknown>;
      this.sentToClient.push(record);
      if (this.#receiveKey && record.schema === "paperclip.runner.secure-frame.v1") {
        const counter = BigInt(record.counter as number);
        const nonce = secureNonce("P3S1", counter);
        const aad = Buffer.from(`paperclip.runner.secure-frame.v1\0${this.#sessionId}\0core_to_client\0${counter}`);
        const raw = Buffer.from(record.ciphertext as string, "hex");
        const decipher = createDecipheriv("aes-256-gcm", this.#receiveKey, nonce);
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        const plain = Buffer.concat([
          decipher.update(raw.subarray(0, raw.length - 16)),
          decipher.final(),
        ]);
        this.#receiveCounter += 1n;
        this.decryptedFromServer.push(JSON.parse(plain.toString("utf8")) as Record<string, unknown>);
      }
      for (const wake of this.#waiters.splice(0)) wake();
    },
    close: () => {
      this.#closed = true;
      for (const listener of this.#onClose.splice(0)) listener();
      for (const wake of this.#waiters.splice(0)) wake();
    },
    onJson: (listener) => {
      this.#onJson = listener;
    },
    onClose: (listener) => {
      this.#onClose.push(() => listener({ code: 1000, message: "closed" }));
    },
  };

  get isClosed(): boolean {
    return this.#closed;
  }

  async nextServerFrame(fromIndex: number): Promise<Record<string, unknown>> {
    while (this.sentToClient.length <= fromIndex) {
      if (this.#closed) throw new Error(`peer closed while waiting for server frame ${fromIndex} (received ${this.sentToClient.length})`);
      await new Promise<void>(resolve => this.#waiters.push(resolve));
    }
    return this.sentToClient[fromIndex]!;
  }

  async nextDecryptedFrame(fromIndex: number): Promise<Record<string, unknown>> {
    while (this.decryptedFromServer.length <= fromIndex) {
      if (this.#closed) throw new Error(`peer closed while waiting for decrypted frame ${fromIndex} (sent=${JSON.stringify(this.sentToClient)})`);
      await new Promise<void>(resolve => this.#waiters.push(resolve));
    }
    return this.decryptedFromServer[fromIndex]!;
  }

  async authenticate(core: DurablePrpControlPlane, token: string): Promise<void> {
    core.attachWireConnection(this.wire);
    const tokenBytes = Buffer.from(token, "utf8");
    const credentialId = `sha256:${domainDigest("paperclip-runner-credential-id-v1", [tokenBytes]).toString("hex")}`;
    const authKey = domainDigest("paperclip-runner-auth-key-v1", [tokenBytes]);
    this.#onJson!({
      protocol: "paperclip.runner",
      version: 1,
      kind: "auth_hello",
      payload: {
        credentialId,
        ...identity,
        clientNonce: "client-nonce-1",
        runnerVersion: expectedRunnerVersion,
        runnerDigest: expectedRunnerDigest,
        protocolMin: 1,
        protocolMax: 1,
        warmTransitionVersion: 1,
        recoveryCursorVersion: 1,
        resume: { ackedSourceSeq: 0, nextSourceEventSeq: 1 },
      },
    });
    const challenge = await this.nextServerFrame(0);
    const challengePayload = challenge.payload as Record<string, unknown>;
    const serverProof = challengePayload.serverProof as string;
    const canonicalPayload = { ...challengePayload };
    delete canonicalPayload.serverProof;
    const canonicalChallenge = canonicalJson(canonicalPayload);
    const clientProof = domainHmac(authKey, "paperclip-runner-client-proof-v1", [
      Buffer.from(canonicalChallenge),
      Buffer.from(serverProof),
    ]).toString("hex");
    const binding = domainDigest("paperclip-runner-session-binding-v1", [
      Buffer.from(canonicalChallenge),
      Buffer.from(serverProof),
      Buffer.from(clientProof),
    ]);
    this.#sessionId = `sha256:${binding.toString("hex")}`;
    this.#sendKey = domainHmac(authKey, "paperclip-runner-client-to-core-key-v1", [binding]);
    this.#receiveKey = domainHmac(authKey, "paperclip-runner-core-to-client-key-v1", [binding]);
    this.#onJson!({
      protocol: "paperclip.runner",
      version: 1,
      kind: "auth_response",
      payload: {
        credentialId,
        clientNonce: challengePayload.clientNonce,
        serverNonce: challengePayload.serverNonce,
        clientProof,
      },
    });
    const welcome = await this.nextDecryptedFrame(0);
    expect(welcome.kind).toBe("welcome");
  }

  deliverSecureBurst(envelopes: Record<string, unknown>[]): void {
    const encrypted = envelopes.map((envelope) => {
      const counter = this.#sendCounter;
      this.#sendCounter += 1n;
      const nonce = secureNonce("P3C1", counter);
      const aad = Buffer.from(`paperclip.runner.secure-frame.v1\0${this.#sessionId}\0client_to_core\0${counter}`);
      const cipher = createCipheriv("aes-256-gcm", this.#sendKey!, nonce);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([
        cipher.update(Buffer.from(JSON.stringify(envelope), "utf8")),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return {
        schema: "paperclip.runner.secure-frame.v1",
        counter: Number(counter),
        ciphertext: ciphertext.toString("hex"),
      };
    });
    for (const frame of encrypted) {
      this.#onJson!(frame);
    }
  }
}

function p0Event(sourceSeq: number, eventType: string, payload: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "paperclip.runner",
    version: 1,
    kind: "event",
    ...identity,
    payload: {
      schema: "paperclip.prp.event.v1",
      schemaVersion: 1,
      sourceSeq,
      sourceEventId: `evt_${sourceSeq}_${eventType}`,
      sourceInstanceId: identity.runnerInstanceId,
      sourceKind: "runner",
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      turnId: identity.turnId,
      itemId: identity.itemId,
      eventType,
      priority: 0,
      emittedAt: "2026-08-25T18:00:00.000Z",
      payload,
    },
  };
}

describe("DurablePrpControlPlane inbound event burst coalescing", () => {
  it("coalesces warm run.attach notices before wait_for_old_authority_outbox_ack so the full exchange takes 2 flushes instead of 4", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-burst-attach-real-"));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const persisted: DurablePrpCheckpoint[] = [];
    core.setCheckpointPersistence(async checkpoint => {
      persisted.push(checkpoint);
    });
    const peer = new InMemoryPrpPeer();
    try {
      await peer.authenticate(core, core.issueBootstrapTicket());
      const nextIdentity: DurableRecoveryIdentity = {
        ...identity,
        runId: "run-burst-2",
        turnId: "turn-burst-2",
        itemId: "item-burst-2",
      };
      const attachCmd = core.queueCommand("run.attach", {
        provider: { provider: "codex" },
        paperclipNextAuthority: {
          identity: nextIdentity,
          connection: { mode: "external" },
        },
      }, "cmd_attach_real_order", true);
      const sentCommand = await peer.nextDecryptedFrame(1);
      expect(sentCommand.kind).toBe("command");

      const flushesBeforeNotices = persisted.length;
      const decryptedBeforeNotices = peer.decryptedFromServer.length;

      peer.deliverSecureBurst([
        p0Event(1, "session.started", { provider: "codex" }),
        p0Event(2, "session.resumed", { provider: "codex" }),
        p0Event(3, "run.attached", { provider: "codex" }),
      ]);

      const cumulativeAck = await peer.nextDecryptedFrame(decryptedBeforeNotices);
      expect(cumulativeAck).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 3 } });
      expect(persisted.length - flushesBeforeNotices).toBe(1);

      peer.deliverSecureBurst([
        {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId: attachCmd.commandId,
            commandType: "run.attach",
            controllerSeq: attachCmd.controllerSeq,
            status: "completed",
            result: { status: "resumed", provider: "codex" },
          },
        },
      ]);

      const resultAck = await peer.nextDecryptedFrame(decryptedBeforeNotices + 1);
      expect(resultAck.kind).toBe("command_result_ack");
      await vi.waitFor(() => expect(core.getCommand(attachCmd.commandId)?.status).toBe("completed"));
      expect(persisted.length - flushesBeforeNotices).toBe(2);
      expect(core.store.state.ackedSourceSeq).toBe(3);
      expect(core.store.state.warmTransition?.receipt.oldAckedSourceSeq).toBe(3);
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("coalesces trailing run.attach command_result in the same burst without emitting a spurious ack on replayOnly", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-burst-attach-"));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const persisted: DurablePrpCheckpoint[] = [];
    core.setCheckpointPersistence(async checkpoint => {
      persisted.push(checkpoint);
    });
    const peer = new InMemoryPrpPeer();
    try {
      await peer.authenticate(core, core.issueBootstrapTicket());
      const nextIdentity: DurableRecoveryIdentity = {
        ...identity,
        runId: "run-burst-2",
        turnId: "turn-burst-2",
        itemId: "item-burst-2",
      };
      const attachCmd = core.queueCommand("run.attach", {
        provider: { provider: "codex" },
        paperclipNextAuthority: {
          identity: nextIdentity,
          connection: { mode: "external" },
        },
      }, "cmd_attach_burst", true);
      const sentCommand = await peer.nextDecryptedFrame(1);
      expect(sentCommand.kind).toBe("command");

      const flushesBeforeBurst = persisted.length;
      const decryptedBeforeBurst = peer.decryptedFromServer.length;

      peer.deliverSecureBurst([
        p0Event(1, "session.started", { provider: "codex" }),
        p0Event(2, "session.resumed", { provider: "codex" }),
        p0Event(3, "run.attached", { provider: "codex" }),
        {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId: attachCmd.commandId,
            commandType: "run.attach",
            controllerSeq: attachCmd.controllerSeq,
            status: "completed",
            result: { status: "resumed", provider: "codex" },
          },
        },
      ]);

      await vi.waitFor(() => expect(core.getCommand(attachCmd.commandId)?.status).toBe("completed"));
      await vi.waitFor(() => expect(peer.decryptedFromServer.length).toBeGreaterThan(decryptedBeforeBurst));
      await Promise.resolve();
      await Promise.resolve();

      expect(persisted.length - flushesBeforeBurst).toBe(1);
      expect(core.store.state.ackedSourceSeq).toBe(3);
      expect(core.store.state.warmTransition?.receipt.oldAckedSourceSeq).toBe(3);
      const postBurstFrames = peer.decryptedFromServer.slice(decryptedBeforeBurst);
      expect(postBurstFrames.map(frame => frame.kind)).toEqual(["command_result_ack"]);
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("coalesces a pure P0 event burst into one checkpoint flush and one cumulative ack", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-burst-p0-"));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const persisted: DurablePrpCheckpoint[] = [];
    core.setCheckpointPersistence(async checkpoint => {
      persisted.push(checkpoint);
    });
    const peer = new InMemoryPrpPeer();
    try {
      await peer.authenticate(core, core.issueBootstrapTicket());
      const flushesBefore = persisted.length;
      const framesBefore = peer.decryptedFromServer.length;

      peer.deliverSecureBurst([
        p0Event(1, "session.started", {}),
        p0Event(2, "session.resumed", {}),
        p0Event(3, "run.attached", {}),
      ]);

      await vi.waitFor(() => {
        expect({ closed: peer.isClosed, malformed: core.store.state.malformedFrames, acked: core.store.state.ackedSourceSeq, sent: peer.decryptedFromServer.length }).toEqual({
          closed: false,
          malformed: 0,
          acked: 3,
          sent: framesBefore + 1,
        });
      });
      expect(persisted.length - flushesBefore).toBe(1);
      expect(core.store.state.ackedSourceSeq).toBe(3);
      const acks = peer.decryptedFromServer.slice(framesBefore);
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 3 } });
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still flushes synchronously before dispatching semantic_tool.input mid-burst", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-burst-semantic-"));
    const persisted: DurablePrpCheckpoint[] = [];
    let flushesAtDispatch = -1;
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: async () => {
        flushesAtDispatch = persisted.length;
        return { result: { ok: true } };
      },
    });
    core.setCheckpointPersistence(async checkpoint => {
      persisted.push(checkpoint);
    });
    const peer = new InMemoryPrpPeer();
    try {
      await peer.authenticate(core, core.issueBootstrapTicket());
      const flushesBefore = persisted.length;
      const input = { action: "ping" };
      const content = {
        digest: digestPaperclipSemanticContent(input),
        redactionDisposition: "digest_only",
        references: [],
      };

      peer.deliverSecureBurst([
        p0Event(1, "session.resumed", {}),
        p0Event(2, "semantic_tool.input", {
          semantic_tool: {
            schema: "paperclip.prp.semantic_tool.v1",
            schemaVersion: 1,
            phase: "input",
            callId: "call-1",
            operationId: "op-1",
            idempotencyKey: null,
            input,
            content,
            correlation: {
              runId: identity.runId,
              normalizedSessionId: identity.normalizedSessionId,
              turnId: identity.turnId,
              itemId: identity.itemId,
            },
          },
        }),
        p0Event(3, "turn.completed", {}),
      ]);

      await vi.waitFor(() => expect(flushesAtDispatch).toBeGreaterThan(flushesBefore));
      expect(flushesAtDispatch - flushesBefore).toBe(1);
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
