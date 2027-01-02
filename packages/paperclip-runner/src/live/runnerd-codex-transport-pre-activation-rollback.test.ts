import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DurableRecoveryIdentity } from "../contracts/durable-recovery.js";
import {
  decodeDurablePrpCheckpoint,
  DurablePrpControlPlane,
  durableRecoveryInternals,
  type DurablePrpCheckpoint,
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
  preparedLaunchPolicy,
  runnerLaunchRequirementsDigest,
  runnerProviderLaunchRequirements,
  type PreparedRunnerProviderLaunch,
  type RunnerProviderLaunchRequirements,
} from "./runner-provider-launch.js";
import { createCapabilityRunnerdCodexTransport } from "./runnerd-codex-transport.js";

const runnerArtifact = { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST };
const canonicalJson = durableRecoveryInternals.canonicalJson;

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

function argValue(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) throw new Error(`Missing flag ${flag}`);
  return args[index + 1]!;
}

async function connectInPlacePrpPeer(input: {
  connectUrl: string;
  token: string;
  identity: DurableRecoveryIdentity;
  inPlaceWarmTransition?: boolean;
}): Promise<AuthenticatedClient> {
  const { socket, reader } = await upgradeSocket(input.connectUrl);
  const material = credentialMaterial(input.token);
  sendMaskedJson(socket, {
    protocol: "paperclip.runner", version: 1, kind: "auth_hello",
    payload: {
      credentialId: material.credentialId,
      clientNonce: `nonce_${input.identity.runId}_${Date.now()}_${Math.random()}`,
      protocolMin: 1, protocolMax: 1, warmTransitionVersion: 1,
      ...(input.inPlaceWarmTransition ? { warmTransitionInPlaceVersion: 1 } : {}),
      recoveryCursorVersion: 1, resume: { ackedSourceSeq: 0, nextSourceEventSeq: 1 },
      ...input.identity, runnerVersion: runnerArtifact.version, runnerDigest: runnerArtifact.digest,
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
    Buffer.from(canonicalChallenge), Buffer.from(serverProof),
  ]).toString("hex");
  sendMaskedJson(socket, {
    protocol: "paperclip.runner", version: challengePayload.selectedVersion, kind: "auth_response",
    payload: {
      credentialId: material.credentialId, clientNonce: challengePayload.clientNonce,
      serverNonce: challengePayload.serverNonce, clientProof,
    },
  });
  const binding = domainDigest("paperclip-runner-session-binding-v1", [
    Buffer.from(canonicalChallenge), Buffer.from(serverProof), Buffer.from(clientProof),
  ]);
  const client: AuthenticatedClient = {
    socket, reader, authKey: material.authKey, sessionId: `sha256:${binding.toString("hex")}`,
    sendCounter: 0n, receiveCounter: 0n, leaseToken: null, welcome: {},
  };
  const welcome = await receiveSecure(client, 5_000);
  if (!welcome || welcome.kind !== "welcome") throw new Error(`Expected welcome frame, got ${JSON.stringify(welcome)}`);
  client.welcome = welcome;
  const leaseToken = (welcome.payload as Record<string, unknown>).connectionLeaseToken;
  client.leaseToken = typeof leaseToken === "string" ? leaseToken : null;
  return client;
}

function makePrpEventEnvelope(
  identity: DurableRecoveryIdentity, sourceSeq: number, eventType: string, payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    protocol: "paperclip.runner", version: 1, kind: "event", ...identity,
    payload: {
      schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceSeq,
      sourceEventId: `evt_${identity.runId}_${sourceSeq}_${eventType}`,
      sourceInstanceId: identity.runnerInstanceId, sourceKind: "runner",
      runId: identity.runId, normalizedSessionId: identity.normalizedSessionId,
      turnId: identity.turnId, itemId: identity.itemId,
      eventType, priority: 0, emittedAt: "2026-08-25T18:00:00.000Z", payload,
    },
  };
}

