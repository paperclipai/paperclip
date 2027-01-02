import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DurableRecoveryIdentity } from "../contracts/durable-recovery.js";
import {
  DurablePrpControlPlane,
  durableRecoveryInternals,
  type RunnerProcessLaunchSpec,
} from "../control-plane/durable-prp-control-plane.js";
import {
  credentialMaterial,
  receiveSecure,
  sendMaskedJson,
  sendSecure,
  TEST_RUNNER_DIGEST,
  TEST_RUNNER_VERSION,
  upgradeSocket,
  type AuthenticatedClient,
} from "../control-plane/test-helpers/prp-test-client.js";
import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  type PreparedRunnerProviderLaunch,
  type RunnerProviderLaunchRequirements,
} from "./runner-provider-launch.js";
import { createCapabilityRunnerdCodexTransport } from "./runnerd-codex-transport.js";

const runnerArtifact = { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST };
const canonicalJson = durableRecoveryInternals.canonicalJson;

const sourceIdentity: DurableRecoveryIdentity = {
  runnerInstanceId: "retained-runner",
  environmentLeaseId: "retained-lease",
  runId: "predecessor-run",
  normalizedSessionId: "retained-session",
  turnId: "predecessor-turn",
  itemId: "predecessor-item",
};

function domainDigest(domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHash("sha256").update(domain).update(Buffer.from([0]));
  for (const part of parts) {
    const len = Buffer.alloc(8);
    len.writeBigUInt64BE(BigInt(part.length));
    digest.update(len).update(part);
  }
  return digest.digest();
}

function domainHmac(key: Buffer, domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHmac("sha256", key).update(domain).update(Buffer.from([0]));
  for (const part of parts) {
    const len = Buffer.alloc(8);
    len.writeBigUInt64BE(BigInt(part.length));
    digest.update(len).update(part);
  }
  return digest.digest();
}

async function connectPrpPeer(input: {
  connectUrl: string;
  token: string;
  identity: DurableRecoveryIdentity;
}): Promise<AuthenticatedClient> {
  const { socket, reader } = await upgradeSocket(input.connectUrl);
  const material = credentialMaterial(input.token);
  sendMaskedJson(socket, {
    protocol: "paperclip.runner",
    version: 1,
    kind: "auth_hello",
    payload: {
      credentialId: material.credentialId,
      clientNonce: `nonce_${input.identity.runId}_${Date.now()}_${Math.random()}`,
      protocolMin: 1,
      protocolMax: 1,
      warmTransitionVersion: 1,
      recoveryCursorVersion: 1,
      resume: { ackedSourceSeq: 0, nextSourceEventSeq: 1 },
      ...input.identity,
      runnerVersion: runnerArtifact.version,
      runnerDigest: runnerArtifact.digest,
    },
  });
  const challenge = await reader.next(5_000);
  if (!challenge) throw new Error("Peer closed during auth_challenge");
  const challengePayload = challenge.payload as Record<string, unknown>;
  const serverProof = String(challengePayload.serverProof);
  const canonicalPayload = { ...challengePayload };
  delete canonicalPayload.serverProof;
  const canonicalChallenge = canonicalJson(canonicalPayload);
  const clientProof = domainHmac(material.authKey, "paperclip-runner-client-proof-v1", [
    Buffer.from(canonicalChallenge),
    Buffer.from(serverProof),
  ]).toString("hex");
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
  const welcome = await receiveSecure(client, 5_000);
  if (!welcome || welcome.kind !== "welcome") {
    throw new Error(`Expected welcome frame, got ${JSON.stringify(welcome)}`);
  }
  client.welcome = welcome;
  const leaseToken = (welcome.payload as Record<string, unknown>).connectionLeaseToken;
  client.leaseToken = typeof leaseToken === "string" ? leaseToken : null;
  return client;
}