function startSimulatedPeer(
  connectUrl: string,
  spec: RunnerProcessLaunchSpec,
  options?: {
    inPlaceWarmTransition?: boolean;
    attachEventSpacingMs?: number;
    shouldFailRunAttach?: (targetRunId: string) => boolean;
    onRunAttachCompleted?: (targetRunId: string) => void;
  },
) {
  const fakeChild = new EventEmitter() as ChildProcess;
  let exitConfirmed = false;
  Object.assign(fakeChild, {
    pid: process.pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: () => {
      exitConfirmed = true;
      (fakeChild as { exitCode: number | null }).exitCode = 0;
      fakeChild.emit("exit", 0, null);
      return true;
    },
  });
  let identity: DurableRecoveryIdentity = spec.nativeRunner
    ? structuredClone(spec.nativeRunner.identity)
    : {
        runnerInstanceId: argValue(spec.args, "--runner-id"),
        environmentLeaseId: argValue(spec.args, "--environment-lease-id"),
        runId: argValue(spec.args, "--run-id"),
        normalizedSessionId: argValue(spec.args, "--session-id"),
        turnId: argValue(spec.args, "--turn-id"),
        itemId: argValue(spec.args, "--item-id"),
      };
  const ticket = spec.nativeRunner
    ? spec.nativeRunner.ticket
    : String(spec.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET ?? "");
  let activeClient: AuthenticatedClient | null = null;
  let lastSuspendedState: Record<string, unknown> | null = null;

  const completion = (async () => {
    const client = await connectInPlacePrpPeer({
      connectUrl,
      token: ticket,
      identity,
      inPlaceWarmTransition: options?.inPlaceWarmTransition,
    });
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
        sendSecure(client, makePrpEventEnvelope(identity, sourceSeq, "session.started", {
          provider: "codex", processId: process.pid, driverSessionId, providerSessionId,
          threadId: driverSessionId, sessionId: providerSessionId,
        }));
        sendCompletedResult(commandId, commandType, controllerSeq, {
          status: "opened", driverSessionId, providerSessionId, threadId: driverSessionId, sessionId: providerSessionId,
        });
        return "continue";
      }
      if (commandType === "session.snapshot") {
        sendCompletedResult(commandId, commandType, controllerSeq, {
          warmAttachReady: true, warmAttachBlockers: [], driverSessionId, providerSessionId,
          threadId: driverSessionId, sessionId: providerSessionId, activeProviderTurnId: null, cwd: "/workspace",
        });
        return "continue";
      }
      if (commandType === "turn.start") {
        turnCounter += 1;
        const providerTurnId = typeof payload.turnId === "string" ? payload.turnId : `prov_turn_${turnCounter}`;
        sendCompletedResult(commandId, commandType, controllerSeq, { status: "accepted", providerTurnId });
        sourceSeq += 1;
        sendSecure(client, makePrpEventEnvelope(identity, sourceSeq, "turn.started", { providerTurnId, turnId: providerTurnId }));
        sourceSeq += 1;
        sendSecure(client, makePrpEventEnvelope(identity, sourceSeq, "turn.completed", {
          providerTurnId, turnId: providerTurnId, status: "completed",
        }));
        return "continue";
      }
      if (commandType === "run.attach") {
        const nextAuthority = payload.paperclipNextAuthority as { identity?: DurableRecoveryIdentity } | undefined;
        if (nextAuthority?.identity && options?.shouldFailRunAttach?.(nextAuthority.identity.runId)) {
          sendSecure(client, {
            protocol: "paperclip.runner",
            version: 1,
            kind: "command_result",
            payload: {
              commandId,
              commandType: "run.attach",
              controllerSeq,
              status: "failed",
              result: { error: "simulated_pre_rotation_attach_failure" },
            },
          });
          return "continue";
        }
        for (const [noticeType, noticePayload] of [
          ["session.started", { provider: "codex", processId: process.pid }],
          ["session.resumed", {
            provider: "codex", processId: process.pid, driverSessionId, providerSessionId,
            threadId: driverSessionId, sessionId: providerSessionId,
          }],
          ["run.attached", { provider: "codex" }],
        ] as const) {
          sourceSeq += 1;
          sendSecure(client, makePrpEventEnvelope(identity, sourceSeq, noticeType, noticePayload));
          if (options?.attachEventSpacingMs) {
            await new Promise((r) => setTimeout(r, options.attachEventSpacingMs));
          }
        }
        sendCompletedResult(commandId, "run.attach", controllerSeq, {
          status: "resumed", provider: "codex", driverSessionId, providerSessionId,
          threadId: driverSessionId, sessionId: providerSessionId,
        });
        if (nextAuthority?.identity) options?.onRunAttachCompleted?.(nextAuthority.identity.runId);
        return "continue";
      }
      if (commandType === "runner.suspend" || commandType === "runner.shutdown") {
        lastSuspendedState = {
          schema: "paperclip.runner.durable.state.v1",
          lifecycle: commandType === "runner.suspend" ? "suspended" : "closed",
          ...identity,
          lastControllerCommandSeq: controllerSeq,
          ackedSourceSeq: sourceSeq,
          outbox: [],
          diagnostics: [],
        };
        sendCompletedResult(commandId, commandType, controllerSeq, { status: "completed" });
        await receiveSecure(client, 1_000).catch(() => null);
        exitConfirmed = true;
        (fakeChild as { exitCode: number | null }).exitCode = 0;
        fakeChild.emit("exit", 0, null);
        return "exit";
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
      if (frame.kind === "command_result_ack") {
        const ackPayload = (frame.payload ?? {}) as Record<string, unknown>;
        if (ackPayload.inPlaceActivated === true && ackPayload.warmTransition) {
          const receipt = ackPayload.warmTransition as { newIdentity: DurableRecoveryIdentity };
          identity = structuredClone(receipt.newIdentity);
          sourceSeq = 0;
        }
        continue;
      }
      if (frame.kind === "ping") {
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          envelopeId: `pong_${Date.now()}`,
          kind: "pong",
          ...identity,
          connectionId: client.welcome.connectionId,
          connectionLeaseId: client.welcome.connectionLeaseId,
          sentAt: new Date().toISOString(),
          payload: {},
        });
        continue;
      }
      if (frame.kind !== "command") continue;
      if ((await handleCommand((frame.payload ?? {}) as Record<string, unknown>)) === "exit") {
        break;
      }
    }
    client.socket.destroy();
    exitConfirmed = true;
    (fakeChild as { exitCode: number | null }).exitCode = 0;
    fakeChild.emit("exit", 0, null);
    return { code: 0, signal: null, stdout: "", stderr: "" };
  })();

  return {
    child: fakeChild,
    completion,
    isExitConfirmed: () => exitConfirmed,
    readState: () =>
      lastSuspendedState ?? {
        schema: "paperclip.runner.durable.state.v1",
        lifecycle: "ready",
        ...identity,
      },
    closeSocket: () => activeClient?.socket.destroy(),
  };
}