function makePrpEventEnvelope(
  identity: DurableRecoveryIdentity,
  sourceSeq: number,
  eventType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    protocol: "paperclip.runner",
    version: 1,
    kind: "event",
    ...identity,
    payload: {
      schema: "paperclip.prp.event.v1",
      schemaVersion: 1,
      sourceSeq,
      sourceEventId: `evt_${identity.runId}_${sourceSeq}_${eventType}`,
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

function startSimulatedPeer(connectUrl: string, spec: RunnerProcessLaunchSpec) {
  const fakeChild = new EventEmitter() as ChildProcess;
  let exitConfirmed = false;
  const finish = () => {
    if (!exitConfirmed) {
      exitConfirmed = true;
      (fakeChild as { exitCode: number | null }).exitCode = 0;
      fakeChild.emit("exit", 0, null);
    }
  };
  Object.assign(fakeChild, {
    pid: undefined,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: () => {
      finish();
      return true;
    },
  });
  const identity = structuredClone(spec.nativeRunner!.identity);
  const ticket = spec.nativeRunner!.ticket;
  let activeClient: AuthenticatedClient | null = null;

  const completion = (async () => {
    const client = await connectPrpPeer({ connectUrl, token: ticket, identity });
    activeClient = client;
    let sourceSeq = 0;
    let turnCounter = 0;
    const driverSessionId = "thread_codex_1";
    const providerSessionId = "prov_codex_1";

    const sendCompletedResult = (
      commandId: string,
      commandType: string,
      controllerSeq: number,
      result: Record<string, unknown>,
    ) =>
      sendSecure(client, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: { commandId, commandType, controllerSeq, status: "completed", result },
      });

    const handleCommand = async (cmd: Record<string, unknown>): Promise<"continue" | "exit"> => {
      const commandId = String(cmd.commandId);
      const controllerSeq = Number(cmd.controllerSeq);
      const commandType = String(cmd.type);
      const payload = (cmd.payload ?? {}) as Record<string, unknown>;

      if (commandType === "run.prepare" || commandType === "session.close") {
        sendCompletedResult(commandId, commandType, controllerSeq, { status: "prepared" });
        return "continue";
      }
      if (commandType === "runner.drain") {
        sendCompletedResult(commandId, commandType, controllerSeq, {
          status: "completed",
          retainedEventsDrained: true,
        });
        return "continue";
      }
      if (commandType === "session.open") {
        sourceSeq += 1;
        sendSecure(
          client,
          makePrpEventEnvelope(identity, sourceSeq, "session.started", {
            provider: "codex",
            processId: process.pid,
            driverSessionId,
            providerSessionId,
            threadId: driverSessionId,
            sessionId: providerSessionId,
          }),
        );
        sendCompletedResult(commandId, commandType, controllerSeq, {
          status: "opened",
          driverSessionId,
          providerSessionId,
          threadId: driverSessionId,
          sessionId: providerSessionId,
        });
        return "continue";
      }
      if (commandType === "session.snapshot") {
        sendCompletedResult(commandId, commandType, controllerSeq, {
          warmAttachReady: true,
          warmAttachBlockers: [],
          driverSessionId,
          providerSessionId,
          threadId: driverSessionId,
          sessionId: providerSessionId,
          activeProviderTurnId: null,
          cwd: "/workspace",
        });
        return "continue";
      }
      if (commandType === "turn.start") {
        turnCounter += 1;
        const providerTurnId = typeof payload.turnId === "string" ? payload.turnId : `prov_turn_${turnCounter}`;
        sendCompletedResult(commandId, commandType, controllerSeq, { status: "accepted", providerTurnId });
        sourceSeq += 1;
        sendSecure(
          client,
          makePrpEventEnvelope(identity, sourceSeq, "turn.started", { providerTurnId, turnId: providerTurnId }),
        );
        sourceSeq += 1;
        sendSecure(
          client,
          makePrpEventEnvelope(identity, sourceSeq, "turn.completed", {
            providerTurnId,
            turnId: providerTurnId,
            status: "completed",
          }),
        );
        return "continue";
      }
      return "continue";
    };

    const welcomePayload = (client.welcome.payload ?? {}) as Record<string, unknown>;
    const pendingCommands = (welcomePayload.pendingCommands ?? []) as Array<Record<string, unknown>>;
    welcomePayload.pendingCommands = [];
    for (const pending of pendingCommands) {
      if ((await handleCommand(pending)) === "exit") break;
    }

    for (; !exitConfirmed; ) {
      let frame: Record<string, unknown> | null;
      try {
        frame = await receiveSecure(client, 10_000);
      } catch {
        break;
      }
      if (!frame) break;
      if (frame.kind === "command_result_ack") continue;
      if (frame.kind !== "command") continue;
      if ((await handleCommand((frame.payload ?? {}) as Record<string, unknown>)) === "exit") {
        break;
      }
    }
    client.socket.destroy();
    finish();
    return { code: 0, signal: null, stdout: "", stderr: "" };
  })();

  return {
    child: fakeChild,
    completion,
    restart: null,
    isExitConfirmed: () => exitConfirmed,
    stopPeer: () => {
      activeClient?.socket.destroy();
      finish();
    },
  };
}

function makePreparedLaunch(
  requirements: RunnerProviderLaunchRequirements,
  cwd: string,
): PreparedRunnerProviderLaunch {
  return {
    configurationId: `cfg-${requirements.identity.runId}`,
    requirementsDigest: runnerLaunchRequirementsDigest(requirements),
    provider: createRunnerProviderLaunch(requirements, {
      options: {},
      root: cwd,
      cwd,
      codexHome: "/guest/.codex",
      codexCommand: "/guest/codex",
      providerNodeCommand: process.execPath,
      opencodeProxyPath: "",
      acpxSidecarPath: "",
    }),
  };
}

async function createWsHarness(prefix: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const server = createServer();
  let activeAuthority: DurablePrpControlPlane | null = null;
  server.on("upgrade", (req, socket, head) => {
    if (!activeAuthority) {
      socket.destroy();
      return;
    }
    activeAuthority.handleUpgrade(req, socket, "/runner", head);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test listener");
  return {
    root,
    connectUrl: `ws://127.0.0.1:${address.port}/runner`,
    setAuthority: (authority: DurablePrpControlPlane) => {
      activeAuthority = authority;
    },
    cleanup: async () => {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function completeTurn(
  transport: ReturnType<typeof createCapabilityRunnerdCodexTransport>["transport"],
  text: string,
): Promise<void> {
  const done = (async () => {
    for await (const note of transport.notifications()) {
      if (note.method === "turn/completed") break;
    }
  })();
  await transport.request("turn/start", { input: [{ type: "text", text }] });
  await done;
}

afterEach(() => {
  vi.restoreAllMocks();
});

type SimulatedPeer = ReturnType<typeof startSimulatedPeer>;

describe("RunnerdCodexTransport released runner close retry", () => {
  it("retries failed unsettled checkpoint after an unconfirmed warm release without detaching the task owner", async () => {
    const harness = await createWsHarness("released-close-retry-");
    const peers: SimulatedPeer[] = [];
    try {
      let leaseRotatedToSuccessor = false;
      let activeRetirementTransport = false;
      const releaseReasons: Array<"detach" | undefined> = [];
      const settlements: Array<"settled" | "unsettled"> = [];

      const supersededError = () =>
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying");

      const bundle = createCapabilityRunnerdCodexTransport({
        runnerArtifact,
        stateDirectory: harness.root,
        prpIdentity: sourceIdentity,
        authorityRunId: sourceIdentity.runId,
        externallySandboxed: true,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        prepareLaunch: async (requirements) => makePreparedLaunch(requirements, harness.root),
        readRunnerState: async () => ({
          schema: "paperclip.runner.durable.state.v1",
          lifecycle: "ready",
          ...sourceIdentity,
        }),
        runnerProcessLauncher: (spec) => {
          const started = startSimulatedPeer(harness.connectUrl, spec);
          peers.push(started);
          return started;
        },
        controlPlaneRegistration: async (authority) => {
          harness.setAuthority(authority);
          return {
            connectUrl: harness.connectUrl,
            checkpoint: async (settlement) => {
              settlements.push(settlement);
              if (leaseRotatedToSuccessor && !activeRetirementTransport) {
                throw supersededError();
              }
              for (const started of peers) started.stopPeer();
            },
            release: async (reason) => {
              releaseReasons.push(reason);
            },
          };
        },
        releaseResume: {
          release: async () => {
            if (leaseRotatedToSuccessor) throw supersededError();
          },
          resume: async () => "resumed",
        },
      });

      await bundle.transport.request("thread/start", { cwd: harness.root, dynamicTools: [] });
      await completeTurn(bundle.transport, "Finish turn and enter warm idle");

      leaseRotatedToSuccessor = true;
      await expect(bundle.transport.release!()).rejects.toThrow(
        "Plugin-provided Runner execution operation unavailable",
      );

      await expect(bundle.transport.close("warm Runner release reconciliation expired")).rejects.toThrow(
        "Plugin-provided Runner execution operation unavailable",
      );
      expect(settlements).toEqual(["unsettled"]);

      activeRetirementTransport = true;
      await expect(
        bundle.transport.close("warm native session requires current process configuration"),
      ).resolves.toBeUndefined();
      expect(settlements).toEqual(["unsettled", "unsettled"]);
      expect(releaseReasons).toEqual([undefined]);

      await expect(bundle.transport.close()).resolves.toBeUndefined();
      expect(settlements).toEqual(["unsettled", "unsettled"]);
    } finally {
      for (const started of peers) started.stopPeer();
      await harness.cleanup();
    }
  });

  it("releases the control route without detach when closing a confirmed released warm runner", async () => {
    const harness = await createWsHarness("released-close-clean-");
    const peers: SimulatedPeer[] = [];
    try {
      const releaseReasons: Array<"detach" | undefined> = [];
      const settlements: Array<"settled" | "unsettled"> = [];

      const bundle = createCapabilityRunnerdCodexTransport({
        runnerArtifact,
        stateDirectory: harness.root,
        prpIdentity: sourceIdentity,
        authorityRunId: sourceIdentity.runId,
        externallySandboxed: true,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        prepareLaunch: async (requirements) => makePreparedLaunch(requirements, harness.root),
        readRunnerState: async () => ({
          schema: "paperclip.runner.durable.state.v1",
          lifecycle: "ready",
          ...sourceIdentity,
        }),
        runnerProcessLauncher: (spec) => {
          const started = startSimulatedPeer(harness.connectUrl, spec);
          peers.push(started);
          return started;
        },
        controlPlaneRegistration: async (authority) => {
          harness.setAuthority(authority);
          return {
            connectUrl: harness.connectUrl,
            checkpoint: async (settlement) => {
              settlements.push(settlement);
              for (const started of peers) started.stopPeer();
            },
            release: async (reason) => {
              releaseReasons.push(reason);
            },
          };
        },
        releaseResume: {
          release: async () => {
            for (const started of peers) started.stopPeer();
          },
          resume: async () => "resumed",
        },
      });

      await bundle.transport.request("thread/start", { cwd: harness.root, dynamicTools: [] });
      await completeTurn(bundle.transport, "Finish turn before confirmed release");
      await expect(bundle.transport.release!()).resolves.toEqual(sourceIdentity);

      await expect(bundle.transport.close("warm native session idle timeout")).resolves.toBeUndefined();
      expect(settlements).toEqual(["unsettled"]);
      expect(releaseReasons).toEqual([undefined]);
    } finally {
      for (const started of peers) started.stopPeer();
      await harness.cleanup();
    }
  });

  it("keeps retrying failed unsettled checkpoints and controller drain across repeated close attempts", async () => {
    const harness = await createWsHarness("released-close-multi-retry-");
    const peers: SimulatedPeer[] = [];
    try {
      let checkpointAttempts = 0;
      let drainAttempts = 0;
      let registeredAuthority: DurablePrpControlPlane | null = null;
      const releaseReasons: Array<"detach" | undefined> = [];

      const bundle = createCapabilityRunnerdCodexTransport({
        runnerArtifact,
        stateDirectory: harness.root,
        prpIdentity: sourceIdentity,
        authorityRunId: sourceIdentity.runId,
        externallySandboxed: true,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        prepareLaunch: async (requirements) => makePreparedLaunch(requirements, harness.root),
        readRunnerState: async () => ({
          schema: "paperclip.runner.durable.state.v1",
          lifecycle: "ready",
          ...sourceIdentity,
        }),
        runnerProcessLauncher: (spec) => {
          const started = startSimulatedPeer(harness.connectUrl, spec);
          peers.push(started);
          return started;
        },
        controlPlaneRegistration: async (authority) => {
          registeredAuthority = authority;
          harness.setAuthority(authority);
          return {
            connectUrl: harness.connectUrl,
            checkpoint: async () => {
              checkpointAttempts += 1;
              if (checkpointAttempts < 2) {
                throw new Error(`transient checkpoint failure #${checkpointAttempts}`);
              }
              for (const started of peers) started.stopPeer();
            },
            release: async (reason) => {
              releaseReasons.push(reason);
            },
          };
        },
        releaseResume: {
          release: async () => {
            for (const started of peers) started.stopPeer();
          },
          resume: async () => "resumed",
        },
      });

      await bundle.transport.request("thread/start", { cwd: harness.root, dynamicTools: [] });
      await completeTurn(bundle.transport, "Finish turn before multi-retry close");
      await expect(bundle.transport.release!()).resolves.toEqual(sourceIdentity);

      const originalDrain = registeredAuthority!.drainPendingConnectionProcessing.bind(registeredAuthority!);
      vi.spyOn(registeredAuthority!, "drainPendingConnectionProcessing").mockImplementation(async () => {
        drainAttempts += 1;
        if (drainAttempts <= 3) {
          throw new Error("Controller journal drain timed out");
        }
        await originalDrain();
      });

      await expect(bundle.transport.close("attempt 1")).rejects.toThrow("transient checkpoint failure #1");
      await expect(bundle.transport.close("attempt 2")).rejects.toThrow("Controller journal drain timed out");
      await expect(bundle.transport.close("attempt 3")).resolves.toBeUndefined();
      expect(checkpointAttempts).toBe(2);
      expect(releaseReasons).toEqual([undefined]);
    } finally {
      for (const started of peers) started.stopPeer();
      await harness.cleanup();
    }
  });
});