function makePreparedLaunch(
  requirements: RunnerProviderLaunchRequirements,
  cwd: string,
  configurationId: string,
): PreparedRunnerProviderLaunch {
  return {
    configurationId,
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
      await new Promise<void>((done) => server.close(() => done()));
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

async function reconcileLeaseIdOnControlPlaneFile(
  controlPlaneFile: string,
  expectedPriorRunId: string,
  previousLeaseId: string,
  nextLeaseId: string,
): Promise<boolean> {
  const parsed = JSON.parse(await readFile(controlPlaneFile, "utf8")) as Record<string, unknown>;
  const identity = (parsed.identity ?? null) as Record<string, unknown> | null;
  if (!identity || identity.runId !== expectedPriorRunId || identity.environmentLeaseId !== previousLeaseId) {
    return false;
  }
  const updated = {
    ...parsed,
    identity: { ...identity, environmentLeaseId: nextLeaseId },
  };
  await writeFile(controlPlaneFile, JSON.stringify(updated), { mode: 0o600 });
  return true;
}

function makeAbortedRemoteLauncher() {
  let failLaunch: (() => void) | null = null;
  const launcher = () => {
    const dummy = new EventEmitter() as ChildProcess;
    let exited = false;
    let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }) => void;
    const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((r) => {
      resolveExit = r;
    });
    const finish = () => {
      if (!exited) {
        exited = true;
        (dummy as { exitCode: number | null }).exitCode = 1;
        dummy.emit("exit", 1, null);
        resolveExit({ code: 1, signal: null, stdout: "", stderr: "" });
      }
    };
    failLaunch = finish;
    Object.assign(dummy, { pid: undefined, exitCode: null, kill: () => { finish(); return true; } });
    return { child: dummy, completion, restart: null, isExitConfirmed: () => exited };
  };
  return { launcher, markFailed: () => failLaunch?.() };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pre-activation control-plane checkpoint rollback", () => {
  it("restores pre-rotation control-plane state when relaunched released runner resume returns unavailable so replacement launch with a new environmentLeaseId succeeds", async () => {
    const harness = await createWsHarness("runner-relaunch-unavailable-rollback-");
    const sourceIdentity: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-b1-relaunch", environmentLeaseId: "lease-1", runId: "run-1",
      normalizedSessionId: "session-b1-relaunch", turnId: "turn-1", itemId: "item-1",
    };
    const box: {
      latestCheckpoint: DurablePrpCheckpoint | null;
      peer1: ReturnType<typeof startSimulatedPeer> | null;
      peer2: ReturnType<typeof startSimulatedPeer> | null;
    } = { latestCheckpoint: null, peer1: null, peer2: null };

    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex", runnerArtifact, stateDirectory: harness.root, prpIdentity: sourceIdentity,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-${req.identity.runId}`),
      releaseResume: { release: async () => undefined, resume: async () => "unavailable" },
      controlPlaneRegistration: async (authority) => {
        harness.setAuthority(authority);
        authority.setCheckpointPersistence(async (cp) => { box.latestCheckpoint = cp; });
        return { connectUrl: harness.connectUrl, release: async () => undefined, checkpoint: async () => undefined };
      },
      runnerProcessLauncher: (spec) => { box.peer1 = startSimulatedPeer(harness.connectUrl, spec); return box.peer1; },
    });

    let unavailableAttempt: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
    let replacementAttempt: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;

    try {
      const opened = (await first.transport.request("thread/start", { cwd: "/workspace", model: "gpt-5", dynamicTools: [] })) as {
        thread: { id: string; sessionId: string };
      };
      await completeTurn(first.transport, "Turn 1");
      expect(await first.transport.release!()).toEqual(sourceIdentity);
      box.peer1?.closeSocket();
      expect(await first.transport.retireReleasedController!()).toEqual({ source: sourceIdentity, runner: runnerArtifact });

      expect(box.latestCheckpoint).not.toBeNull();
      box.latestCheckpoint!.restoreSessionDirectory(harness.root);

      const claimantOnOldLease: DurableRecoveryIdentity = { ...sourceIdentity, runId: "run-2", turnId: "turn-2", itemId: "item-2" };
      const abortedRelaunch = makeAbortedRemoteLauncher();
      unavailableAttempt = createCapabilityRunnerdCodexTransport({
        provider: "codex", runnerArtifact, stateDirectory: harness.root,
        prpIdentity: claimantOnOldLease, relaunchReleasedRunner: sourceIdentity,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        resumeProviderSession: { driverSessionId: opened.thread.id, providerSessionId: opened.thread.sessionId },
        prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-${req.identity.runId}`),
        controlPlaneRegistration: async (authority) => {
          harness.setAuthority(authority);
          authority.setCheckpointPersistence(async (cp) => { box.latestCheckpoint = cp; });
          return {
            connection: { mode: "external" as const },
            ready: async () => { abortedRelaunch.markFailed(); throw new Error("native_runner_reuse_unavailable"); },
            release: async () => undefined, checkpoint: async () => undefined,
          };
        },
        runnerProcessLauncher: abortedRelaunch.launcher,
      });

      await expect(unavailableAttempt.transport.request("thread/read", {})).rejects.toThrow("native_runner_reuse_unavailable");
      await unavailableAttempt.transport.close();

      const controlPlaneFile = join(harness.root, "control-plane", "control-plane-state.json");
      const restoredDisk = JSON.parse(await readFile(controlPlaneFile, "utf8")) as Record<string, unknown>;
      expect(restoredDisk.identity).toEqual(sourceIdentity);
      expect(box.latestCheckpoint?.runId).toBe(sourceIdentity.runId);
      expect(await reconcileLeaseIdOnControlPlaneFile(controlPlaneFile, sourceIdentity.runId, "lease-1", "lease-2")).toBe(true);

      const claimantOnNewLease: DurableRecoveryIdentity = {
        ...sourceIdentity, environmentLeaseId: "lease-2", runId: "run-2", turnId: "turn-2", itemId: "item-2",
      };
      const suspendedSourceOnNewLease = {
        schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...sourceIdentity, environmentLeaseId: "lease-2",
      };

      replacementAttempt = createCapabilityRunnerdCodexTransport({
        provider: "codex", runnerArtifact, stateDirectory: harness.root, prpIdentity: claimantOnNewLease,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        resumeProviderSession: { driverSessionId: opened.thread.id, providerSessionId: opened.thread.sessionId },
        readRunnerState: async () => box.peer2?.readState() ?? suspendedSourceOnNewLease,
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => suspendedSourceOnNewLease,
        prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-replacement-${req.identity.runId}`),
        controlPlaneRegistration: async (authority) => {
          harness.setAuthority(authority);
          authority.setCheckpointPersistence(async (cp) => { box.latestCheckpoint = cp; });
          return { connectUrl: harness.connectUrl, release: async () => undefined, checkpoint: async () => undefined };
        },
        runnerProcessLauncher: (spec) => { box.peer2 = startSimulatedPeer(harness.connectUrl, spec); return box.peer2; },
      });

      await expect(replacementAttempt.transport.request("thread/read", {})).resolves.toMatchObject({
        thread: { id: opened.thread.id, sessionId: opened.thread.sessionId },
      });
    } finally {
      box.peer1?.closeSocket();
      box.peer2?.closeSocket();
      await replacementAttempt?.transport.close().catch(() => undefined);
      await unavailableAttempt?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await harness.cleanup();
    }
  });

  it("restores pre-claim control-plane state and tickets when adopted #claimReleasedRunner returns unavailable so replacement launch succeeds", async () => {
    const harness = await createWsHarness("runner-claim-unavailable-rollback-");
    const sourceIdentity: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-b1-adopted",
      environmentLeaseId: "lease-1",
      runId: "run-1",
      normalizedSessionId: "session-b1-adopted",
      turnId: "turn-1",
      itemId: "item-1",
    };

    const seededCore = new DurablePrpControlPlane({
      stateDirectory: join(harness.root, "control-plane"),
      identity: sourceIdentity,
      expectedRunnerVersion: runnerArtifact.version,
      expectedRunnerDigest: runnerArtifact.digest,
    });
    seededCore.persistRunAttachTemplate({
      provider: { kind: "codex", command: "/guest/codex", args: [], cwd: "/workspace" },
      authorizedTools: {},
    });
    const baselineRequirements = runnerProviderLaunchRequirements(
      { provider: "codex" },
      sourceIdentity,
      {},
      null,
      "",
    );
    const baselinePrepared = makePreparedLaunch(baselineRequirements, "/workspace", "cfg-baseline-run-1");
    seededCore.persistPreparedLaunchConfiguration(
      sourceIdentity,
      baselinePrepared.configurationId,
      preparedLaunchPolicy(baselineRequirements),
    );
    const baselineTicketIds = Object.keys(seededCore.store.state.tickets);
    await seededCore.stop();

    const box: {
      latestCheckpoint: DurablePrpCheckpoint | null;
      peer2: ReturnType<typeof startSimulatedPeer> | null;
      resumeCalls: number;
    } = { latestCheckpoint: null, peer2: null, resumeCalls: 0 };

    const adoptedAttempt = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact,
      stateDirectory: harness.root,
      prpIdentity: sourceIdentity,
      authorityRunId: "run-2",
      externallySandboxed: true,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      resumeProviderSession: { driverSessionId: "thread_codex_1", providerSessionId: "prov_codex_1" },
      recoveryLaunch: { requirements: baselineRequirements },
      prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-adopted-${req.identity.runId}`),
      readRunnerState: async () => ({
        schema: "paperclip.runner.durable.state.v1",
        lifecycle: "ready",
        ...sourceIdentity,
      }),
      adoptExistingRunner: {
        pid: null,
        processGroupId: null,
        startedAt: null,
        isAlive: async () => true,
        signal: async () => true,
      },
      controlPlaneRegistration: async (authority) => {
        authority.setCheckpointPersistence(async (cp) => {
          box.latestCheckpoint = cp;
        });
        return {
          connection: { mode: "external" as const },
          activate: async () => undefined,
          ready: async () => undefined,
          checkpoint: async () => undefined,
          release: async () => undefined,
        };
      },
      releaseResume: {
        releasedSource: sourceIdentity,
        release: async () => undefined,
        resume: async () => {
          box.resumeCalls += 1;
          if (box.resumeCalls === 1) {
            throw new Error("transient_claim_rpc_error");
          }
          return "unavailable";
        },
      },
      runnerProcessLauncher: () => {
        throw new Error("unexpected launch during adopted claim");
      },
    });

    let replacementAttempt: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
    try {
      await expect(adoptedAttempt.transport.request("thread/read", {})).rejects.toThrow(
        "native_runner_reuse_unavailable",
      );
      expect(box.resumeCalls).toBe(2);
      await adoptedAttempt.transport.close();

      expect(box.latestCheckpoint).not.toBeNull();
      const decodedHeader = JSON.parse(decodeDurablePrpCheckpoint(box.latestCheckpoint!.records).records.get("header")!) as {
        state: { tickets: Record<string, unknown> };
      };
      expect(Object.keys(decodedHeader.state.tickets)).toEqual(baselineTicketIds);
      await expect(readFile(join(harness.root, "launch-preparation.json"))).rejects.toMatchObject({ code: "ENOENT" });

      const controlPlaneFile = join(harness.root, "control-plane", "control-plane-state.json");
      const diskAfterUnavailable = JSON.parse(await readFile(controlPlaneFile, "utf8")) as Record<string, unknown>;
      expect(diskAfterUnavailable.schema).toBe("paperclip.runner.durable.control-plane-state.v2");
      expect(diskAfterUnavailable.runAttachTemplate).toBeDefined();

      expect(
        await reconcileLeaseIdOnControlPlaneFile(controlPlaneFile, sourceIdentity.runId, "lease-1", "lease-2"),
      ).toBe(true);

      const claimantOnNewLease: DurableRecoveryIdentity = {
        ...sourceIdentity, environmentLeaseId: "lease-2", runId: "run-2", turnId: "turn-2", itemId: "item-2",
      };
      const suspendedSourceOnNewLease = {
        schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...sourceIdentity, environmentLeaseId: "lease-2",
      };
      replacementAttempt = createCapabilityRunnerdCodexTransport({
        provider: "codex", runnerArtifact, stateDirectory: harness.root, prpIdentity: claimantOnNewLease,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        resumeProviderSession: { driverSessionId: "thread_codex_1", providerSessionId: "prov_codex_1" },
        readRunnerState: async () => box.peer2?.readState() ?? suspendedSourceOnNewLease,
        prepareExternalRunnerState: async () => undefined,
        archiveExternalRunnerState: async () => suspendedSourceOnNewLease,
        prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-replacement-${req.identity.runId}`),
        controlPlaneRegistration: async (authority) => {
          harness.setAuthority(authority);
          return { connectUrl: harness.connectUrl, release: async () => undefined, checkpoint: async () => undefined };
        },
        runnerProcessLauncher: (spec) => { box.peer2 = startSimulatedPeer(harness.connectUrl, spec); return box.peer2; },
      });
      await expect(replacementAttempt.transport.request("thread/read", {})).resolves.toMatchObject({
        thread: { id: "thread_codex_1", sessionId: "prov_codex_1" },
      });
    } finally {
      box.peer2?.closeSocket();
      await replacementAttempt?.transport.close().catch(() => undefined);
      await adoptedAttempt.transport.close().catch(() => undefined);
      await harness.cleanup();
    }
  });

  it("preserves consumed claim ticket and lease history when a runner authenticates and disconnects before adopted resume retry returns unavailable", async () => {
    const harness = await createWsHarness("runner-claim-accepted-no-rollback-");
    const sourceIdentity: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-b1-accepted", environmentLeaseId: "lease-1", runId: "run-1",
      normalizedSessionId: "session-b1-accepted", turnId: "turn-1", itemId: "item-1",
    };
    const seededCore = new DurablePrpControlPlane({
      stateDirectory: join(harness.root, "control-plane"),
      identity: sourceIdentity, expectedRunnerVersion: runnerArtifact.version, expectedRunnerDigest: runnerArtifact.digest,
    });
    seededCore.persistRunAttachTemplate({
      provider: { kind: "codex", command: "/guest/codex", args: [], cwd: "/workspace" }, authorizedTools: {},
    });
    await seededCore.stop();

    let resumeCalls = 0;
    const adoptedAttempt = createCapabilityRunnerdCodexTransport({
      provider: "codex", runnerArtifact, stateDirectory: harness.root,
      prpIdentity: sourceIdentity, authorityRunId: "run-2", externallySandboxed: true,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      resumeProviderSession: { driverSessionId: "thread_codex_1", providerSessionId: "prov_codex_1" },
      readRunnerState: async () => ({ schema: "paperclip.runner.durable.state.v1", lifecycle: "ready", ...sourceIdentity }),
      adoptExistingRunner: { pid: null, processGroupId: null, startedAt: null, isAlive: async () => true, signal: async () => true },
      controlPlaneRegistration: async (authority) => {
        harness.setAuthority(authority);
        return { connectUrl: harness.connectUrl, activate: async () => undefined, ready: async () => undefined, checkpoint: async () => undefined, release: async () => undefined };
      },
      releaseResume: {
        releasedSource: sourceIdentity, release: async () => undefined,
        resume: async (_source, ticket) => {
          resumeCalls += 1;
          if (resumeCalls === 1) {
            const client = await connectInPlacePrpPeer({ connectUrl: harness.connectUrl, token: ticket, identity: sourceIdentity });
            client.socket.destroy();
            await new Promise((r) => setTimeout(r, 25));
            throw new Error("transient_timeout_after_runner_authenticated");
          }
          return "unavailable";
        },
      },
      runnerProcessLauncher: () => { throw new Error("unexpected launch"); },
    });
    try {
      await expect(adoptedAttempt.transport.request("thread/read", {})).rejects.toThrow("native_runner_reuse_unavailable");
      await adoptedAttempt.transport.close();
      const diskAfter = JSON.parse(await readFile(join(harness.root, "control-plane", "control-plane-state.json"), "utf8")) as {
        connectionCount: number; leases: Record<string, unknown>;
      };
      expect(diskAfter.connectionCount).toBe(1);
      expect(Object.keys(diskAfter.leases).length).toBeGreaterThan(0);
    } finally {
      await adoptedAttempt.transport.close().catch(() => undefined);
      await harness.cleanup();
    }
  });

  it("does not flush a target run checkpoint or leave the transport active when overlapped host prepareLaunch rejects after in-place run.attach completes", async () => {
    const harness = await createWsHarness("runner-overlapped-prepare-reject-");
    const identity1: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-b2-overlap", environmentLeaseId: "lease-b2", runId: "run-1",
      normalizedSessionId: "session-b2-overlap", turnId: "turn-1", itemId: "item-1",
    };
    const flushedByRunId = new Map<string, DurablePrpCheckpoint>();
    let releaseOverlappedPrepare!: () => void;
    const runAttachCompletedGate = new Promise<void>((resolve) => { releaseOverlappedPrepare = resolve; });
    let attachPhase = false;
    const run2Release = vi.fn(async () => undefined);
    const run1Release = vi.fn(async () => undefined);
    const box: { peer: ReturnType<typeof startSimulatedPeer> | null } = { peer: null };
    let persistenceBound = false;

    const bundle = createCapabilityRunnerdCodexTransport({
      provider: "codex", runnerArtifact, stateDirectory: harness.root, prpIdentity: identity1,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      readRunnerState: async () => box.peer!.readState(),
      authorizeRunnerAdoption: async () => undefined,
      canOverlapWarmHostPrepareWithAttach: (authority) => authority.supportsInPlaceWarmRotation(),
      prepareLaunch: async (req) => {
        if (attachPhase) { await runAttachCompletedGate; throw new Error("host_prepare_failed_before_activation"); }
        return makePreparedLaunch(req, "/workspace", "cfg-run-1");
      },
      controlPlaneRegistration: async (authority, targetIdentity) => {
        harness.setAuthority(authority);
        if (!persistenceBound) {
          persistenceBound = true;
          authority.setCheckpointPersistence(async (cp) => { flushedByRunId.set(cp.runId, cp); });
        }
        return {
          ...(attachPhase ? { connection: { mode: "external" as const } } : { connectUrl: harness.connectUrl }),
          release: targetIdentity?.runId === "run-2" ? run2Release : run1Release,
          checkpoint: async () => undefined,
        };
      },
      runnerProcessLauncher: (spec) => {
        box.peer = startSimulatedPeer(harness.connectUrl, spec, {
          inPlaceWarmTransition: true, attachEventSpacingMs: 35,
          onRunAttachCompleted: (targetRunId) => { if (targetRunId === "run-2") releaseOverlappedPrepare(); },
        });
        return box.peer;
      },
    });

    try {
      await bundle.transport.request("thread/start", { cwd: "/workspace", model: "gpt-5", dynamicTools: [] });
      await completeTurn(bundle.transport, "Turn 1");
      expect(flushedByRunId.has("run-1")).toBe(true);

      attachPhase = true;
      await expect(
        bundle.transport.attachRun!({ runId: "run-2", turnId: "turn-2", itemId: "item-2" }),
      ).rejects.toThrow("host_prepare_failed_before_activation");

      expect(run2Release).toHaveBeenCalledTimes(1);
      expect(flushedByRunId.has("run-2")).toBe(false);

      await expect(
        bundle.transport.request("turn/start", { input: [{ type: "text", text: "Must fail closed" }] }),
      ).rejects.toThrow("host_prepare_failed_before_activation");

      await bundle.transport.close();
      expect(flushedByRunId.has("run-2")).toBe(false);
    } finally {
      box.peer?.closeSocket();
      await bundle.transport.close().catch(() => undefined);
      await harness.cleanup();
    }
  });

  it("retains rotated authority fail-closed when relaunch fails with an indeterminate error and flushes target checkpoint when overlapped prepareLaunch succeeds", async () => {
    const harness = await createWsHarness("runner-rollback-safety-");
    const identity1: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-safety",
      environmentLeaseId: "lease-safety",
      runId: "run-1",
      normalizedSessionId: "session-safety",
      turnId: "turn-1",
      itemId: "item-1",
    };

    const flushedByRunId = new Map<string, DurablePrpCheckpoint>();
    let attachPhase = false;
    let remainingRun2AttachFailures = 2;
    const box: { peer: ReturnType<typeof startSimulatedPeer> | null } = { peer: null };
    let persistenceBound = false;

    const bundle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact,
      stateDirectory: harness.root,
      prpIdentity: identity1,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      readRunnerState: async () => box.peer!.readState(),
      authorizeRunnerAdoption: async () => undefined,
      canOverlapWarmHostPrepareWithAttach: (authority) => authority.supportsInPlaceWarmRotation(),
      releaseResume: { release: async () => undefined, resume: async () => "unavailable" },
      prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-${req.identity.runId}`),
      controlPlaneRegistration: async (authority) => {
        harness.setAuthority(authority);
        if (!persistenceBound) {
          persistenceBound = true;
          authority.setCheckpointPersistence(async (cp) => {
            flushedByRunId.set(cp.runId, cp);
          });
        }
        return {
          ...(attachPhase ? { connection: { mode: "external" as const } } : { connectUrl: harness.connectUrl }),
          release: async () => undefined,
          checkpoint: async () => undefined,
        };
      },
      runnerProcessLauncher: (spec) => {
        box.peer = startSimulatedPeer(harness.connectUrl, spec, {
          inPlaceWarmTransition: true,
          attachEventSpacingMs: 35,
          shouldFailRunAttach: (targetRunId) => {
            if (targetRunId === "run-2" && remainingRun2AttachFailures > 0) {
              remainingRun2AttachFailures -= 1;
              return true;
            }
            return false;
          },
        });
        return box.peer;
      },
    });

    let indeterminateAttempt: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
    try {
      const opened = (await bundle.transport.request("thread/start", {
        cwd: "/workspace",
        model: "gpt-5",
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await completeTurn(bundle.transport, "Turn 1");

      attachPhase = true;
      await expect(
        bundle.transport.attachRun!({ runId: "run-2", turnId: "turn-2", itemId: "item-2" }),
      ).rejects.toThrow(/run\.attach|native_runner_prp_run_rotation_failed/);
      expect(flushedByRunId.has("run-2")).toBe(false);

      await bundle.transport.attachRun!({ runId: "run-2", turnId: "turn-2-retry", itemId: "item-2-retry" });
      await vi.waitFor(() => expect(flushedByRunId.has("run-2")).toBe(true));
      await completeTurn(bundle.transport, "Turn 2");

      const identity2: DurableRecoveryIdentity = {
        ...identity1,
        runId: "run-2",
        turnId: "turn-2-retry",
        itemId: "item-2-retry",
      };
      expect(await bundle.transport.release!()).toEqual(identity2);
      box.peer?.closeSocket();
      await bundle.transport.retireReleasedController!();
      flushedByRunId.get("run-2")!.restoreSessionDirectory(harness.root);

      const claimant3: DurableRecoveryIdentity = { ...identity2, runId: "run-3", turnId: "turn-3", itemId: "item-3" };
      const abortedIndeterminate = makeAbortedRemoteLauncher();
      indeterminateAttempt = createCapabilityRunnerdCodexTransport({
        provider: "codex", runnerArtifact, stateDirectory: harness.root,
        prpIdentity: claimant3, relaunchReleasedRunner: identity2,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        resumeProviderSession: { driverSessionId: opened.thread.id, providerSessionId: opened.thread.sessionId },
        prepareLaunch: async (req) => makePreparedLaunch(req, "/workspace", `cfg-${req.identity.runId}`),
        controlPlaneRegistration: async (authority) => {
          harness.setAuthority(authority);
          authority.setCheckpointPersistence(async (cp) => { flushedByRunId.set(cp.runId, cp); });
          return {
            connection: { mode: "external" as const },
            ready: async () => { abortedIndeterminate.markFailed(); throw new Error("indeterminate_remote_rpc_timeout"); },
            release: async () => undefined, checkpoint: async () => undefined,
          };
        },
        runnerProcessLauncher: abortedIndeterminate.launcher,
      });

      await expect(indeterminateAttempt.transport.request("thread/read", {})).rejects.toThrow(
        "indeterminate_remote_rpc_timeout",
      );
      await indeterminateAttempt.transport.close();

      const diskAfterIndeterminate = JSON.parse(
        await readFile(join(harness.root, "control-plane", "control-plane-state.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(diskAfterIndeterminate.identity).toEqual(claimant3);
      expect(flushedByRunId.has("run-3")).toBe(true);
    } finally {
      box.peer?.closeSocket();
      await indeterminateAttempt?.transport.close().catch(() => undefined);
      await bundle.transport.close().catch(() => undefined);
      await harness.cleanup();
    }
  });
});
