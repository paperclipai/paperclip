import { EventEmitter } from "node:events";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createNativeSessionBackend } from "../backends/native-backend-factory.js";
import type { ControlPlanePort } from "../contracts/control-plane-port.js";
import type { DurableRecoveryIdentity } from "../contracts/durable-recovery.js";
import type { NativeExecutionInput } from "../contracts/native-execution.js";
import type { NativeSession, PersistedNativeSession } from "../contracts/native-session-backend.js";
import { canonicalNativeRuntimeContextDigest, type NativeRuntimeContextSnapshot } from "../contracts/runtime-context.js";
import {
  DurablePrpControlPlane,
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
import { QUALIFIED_ACPX_PROFILES, resolveQualifiedAcpxProfile } from "../drivers/acpx/qualified-profiles.js";
import { DOT_EXTERNAL_CODEC, RunnerdExternalDriver } from "../drivers/external/runnerd-external-driver.js";
import { executeNativeSession } from "../native-session-runtime.js";
import type { PrpEvent, PrpStructuredRunResult } from "../protocol/replay-contract.js";
import {
  CapabilityLiveSessionService,
  type CapabilityLiveSessionSnapshot,
} from "./live-session.js";
import { RunnerLaunchPreparationStore } from "./runner-launch-preparation-store.js";
import {
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  type PreparedRunnerProviderLaunch,
  type RunnerProviderLaunchRequirements,
} from "./runner-provider-launch.js";
import {
  createCapabilityRunnerdCodexTransport,
  readRunnerdArtifactBinding,
  type CapabilityRunnerdCodexTransportOptions,
} from "./runnerd-codex-transport.js";
import {
  assignedRuntimeContext,
  defaultCapabilityRunnerdBinary,
  fakeCodex,
  fakeCodexArgs,
} from "../../test/support/runnerd-transport.js";

const REMOTE_RPC_RTT_MS = 80;
const PERSIST_CALLBACK_RTT_MS = 50;
// Staging prepareLaunch without digest caching executes ~12-15 remote task-host
// RPCs (~1,211ms on staging run de976eaa). Simulate 14 x 80ms = 1,120ms + 50ms persist.
const UNOPTIMIZED_PREPARE_REMOTE_RPCS = 14;

const sha = (value: string | Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const fileDigest = (path: string) => sha(readFileSync(path));
const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

let cachedBundledOpenCodeProxyBytes: Buffer | null = null;
function resolveBundledOpenCodeProxyBytes(): Buffer {
  if (cachedBundledOpenCodeProxyBytes !== null) return cachedBundledOpenCodeProxyBytes;
  const packageRoot = resolve(import.meta.dirname, "../..");
  const prebuiltPath = resolve(packageRoot, "dist/cli/opencode-app-server-proxy.cjs");
  if (existsSync(prebuiltPath)) {
    cachedBundledOpenCodeProxyBytes = readFileSync(prebuiltPath);
    return cachedBundledOpenCodeProxyBytes;
  }
  cachedBundledOpenCodeProxyBytes = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { bundleVerifiedProviderEntrypoints } from "./scripts/build-verified-provider-entrypoints.mjs";
       const entries = await bundleVerifiedProviderEntrypoints({ write: false });
       process.stdout.write(entries.find(({ entrypoint }) => entrypoint.name === "opencode-app-server-proxy").verifiedResult.outputFiles[0].contents);`,
    ],
    { cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  return cachedBundledOpenCodeProxyBytes;
}

function makeStructuredRunResult(summary: string): PrpStructuredRunResult {
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "done",
    summary,
    completionClaim: {
      contractRevision: "warm-rtt-v1",
      objectiveSatisfied: true,
      criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [] }],
      remainingWork: [],
    },
    evidence: [],
    verification: [{ commandOrCheck: "warm-rtt", status: "passed" }],
    attentionRequests: [],
    artifacts: [],
  };
}

type HarnessFamily = "codex" | "opencode" | "acpx";

interface WarmTurnSample {
  turnIndex: number;
  startupToTurnSubmitMs: number;
  transportAttachMs: number;
  attachStepsMs: Record<string, number>;
  remoteRpcCount: number;
  persistCallbackCount: number;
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

function domainDigest(domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHash("sha256").update(domain).update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function domainHmac(key: Buffer, domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHmac("sha256", key).update(domain).update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

async function connectSimulatedPrpPeer(input: {
  connectUrl: string;
  token: string;
  identity: DurableRecoveryIdentity;
  runnerVersion: string;
  runnerDigest: string;
  warmTransitionId?: string;
  ackedSourceSeq?: number;
}): Promise<AuthenticatedClient> {
  const { socket, reader } = await upgradeSocket(input.connectUrl);
  const material = credentialMaterial(input.token);
  const ackedSeq = input.ackedSourceSeq ?? 0;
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
      ...(input.warmTransitionId ? { warmTransitionId: input.warmTransitionId } : {}),
      recoveryCursorVersion: 1,
      resume: { ackedSourceSeq: ackedSeq, nextSourceEventSeq: ackedSeq + 1 },
      ...input.identity,
      runnerVersion: input.runnerVersion,
      runnerDigest: input.runnerDigest,
    },
  });
  const challenge = await reader.next(5_000);
  if (challenge === null) throw new Error("Simulated PRP peer closed during auth_challenge");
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

function argValue(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) throw new Error(`Missing flag ${flag}`);
  return args[index + 1]!;
}

/**
 * Deterministic in-process PRP v2 warm-transition runner peer that executes the
 * exact authenticated AES-256-GCM wire protocol with configurable remote RPC RTT
 * and zero OS-specific disk `F_FULLFSYNC` jitter.
 */
function startSimulatedRemoteRunnerd(
  spec: RunnerProcessLaunchSpec,
  options: {
    harness: HarnessFamily;
    onRemoteCommandRpc: (commandType: string) => Promise<void>;
    commandDelayMs?: number;
    external?: boolean;
    failNextRunAttach?: () => boolean;
    holdTurnUntilStop?: () => boolean;
    onTurnStop?: (turnId: string | null) => void;
  },
) {
  const livePid = process.pid;
  const fakeChild = new EventEmitter() as ChildProcess;
  Object.assign(fakeChild, {
    pid: livePid,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: () => {
      (fakeChild as { killed: boolean }).killed = true;
      return true;
    },
  });

  let currentClient: AuthenticatedClient | null = null;
  let stopped = false;

  const completion = (async () => {
    let connectUrl = argValue(spec.args, "--connect-url");
    let identity: DurableRecoveryIdentity = {
      runnerInstanceId: argValue(spec.args, "--runner-id"),
      environmentLeaseId: argValue(spec.args, "--environment-lease-id"),
      runId: argValue(spec.args, "--run-id"),
      normalizedSessionId: argValue(spec.args, "--session-id"),
      turnId: argValue(spec.args, "--turn-id"),
      itemId: argValue(spec.args, "--item-id"),
    };
    const runnerVersion = argValue(spec.args, "--runner-version");
    const runnerDigest = argValue(spec.args, "--runner-digest");
    const runnerStateDir = spec.args.includes("--state-dir")
      ? argValue(spec.args, "--state-dir")
      : spec.args.includes("--state-directory")
        ? argValue(spec.args, "--state-directory")
        : null;
    const bootstrapTicket = String(spec.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET ?? "");

    let client = await connectSimulatedPrpPeer({
      connectUrl,
      token: bootstrapTicket,
      identity,
      runnerVersion,
      runnerDigest,
    });
    currentClient = client;
    let leaseToken = client.leaseToken!;
    let sourceSeq = 0;
    let turnCounter = 0;
    let heldProviderTurnId: string | null = null;
    const driverSessionId = `thread_${options.harness}_1`;
    const providerSessionId = `prov_${options.harness}_1`;

    const handleCommand = async (cmd: Record<string, unknown>): Promise<"continue" | "rotated" | "exit"> => {
      const commandId = String(cmd.commandId);
      const controllerSeq = Number(cmd.controllerSeq);
      const commandType = String(cmd.type);
      const payload = (cmd.payload ?? {}) as Record<string, unknown>;

      if (options.commandDelayMs && options.commandDelayMs > 0) {
        await delay(options.commandDelayMs);
      }
      await options.onRemoteCommandRpc(commandType);

      if (commandType === "run.prepare") {
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: { status: "prepared" },
          },
        });
        return "continue";
      }

      if (commandType === "session.open" || (options.external && commandType === "run.attach")) {
        if (!options.external) {
          sourceSeq += 1;
          sendSecure(
            client,
            makePrpEventEnvelope(identity, sourceSeq, "session.started", {
              provider: options.harness,
              processId: livePid,
              driverSessionId,
              providerSessionId,
              threadId: driverSessionId,
              sessionId: providerSessionId,
            }),
          );
        }
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: {
              status: "opened",
              driverSessionId,
              providerSessionId,
              threadId: driverSessionId,
              sessionId: providerSessionId,
            },
          },
        });
        return "continue";
      }

      if (commandType === "session.snapshot") {
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: {
              warmAttachReady: true,
              warmAttachBlockers: [],
              driverSessionId,
              providerSessionId,
              threadId: driverSessionId,
              sessionId: providerSessionId,
              activeProviderTurnId: null,
            },
          },
        });
        return "continue";
      }

      if (commandType === "turn.start") {
        turnCounter += 1;
        const requestedTurnId = typeof payload.turnId === "string" ? payload.turnId : undefined;
        const providerTurnId = requestedTurnId ?? `provider_turn_${turnCounter}`;
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: { status: "accepted", providerTurnId },
          },
        });
        if (!options.external) {
          sourceSeq += 1;
          sendSecure(
            client,
            makePrpEventEnvelope(identity, sourceSeq, "turn.started", {
              providerTurnId,
              turnId: providerTurnId,
            }),
          );
          if (options.holdTurnUntilStop?.()) {
            heldProviderTurnId = providerTurnId;
            return "continue";
          }
          sourceSeq += 1;
          sendSecure(
            client,
            makePrpEventEnvelope(identity, sourceSeq, "usage.reported", {
              providerTurnId,
              turnId: providerTurnId,
              cumulative: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              runDelta: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              runDeltaAvailable: true,
            }),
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
        }
        return "continue";
      }

      if (commandType === "turn.stop" || commandType === "turn.interrupt") {
        const stoppedTurnId = heldProviderTurnId;
        heldProviderTurnId = null;
        options.onTurnStop?.(stoppedTurnId);
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: { status: "stopped" },
          },
        });
        if (stoppedTurnId !== null && !options.external) {
          sourceSeq += 1;
          sendSecure(
            client,
            makePrpEventEnvelope(identity, sourceSeq, "turn.completed", {
              providerTurnId: stoppedTurnId,
              turnId: stoppedTurnId,
              status: "interrupted",
            }),
          );
        }
        return "continue";
      }

      if (commandType === "run.attach") {
        if (options.failNextRunAttach?.()) {
          sendSecure(client, {
            protocol: "paperclip.runner",
            version: 1,
            kind: "command_result",
            payload: {
              commandId,
              commandType: "run.attach",
              controllerSeq,
              status: "failed",
              result: { message: "transient post-turn settlement blocker" },
            },
          });
          return "continue";
        }
        const nextAuthority = payload.paperclipNextAuthority as {
          identity: DurableRecoveryIdentity;
          connection?: { connectUrl?: string };
        };
        // Send the warm-attach notices across separate frames to exercise burst coalescing.
        for (const [noticeType, noticePayload] of [
          ["session.started", { provider: options.harness, processId: livePid }],
          [
            "session.resumed",
            {
              provider: options.harness,
              processId: livePid,
              driverSessionId,
              providerSessionId,
              threadId: driverSessionId,
              sessionId: providerSessionId,
            },
          ],
          ["run.attached", { provider: options.harness }],
        ] as const) {
          sourceSeq += 1;
          sendSecure(client, makePrpEventEnvelope(identity, sourceSeq, noticeType, noticePayload));
        }
        let ack = await receiveSecure(client, 5_000);
        while (ack && (ack.kind !== "ack" || Number((ack.payload as Record<string, unknown>).ackedSourceSeq) < sourceSeq)) {
          ack = await receiveSecure(client, 5_000);
        }
        if (!ack || ack.kind !== "ack") throw new Error(`Expected cumulative ack for run.attach notices, got ${JSON.stringify(ack)}`);

        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType: "run.attach",
            controllerSeq,
            status: "completed",
            result: {
              status: "resumed",
              provider: options.harness,
              driverSessionId,
              providerSessionId,
            },
          },
        });
        let resultAck = await receiveSecure(client, 5_000);
        while (resultAck && resultAck.kind === "ack") {
          resultAck = await receiveSecure(client, 5_000);
        }
        if (!resultAck || resultAck.kind !== "command_result_ack") {
          throw new Error(`Expected command_result_ack for run.attach, got ${JSON.stringify(resultAck)}`);
        }
        const transition = (resultAck.payload as Record<string, unknown>).warmTransition as {
          transitionId: string;
          newIdentity: DurableRecoveryIdentity;
        };
        client.socket.destroy();

        identity = structuredClone(transition.newIdentity);
        if (nextAuthority.connection?.connectUrl) {
          connectUrl = nextAuthority.connection.connectUrl;
        }
        sourceSeq = 0;
        client = await connectSimulatedPrpPeer({
          connectUrl,
          token: leaseToken,
          identity,
          runnerVersion,
          runnerDigest,
          warmTransitionId: transition.transitionId,
        });
        currentClient = client;
        if (client.leaseToken) leaseToken = client.leaseToken;

        const connectionId = String(client.welcome.connectionId);
        const connectionLeaseId = String(client.welcome.connectionLeaseId);
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          envelopeId: `warm_activated_${transition.transitionId}`,
          kind: "warm_transition_activated",
          ...identity,
          connectionId,
          connectionLeaseId,
          sentAt: new Date().toISOString(),
          payload: { transitionId: transition.transitionId },
        });
        const activatedAck = await receiveSecure(client, 5_000);
        if (!activatedAck) {
          if (client.socket.destroyed) return "rotated";
          throw new Error(`Expected warm_transition_activated_ack, got ${JSON.stringify(activatedAck)}`);
        }
        if (activatedAck.kind !== "warm_transition_activated_ack") {
          throw new Error(`Expected warm_transition_activated_ack, got ${JSON.stringify(activatedAck)}`);
        }
        return "rotated";
      }

      if (commandType === "session.close" || commandType === "runner.drain") {
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result:
              commandType === "runner.drain"
                ? { status: "completed", retainedEventsDrained: true }
                : { status: "completed" },
          },
        });
        return "continue";
      }

      if (commandType === "runner.suspend" || commandType === "runner.shutdown") {
        stopped = true;
        if (runnerStateDir) {
          await mkdir(runnerStateDir, { recursive: true });
          await writeFile(
            join(runnerStateDir, "runner-state.json"),
            JSON.stringify({
              schema: "paperclip.runner.durable.state.v1",
              ...identity,
              lifecycle: commandType === "runner.suspend" ? "suspended" : "closed",
              outbox: [],
              diagnostics: [],
            }),
          );
        }
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: { status: "completed" },
          },
        });
        let termAck = await receiveSecure(client, 2_000).catch(() => null);
        while (
          termAck &&
          (termAck.kind !== "command_result_ack" ||
            (termAck.payload as Record<string, unknown> | undefined)?.commandId !== commandId)
        ) {
          termAck = await receiveSecure(client, 2_000).catch(() => null);
        }
        client.socket.destroy();
        return "exit";
      }

      if (commandType === "external_provider.operation") {
        sourceSeq += 1;
        sendSecure(
          client,
          makePrpEventEnvelope(identity, sourceSeq, "external_provider.operation_settled", {
            requestId: payload.requestId,
          }),
        );
        await receiveSecure(client, 5_000);
        sendSecure(client, {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId,
            commandType,
            controllerSeq,
            status: "completed",
            result: { status: "completed" },
          },
        });
        return "continue";
      }

      sendSecure(client, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId,
          commandType,
          controllerSeq,
          status: "completed",
          result: { ok: true },
        },
      });
      return "continue";
    };

    while (!stopped) {
      const pendingCommands = ((client.welcome.payload as Record<string, unknown>).pendingCommands ??
        []) as Array<Record<string, unknown>>;
      (client.welcome.payload as Record<string, unknown>).pendingCommands = [];
      let rotated = false;
      for (const pending of pendingCommands) {
        const action = await handleCommand(pending);
        if (action === "exit") return { code: 0, signal: null, stdout: "", stderr: "" };
        if (action === "rotated") {
          rotated = true;
          break;
        }
      }
      if (rotated) continue;

      const frame = client.socket.destroyed ? null : await receiveSecure(client, null);
      if (frame === null) {
        if (stopped) break;
        // Simulate runnerd automatic lease reconnect loop across transient socket drops or controller restarts.
        let reconnected: AuthenticatedClient | null = null;
        while (!stopped) {
          await delay(20);
          if (stopped) break;
          reconnected = await connectSimulatedPrpPeer({
            connectUrl,
            token: leaseToken,
            identity,
            runnerVersion,
            runnerDigest,
            ackedSourceSeq: sourceSeq,
          }).catch(() => null);
          if (reconnected) break;
        }
        if (!reconnected) break;
        client = reconnected;
        currentClient = client;
        if (client.leaseToken) leaseToken = client.leaseToken;
        continue;
      }
      if (frame.kind === "command") {
        const action = await handleCommand(frame.payload as Record<string, unknown>);
        if (action === "exit") return { code: 0, signal: null, stdout: "", stderr: "" };
      } else if (frame.kind === "ping") {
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
      }
    }
    return { code: 0, signal: null, stdout: "", stderr: "" };
  })().finally(() => {
    stopped = true;
    currentClient?.socket.destroy();
    (fakeChild as { exitCode: number | null }).exitCode = 0;
    fakeChild.emit("exit", 0, null);
  });

  return {
    child: fakeChild,
    completion,
    disconnectActiveSocket: () => currentClient?.socket.destroy(),
    stop: () => {
      stopped = true;
      currentClient?.socket.destroy();
    },
  };
}

function storeSourceEvent(committed: PrpEvent[], value: PrpEvent) {
  const source = () =>
    committed.filter(
      (event) => event.runId === value.runId && event.sourceInstanceId === value.sourceInstanceId,
    );
  const existing = source().find(
    (event) => event.sourceEventId === value.sourceEventId || event.sourceSeq === value.sourceSeq,
  );
  if (!existing) committed.push(structuredClone(value));
  const stored = new Set(source().map((event) => event.sourceSeq));
  let highestContiguousSourceSeq = 0;
  while (stored.has(highestContiguousSourceSeq + 1)) highestContiguousSourceSeq += 1;
  return {
    cursor: value.sourceSeq,
    highestContiguousSourceSeq,
    disposition: existing ? ("duplicate" as const) : ("committed" as const),
  };
}

function buildExecutionInput(
  harness: HarnessFamily,
  root: string,
  companyId: string,
  runId: string,
  normalizedSessionId: string,
  prompt: string,
): NativeExecutionInput {
  const contract = {
    id: "contract-warm-rtt",
    sha256: sha("contract-warm-rtt"),
    schemaVersion: "paperclip.completion-contract.v1" as const,
    contract: {
      revision: "warm-rtt-v1",
      objective: "Respond and finish quickly.",
      criteria: [{ id: "objective", requirement: "Respond and finish quickly." }],
    },
  };
  if (harness === "acpx") {
    const qualified = resolveQualifiedAcpxProfile("claude", "explicit-source-model");
    return {
      schema: "paperclip.native-execution-input.v1",
      binding: {
        companyId,
        agentId: "agent-warm-rtt",
        issueId: "issue-warm-rtt",
        runId,
        executionWorkspaceId: "workspace-warm-rtt",
      },
      task: {
        identifier: "WARM-1",
        title: "Warm attach RTT",
        description: null,
        prompt,
        workMode: "standard",
      },
      workspace: { cwd: root, repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId,
        driverKind: "acpx_runtime",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
      provider: {
        kind: "acpx",
        agent: "claude",
        model: "explicit-source-model",
        permissionPolicy: "interactive",
        profile: {
          driverKind: qualified.driverKind,
          protocolVersion: qualified.protocolVersion,
          acpxVersion: qualified.acpxVersion,
          agent: qualified.agent,
          agentProfileVersion: qualified.agentProfileVersion,
          agentServerPackage: qualified.agentServerPackage,
          agentServerVersion: qualified.agentServerVersion,
          agentRuntimePackage: qualified.agentRuntimePackage,
          agentRuntimeVersion: qualified.agentRuntimeVersion,
          commandDigest: qualified.commandDigest,
        },
      },
      completionContract: contract,
      interactionResponses: [],
      credentialBindings: [],
    };
  }
  if (harness === "opencode") {
    return {
      schema: "paperclip.native-execution-input.v1",
      binding: {
        companyId,
        agentId: "agent-warm-rtt",
        issueId: "issue-warm-rtt",
        runId,
        executionWorkspaceId: "workspace-warm-rtt",
      },
      task: {
        identifier: "WARM-1",
        title: "Warm attach RTT",
        description: null,
        prompt,
        workMode: "standard",
      },
      workspace: { cwd: root, repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId,
        driverKind: "opencode_server",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
      provider: {
        kind: "opencode",
        model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
      },
      completionContract: contract,
      interactionResponses: [],
      credentialBindings: [],
    };
  }
  return {
    schema: "paperclip.native-execution-input.v1",
    binding: {
      companyId,
      agentId: "agent-warm-rtt",
      issueId: "issue-warm-rtt",
      runId,
      executionWorkspaceId: "workspace-warm-rtt",
    },
    task: {
      identifier: "WARM-1",
      title: "Warm attach RTT",
      description: null,
      prompt,
      workMode: "standard",
    },
    workspace: { cwd: root, repoUrl: null, repoRef: null, branchName: null },
    session: {
      normalizedSessionId,
      driverKind: "codex_app_server",
      protocolVersion: 1,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    },
    provider: {
      kind: "codex",
      model: "gpt-5.4",
    },
    completionContract: contract,
    interactionResponses: [],
    credentialBindings: [],
  };
}

async function runSimulatedRemoteWarmBenchmark(
  harness: HarnessFamily,
  warmSampleCount = 3,
): Promise<{ samples: WarmTurnSample[]; prepareLaunchCalls: number; snapshotProbeCalls: number }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `warm-runner-attach-sim-${harness}-`)));
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true, mode: 0o700 });

  let activeAuthority: DurablePrpControlPlane | null = null;
  const server = createServer();
  server.on("upgrade", (request, socket, head) =>
    activeAuthority ? activeAuthority.handleUpgrade(request, socket, "/runner", head) : socket.destroy(),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture listener");

  let measuringWarmTurn = false;
  let remoteRpcCount = 0;
  let persistCallbackCount = 0;
  let remoteRpcCountAtSubmit: number | null = null;
  let persistCallbackCountAtSubmit: number | null = null;
  let prepareLaunchCalls = 0;
  let snapshotProbeCalls = 0;
  let currentTransportAttachMs = 0;
  let currentAttachStepsMs: Record<string, number> = {};
  let turnStartDispatchedAtMs: number | null = null;

  const simulateRemoteRpc = async (count = 1) => {
    for (let i = 0; i < count; i += 1) {
      if (measuringWarmTurn) remoteRpcCount += 1;
      await delay(REMOTE_RPC_RTT_MS);
    }
  };
  const simulatePersistCallback = async () => {
    if (measuringWarmTurn) persistCallbackCount += 1;
    await delay(PERSIST_CALLBACK_RTT_MS);
  };

  const patchedAuthorities = new WeakSet<DurablePrpControlPlane>();
  const companyId = `company-sim-${harness}`;
  const normalizedSessionId = `session-sim-${harness}`;
  const initialIdentity: DurableRecoveryIdentity = {
    runnerInstanceId: `runner-sim-${harness}`,
    environmentLeaseId: `lease-sim-${harness}`,
    runId: "run-1",
    normalizedSessionId,
    turnId: "turn-1",
    itemId: "item-1",
  };

  const prepareLaunch = async (
    requirements: RunnerProviderLaunchRequirements,
  ): Promise<PreparedRunnerProviderLaunch> => {
    prepareLaunchCalls += 1;
    if (measuringWarmTurn) {
      await simulateRemoteRpc(UNOPTIMIZED_PREPARE_REMOTE_RPCS);
      await simulatePersistCallback();
    }
    return {
      configurationId: `cfg-${harness}-${runnerLaunchRequirementsDigest(requirements).slice(7, 23)}`,
      requirementsDigest: runnerLaunchRequirementsDigest(requirements),
      provider: createRunnerProviderLaunch(requirements, {
        options: { codexArgs: [] },
        root,
        cwd: workspace,
        codexHome: join(root, "codex-home"),
        codexCommand: "/guest/codex",
        providerNodeCommand: process.execPath,
        opencodeProxyPath: "/guest/opencode-proxy.cjs",
        acpxSidecarPath: "/guest/acpx-sidecar.cjs",
      }),
    };
  };

  const controlPlaneRegistration: NonNullable<
    CapabilityRunnerdCodexTransportOptions["controlPlaneRegistration"]
  > = async (authority) => {
    await simulatePersistCallback();
    activeAuthority = authority;
    if (!patchedAuthorities.has(authority)) {
      patchedAuthorities.add(authority);
      authority.setCheckpointPersistence(async () => {});
      const originalQueueCommand = authority.queueCommand.bind(authority);
      authority.queueCommand = ((type, payload, commandId, deliverImmediately) => {
        if (type === "session.snapshot" && (payload as Record<string, unknown> | undefined)?.quiesceForWarmAttach === true) {
          snapshotProbeCalls += 1;
        }
        if (measuringWarmTurn && type === "turn.start" && turnStartDispatchedAtMs === null) {
          turnStartDispatchedAtMs = performance.now();
          remoteRpcCountAtSubmit = remoteRpcCount;
          persistCallbackCountAtSubmit = persistCallbackCount;
        }
        return originalQueueCommand(type, payload, commandId, deliverImmediately);
      }) as typeof authority.queueCommand;
    }
    let endpointReady: Promise<string> | null = null;
    const fetchEndpoint = async () => {
      await simulateRemoteRpc(1);
      return `ws://127.0.0.1:${address.port}/runner`;
    };
    return {
      connectUrl: `ws://127.0.0.1:${address.port}/runner`,
      prefetchEndpoint: () => {
        endpointReady ??= fetchEndpoint();
      },
      activate: async () => {
        await (endpointReady ?? fetchEndpoint());
      },
      release: vi.fn(),
      checkpoint: vi.fn(),
    };
  };

  const bundle = createCapabilityRunnerdCodexTransport({
    provider: harness,
    ...(harness === "acpx" ? { acpxAgent: "claude" } : {}),
    runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
    stateDirectory: join(root, "state"),
    prpIdentity: initialIdentity,
    lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    runnerReconnectGraceMs: 5_000,
    prepareLaunch,
    controlPlaneRegistration,
    measureOperation: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (measuringWarmTurn && (name === "runner.transport.attach" || name.startsWith("runner.attach."))) {
        const started = performance.now();
        try {
          return await fn();
        } finally {
          const elapsed = performance.now() - started;
          if (name === "runner.transport.attach") currentTransportAttachMs = elapsed;
          else currentAttachStepsMs[name] = Math.round(elapsed * 10) / 10;
        }
      }
      return fn();
    },
    runnerProcessLauncher: (spec) =>
      startSimulatedRemoteRunnerd(spec, {
        harness,
        onRemoteCommandRpc: async (commandType) => {
          if (measuringWarmTurn && (commandType === "run.attach" || commandType === "session.snapshot" || commandType === "turn.start")) {
            await simulateRemoteRpc(1);
          }
        },
      }),
  });

  let retainedSession = null as NativeSession | null;
  const committed: PrpEvent[] = [];
  const samples: WarmTurnSample[] = [];

  try {
    const runSingleTurn = async (turnNumber: number, warm: boolean) => {
      const runId = `run-${turnNumber}`;
      const execution = buildExecutionInput(
        harness,
        workspace,
        companyId,
        runId,
        normalizedSessionId,
        `Warm turn ${turnNumber}`,
      );
      const backend = createNativeSessionBackend(execution, {
        codexTransportFactory: () => bundle.transport,
        environment: { PAPERCLIP_WORKSPACE_CWD: workspace },
        dynamicTools: [],
      });

      let queuedBatchResolvers: Array<() => void> = [];
      const pipelinedEventTypes = new Set<PrpEvent["eventType"]>(["item.delta", "run.attached"]);

      const flushBatch = () => {
        if (queuedBatchResolvers.length === 0) return;
        const batch = queuedBatchResolvers;
        queuedBatchResolvers = [];
        void simulatePersistCallback().then(() => {
          for (const resolveItem of batch) resolveItem();
        });
      };

      const port: ControlPlanePort = {
        pipelinesStreamingEvents: true,
        pipelinedEventTypes,
        flushStreamingEvents: flushBatch,
        async openRun() {
          await simulatePersistCallback();
        },
        async checkpointSession(_snapshot: PersistedNativeSession) {
          await simulatePersistCallback();
        },
        async appendEvent(event, options) {
          const prp = event as PrpEvent;
          if (options?.streaming && pipelinedEventTypes.has(prp.eventType)) {
            await new Promise<void>((resolveQueued) => {
              queuedBatchResolvers.push(resolveQueued);
            });
            return storeSourceEvent(committed, prp);
          }
          flushBatch();
          await simulatePersistCallback();
          return storeSourceEvent(committed, prp);
        },
        async replayEvents({ runId: replayRunId, sourceInstanceId, afterSourceSeq, limit }) {
          const events = committed
            .filter(
              (event) =>
                event.runId === replayRunId &&
                event.sourceInstanceId === sourceInstanceId &&
                event.sourceSeq > afterSourceSeq,
            )
            .slice(0, limit);
          return {
            events,
            highestContiguousSourceSeq: events.at(-1)?.sourceSeq ?? afterSourceSeq,
          };
        },
        async completeRun() {},
      };

      measuringWarmTurn = warm;
      remoteRpcCount = 0;
      persistCallbackCount = 0;
      remoteRpcCountAtSubmit = null;
      persistCallbackCountAtSubmit = null;
      currentTransportAttachMs = 0;
      currentAttachStepsMs = {};
      turnStartDispatchedAtMs = null;
      const startedAtMs = performance.now();

      const outcome = await executeNativeSession({
        input: execution,
        backend,
        ...(retainedSession ? { existingSession: retainedSession } : {}),
        keepSessionOpen: true,
        onSession: (next) => {
          retainedSession = next;
        },
        resolveMissingResult: async () => makeStructuredRunResult(`Turn ${turnNumber} completed`),
        onSessionAdmission: async () => {
          await simulatePersistCallback();
        },
        controlPlane: port,
        runnerInstanceId: initialIdentity.runnerInstanceId,
        controlPlaneInstanceId: "control-warm-rtt",
        turnTimeoutMs: 3_000,
      });

      measuringWarmTurn = false;
      expect(outcome.terminal.runTerminalState).toBe("succeeded");
      expect(retainedSession).not.toBeNull();

      if (warm) {
        const submitAtMs = turnStartDispatchedAtMs ?? performance.now();
        samples.push({
          turnIndex: turnNumber,
          startupToTurnSubmitMs: Math.round((submitAtMs - startedAtMs) * 10) / 10,
          transportAttachMs: Math.round(currentTransportAttachMs * 10) / 10,
          attachStepsMs: { ...currentAttachStepsMs },
          remoteRpcCount: remoteRpcCountAtSubmit ?? remoteRpcCount,
          persistCallbackCount: persistCallbackCountAtSubmit ?? persistCallbackCount,
        });
      }
    };

    await runSingleTurn(1, false);
    // Run one unmeasured warm turn to settle V8 JIT compilation of the warm-attach path
    // before collecting the measured warm sample window.
    await runSingleTurn(2, false);
    for (let i = 0; i < warmSampleCount; i += 1) {
      await runSingleTurn(i + 3, true);
    }

    return { samples, prepareLaunchCalls, snapshotProbeCalls };
  } finally {
    measuringWarmTurn = false;
    await retainedSession?.close({ reason: "benchmark complete" }).catch(() => undefined);
    await bundle.transport.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}

describe("warm runner attach -> turn.submit under simulated 80ms remote RPC + 50ms persist RTT", () => {
  it.each(["codex", "opencode", "acpx"] as const)(
    "reaches runner.turn.submit in <250ms across warm follow-up turns on %s",
    async (harness) => {
      const { samples, prepareLaunchCalls, snapshotProbeCalls } = await runSimulatedRemoteWarmBenchmark(harness, 5);
      console.info(
        `[warm-runner-attach:sim:${harness}] prepareLaunchCalls=${prepareLaunchCalls} snapshotProbeCalls=${snapshotProbeCalls} samples=${JSON.stringify(samples)}`,
      );
      expect(samples).toHaveLength(5);
      expect(prepareLaunchCalls).toBe(1);
      expect(snapshotProbeCalls).toBe(0);
      const sortedAttach = samples.map((sample) => sample.transportAttachMs).sort((a, b) => a - b);
      const sortedSubmit = samples.map((sample) => sample.startupToTurnSubmitMs).sort((a, b) => a - b);
      const medianAttachMs = sortedAttach[Math.floor(sortedAttach.length / 2)]!;
      const medianSubmitMs = sortedSubmit[Math.floor(sortedSubmit.length / 2)]!;
      expect(medianAttachMs).toBeLessThan(225);
      expect(medianSubmitMs).toBeLessThan(250);
      for (const sample of samples) {
        expect(sample.remoteRpcCount).toBeLessThanOrEqual(2);
      }
    },
    45_000,
  );

  it("pipelines CapabilityLiveSession store save across turn/start on warm follow-up turns (<250ms)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "warm-live-session-rtt-")));
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    let activeAuthority: DurablePrpControlPlane | null = null;
    const server = createServer();
    server.on("upgrade", (request, socket, head) => {
      if (!activeAuthority) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      activeAuthority.handleUpgrade(request, socket, "/runner", head);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture listener");

    let measuring = false;
    let holdNextTurn = false;
    let failNextBindingSave = false;
    const stoppedProviderTurns: Array<string | null> = [];
    let turnStartAtMs = 0;
    const patched = new WeakSet<DurablePrpControlPlane>();
    const savedRecords: CapabilityLiveSessionSnapshot[] = [];

    const bundle = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
      stateDirectory: join(root, "state"),
      prpIdentity: {
        runnerInstanceId: "live-session-runner",
        environmentLeaseId: "live-session-lease",
        runId: "run-live-1",
        normalizedSessionId: "live-session-1",
        turnId: "turn-live-1",
        itemId: "item-live-1",
      },
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      prepareLaunch: async (requirements) => {
        if (measuring) await delay(UNOPTIMIZED_PREPARE_REMOTE_RPCS * REMOTE_RPC_RTT_MS);
        return {
          configurationId: `cfg-live-${runnerLaunchRequirementsDigest(requirements).slice(7, 23)}`,
          requirementsDigest: runnerLaunchRequirementsDigest(requirements),
          provider: createRunnerProviderLaunch(requirements, {
            options: { codexArgs: [] },
            root,
            cwd: workspace,
            codexHome: join(root, "codex-home"),
            codexCommand: "/guest/codex",
            providerNodeCommand: process.execPath,
            opencodeProxyPath: "",
            acpxSidecarPath: "",
          }),
        };
      },
      controlPlaneRegistration: async (authority) => {
        if (measuring) await delay(PERSIST_CALLBACK_RTT_MS);
        activeAuthority = authority;
        if (!patched.has(authority)) {
          patched.add(authority);
          authority.setCheckpointPersistence(async () => {});
          const orig = authority.queueCommand.bind(authority);
          authority.queueCommand = ((type, payload, commandId, deliverImmediately) => {
            if (measuring && type === "turn.start" && turnStartAtMs === 0) {
              turnStartAtMs = performance.now();
            }
            return orig(type, payload, commandId, deliverImmediately);
          }) as typeof authority.queueCommand;
        }
        return {
          connectUrl: `ws://127.0.0.1:${address.port}/runner`,
          release: vi.fn(),
          checkpoint: vi.fn(),
        };
      },
      runnerProcessLauncher: (spec) =>
        startSimulatedRemoteRunnerd(spec, {
          harness: "codex",
          holdTurnUntilStop: () => holdNextTurn,
          onTurnStop: (stoppedId) => {
            stoppedProviderTurns.push(stoppedId);
          },
          onRemoteCommandRpc: async (commandType) => {
            if (measuring && (commandType === "run.attach" || commandType === "turn.start")) {
              await delay(REMOTE_RPC_RTT_MS);
            }
          },
        }),
    });

    const liveService = new CapabilityLiveSessionService({
      store: {
        save: async (record) => {
          if (failNextBindingSave) {
            failNextBindingSave = false;
            await delay(25);
            throw new Error("simulated_binding_save_failure");
          }
          if (measuring) await delay(PERSIST_CALLBACK_RTT_MS);
          savedRecords.push(record);
        },
        load: async () => savedRecords.at(-1) ?? null,
        delete: async () => undefined,
      },
      transportFactory: () => bundle,
    });
    const session = await liveService.create({
      provider: "codex",
      workingDirectory: workspace,
      requestedModel: "gpt-5.4",
    });

    try {
      await session.sendMessage("Prime turn 1");
      await session.sendMessage("Warm JIT prime turn 2");

      measuring = true;
      turnStartAtMs = 0;
      const startedAt = performance.now();
      await session.sendMessage("Warm turn 3");
      measuring = false;

      const submitElapsedMs = turnStartAtMs - startedAt;
      expect(submitElapsedMs).toBeGreaterThan(0);
      expect(submitElapsedMs).toBeLessThan(250);

      // If the pipelined binding save rejects AFTER turn/start was accepted by the provider,
      // CapabilityLiveSession interrupts and reconciles the active provider turn before releasing admission!
      holdNextTurn = true;
      failNextBindingSave = true;
      await expect(session.sendMessage("Warm turn 4 with failing binding save")).rejects.toThrow(
        "simulated_binding_save_failure",
      );
      holdNextTurn = false;
      expect(stoppedProviderTurns).toHaveLength(1);
      expect(session.snapshot().activeTurnId).toBeNull();
    } finally {
      await session.shutdown("done").catch(() => undefined);
      await bundle.transport.close().catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("coalesces multi-packet run.attach notices into a single checkpoint flush while preserving durable handoff boundaries", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "warm-attach-burst-coalesce-")));
    const identity: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-coalesce",
      environmentLeaseId: "lease-coalesce",
      runId: "run-coalesce-1",
      normalizedSessionId: "session-coalesce",
      turnId: "turn-coalesce-1",
      itemId: "item-coalesce-1",
    };
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion: TEST_RUNNER_VERSION,
      expectedRunnerDigest: TEST_RUNNER_DIGEST,
    });
    const flushes: DurablePrpCheckpoint[] = [];
    core.setCheckpointPersistence(async (checkpoint) => {
      await delay(PERSIST_CALLBACK_RTT_MS);
      flushes.push(checkpoint);
    });
    let client: AuthenticatedClient | null = null;
    let rotatedClient: AuthenticatedClient | null = null;
    try {
      await core.start();
      client = await connectSimulatedPrpPeer({
        connectUrl: core.connectUrl,
        token: core.issueBootstrapTicket(),
        identity,
        runnerVersion: TEST_RUNNER_VERSION,
        runnerDigest: TEST_RUNNER_DIGEST,
      });
      const leaseToken = client.leaseToken!;
      const nextIdentity: DurableRecoveryIdentity = {
        ...identity,
        runId: "run-coalesce-2",
        turnId: "turn-coalesce-2",
        itemId: "item-coalesce-2",
      };
      const attachCmd = core.queueCommand(
        "run.attach",
        {
          provider: { provider: "codex" },
          paperclipNextAuthority: {
            identity: nextIdentity,
            connection: { mode: "connect", connectUrl: core.connectUrl },
          },
        },
        "cmd_attach_multipacket",
        true,
      );
      const sentAttach = await receiveSecure(client, 5_000);
      expect(sentAttach).toMatchObject({ kind: "command", payload: { commandId: attachCmd.commandId } });

      const flushesBeforeNotices = flushes.length;
      // Deliver each notice in a separate tick so queuedInboundFrames === 1 on every read.
      for (const [seq, eventType] of [
        [1, "session.started"],
        [2, "session.resumed"],
        [3, "run.attached"],
      ] as const) {
        sendSecure(client, makePrpEventEnvelope(identity, seq, eventType, { provider: "codex" }));
        if (eventType !== "run.attached") await delay(1);
      }
      const cumulativeAck = await receiveSecure(client, 5_000);
      expect(cumulativeAck).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 3 } });
      expect(flushes.length - flushesBeforeNotices).toBe(1);

      sendSecure(client, {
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
      });
      const resultAck = await receiveSecure(client, 5_000);
      expect(resultAck?.kind).toBe("command_result_ack");
      const transition = (resultAck!.payload as Record<string, unknown>).warmTransition as {
        transitionId: string;
      };
      client.socket.destroy();

      const flushesBeforeReconnect = flushes.length;
      rotatedClient = await connectSimulatedPrpPeer({
        connectUrl: core.connectUrl,
        token: leaseToken,
        identity: nextIdentity,
        runnerVersion: TEST_RUNNER_VERSION,
        runnerDigest: TEST_RUNNER_DIGEST,
        warmTransitionId: transition.transitionId,
      });
      // Preserves the `activated` durable crash-recovery boundary on welcome.
      expect(flushes.length - flushesBeforeReconnect).toBe(1);

      sendSecure(rotatedClient, {
        protocol: "paperclip.runner",
        version: 1,
        envelopeId: `act_${transition.transitionId}`,
        kind: "warm_transition_activated",
        ...nextIdentity,
        connectionId: rotatedClient.welcome.connectionId,
        connectionLeaseId: rotatedClient.welcome.connectionLeaseId,
        sentAt: new Date().toISOString(),
        payload: { transitionId: transition.transitionId },
      });
      const activatedAck = await receiveSecure(rotatedClient, 5_000);
      expect(activatedAck).toMatchObject({
        kind: "warm_transition_activated_ack",
        payload: { transitionId: transition.transitionId },
      });
      expect(flushes.length - flushesBeforeReconnect).toBe(2);
    } finally {
      client?.socket.destroy();
      rotatedClient?.socket.destroy();
      await core.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("invalidates cached prepareLaunch on policy/credential changes, commits authorizeRunnerAdoption before run.attach, and survives controller restarts", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "warm-attach-invariants-")));
    let activeAuthority = null as DurablePrpControlPlane | null;
    const server = createServer();
    server.on("upgrade", (request, socket, head) => {
      if (!activeAuthority) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      activeAuthority.handleUpgrade(request, socket, "/runner", head);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture listener");

    let prepareCalls = 0;
    let snapshotCalls = 0;
    let peerHandle = null as ReturnType<typeof startSimulatedRemoteRunnerd> | null;
    let runAttachSeenWhilePrepareInFlight = false;
    let prepareOverlappedWithRegistration = false;
    let prepareInFlight = false;
    let registrationInFlight = false;
    const durableConfigsAtRunAttach = new Map<string, { coreConfigId: string | undefined; storeConfigId: string | undefined }>();
    const authorizeRunnerAdoption = vi.fn(async () => undefined);

    // 1. Test authorizeRunnerAdoption overlap with registration AND durable commit BEFORE run.attach.
    const overlapStateDir = join(root, "state-overlap");
    const createAdoptedOwner = (options?: {
      adoptExistingRunner?: boolean;
      identity?: DurableRecoveryIdentity;
      baseInstructions?: string;
      runnerReconnectGraceMs?: number;
    }) =>
      createCapabilityRunnerdCodexTransport({
        provider: "acpx",
        acpxAgent: "copilot",
        acpxCandidateProfile: "copilot",
        runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
        stateDirectory: overlapStateDir,
        prpIdentity: options?.identity ?? {
          runnerInstanceId: "runner-inv-1",
          environmentLeaseId: "lease-inv-1",
          runId: "run-1",
          normalizedSessionId: "session-inv-1",
          turnId: "turn-1",
          itemId: "item-1",
        },
        ...(options?.adoptExistingRunner
          ? {
              adoptExistingRunner: {
                pid: null,
                processGroupId: null,
                startedAt: null,
                isAlive: () => peerHandle !== null && peerHandle.child.exitCode === null,
              },
              resumeProviderSession: {
                driverSessionId: "thread_acpx_1",
                providerSessionId: "prov_acpx_1",
              },
            }
          : {}),
        ...(options?.baseInstructions !== undefined ? { baseInstructions: options.baseInstructions } : {}),
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        runnerReconnectGraceMs: options?.runnerReconnectGraceMs ?? 2_000,
        authorizeRunnerAdoption,
        prepareLaunch: async (requirements) => {
          prepareCalls += 1;
          if (prepareCalls > 1) {
            prepareInFlight = true;
            if (registrationInFlight) prepareOverlappedWithRegistration = true;
            await delay(60);
            if (registrationInFlight) prepareOverlappedWithRegistration = true;
            prepareInFlight = false;
          }
          return {
            configurationId: `cfg-inv-${prepareCalls}`,
            requirementsDigest: runnerLaunchRequirementsDigest(requirements),
            provider: createRunnerProviderLaunch(requirements, {
              options: {},
              root,
              cwd: root,
              codexHome: root,
              codexCommand: "",
              providerNodeCommand: process.execPath,
              opencodeProxyPath: "",
              acpxSidecarPath: "/guest/acpx-sidecar.cjs",
            }),
          };
        },
        controlPlaneRegistration: async (authority) => {
          registrationInFlight = true;
          if (prepareInFlight) prepareOverlappedWithRegistration = true;
          await delay(30);
          registrationInFlight = false;
          activeAuthority = authority;
          const orig = authority.queueCommand.bind(authority);
          authority.queueCommand = ((type, payload, commandId, deliverImmediately) => {
            if (type === "session.snapshot" && (payload as Record<string, unknown> | undefined)?.quiesceForWarmAttach === true) {
              snapshotCalls += 1;
            }
            if (type === "run.attach") {
              if (prepareInFlight) {
                runAttachSeenWhilePrepareInFlight = true;
              }
              const nextAuthority = (payload as Record<string, unknown> | undefined)?.paperclipNextAuthority as
                | { identity?: DurableRecoveryIdentity }
                | undefined;
              if (nextAuthority?.identity) {
                const target = nextAuthority.identity;
                durableConfigsAtRunAttach.set(target.runId, {
                  coreConfigId: authority.preparedLaunchConfigurationId(target),
                  storeConfigId: new RunnerLaunchPreparationStore(overlapStateDir).load(target)?.prepared.configurationId,
                });
              }
            }
            return orig(type, payload, commandId, deliverImmediately);
          }) as typeof authority.queueCommand;
          return {
            connectUrl: `ws://127.0.0.1:${address.port}/runner`,
            release: vi.fn(),
            checkpoint: vi.fn(),
          };
        },
        runnerProcessLauncher: (spec) => {
          peerHandle = startSimulatedRemoteRunnerd(spec, {
            harness: "acpx",
            onRemoteCommandRpc: async () => undefined,
          });
          return peerHandle;
        },
      });

    const adoptedOwnerBundle = createAdoptedOwner();
    let recoveredAdoptedBundle: ReturnType<typeof createAdoptedOwner> | null = null;
    let standardAcpxBundle: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
    let recoveredStandardAcpxBundle: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;

    try {
      const openedAdopted = await adoptedOwnerBundle.transport.request("thread/start", {
        cwd: root,
        model: "explicit-source-model",
        baseInstructions: "Initial instructions.",
        dynamicTools: [],
      });
      const doneTurn1 = (async () => {
        for await (const note of adoptedOwnerBundle.transport.notifications()) {
          if (note.method === "turn/completed") break;
        }
      })();
      await adoptedOwnerBundle.transport.request("turn/start", {
        input: [{ type: "text", text: "Turn 1" }],
      });
      await doneTurn1;

      // Same instructions with authorizeRunnerAdoption -> overlaps prepareLaunch with registration
      // AND commits configurationId durably BEFORE run.attach!
      await adoptedOwnerBundle.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
        currentRunGrant: { runtimeContext: null, instructions: "Initial instructions." },
      });
      expect(prepareCalls).toBe(2);
      expect(snapshotCalls).toBe(0);
      expect(prepareOverlappedWithRegistration).toBe(true);
      expect(runAttachSeenWhilePrepareInFlight).toBe(false);
      expect(durableConfigsAtRunAttach.get("run-2")).toEqual({
        coreConfigId: "cfg-inv-2",
        storeConfigId: "cfg-inv-2",
      });

      const doneTurn2 = (async () => {
        for await (const note of adoptedOwnerBundle.transport.notifications()) {
          if (note.method === "turn/completed") break;
        }
      })();
      await adoptedOwnerBundle.transport.request("turn/start", {
        input: [{ type: "text", text: "Turn 2" }],
      });
      await doneTurn2;

      // Changed instructions -> cache miss, runs full prepareLaunch BEFORE run.attach!
      runAttachSeenWhilePrepareInFlight = false;
      await adoptedOwnerBundle.transport.attachRun!({
        runId: "run-3",
        turnId: "turn-3",
        itemId: "item-3",
        currentRunGrant: { runtimeContext: null, instructions: "Updated instructions for run-3!" },
      });
      expect(prepareCalls).toBe(3);
      expect(runAttachSeenWhilePrepareInFlight).toBe(false);

      // Disconnected socket before attachRun -> reconnects and falls back cleanly to session.snapshot readiness probes!
      await delay(15);
      peerHandle!.disconnectActiveSocket();
      await delay(5);
      await adoptedOwnerBundle.transport.attachRun!({
        runId: "run-4",
        turnId: "turn-4",
        itemId: "item-4",
        currentRunGrant: { runtimeContext: null, instructions: "Updated instructions for run-3!" },
      });
      expect(snapshotCalls).toBeGreaterThanOrEqual(2);
      expect(durableConfigsAtRunAttach.get("run-4")).toEqual({
        coreConfigId: "cfg-inv-4",
        storeConfigId: "cfg-inv-4",
      });

      // Controller restart on run-4 recovers prepared configurationId for authorizeRunnerAdoption
      // without throwing runner_launch_recovery_configuration_unavailable!
      activeAuthority = null;
      await adoptedOwnerBundle.detachControllerForRestart();
      peerHandle!.disconnectActiveSocket();
      recoveredAdoptedBundle = createAdoptedOwner({
        adoptExistingRunner: true,
        runnerReconnectGraceMs: 10_000,
        baseInstructions: "Updated instructions for run-3!",
        identity: {
          runnerInstanceId: "runner-inv-1",
          environmentLeaseId: "lease-inv-1",
          runId: "run-4",
          normalizedSessionId: "session-inv-1",
          turnId: "turn-4",
          itemId: "item-4",
        },
      });
      await expect(
        recoveredAdoptedBundle.transport.request("thread/read", {
          threadId: (openedAdopted.thread as { id: string }).id,
        }),
      ).resolves.toMatchObject({
        thread: { id: "thread_acpx_1", sessionId: "prov_acpx_1" },
      });
      expect(authorizeRunnerAdoption).toHaveBeenCalledWith(
        "cfg-inv-4",
        expect.objectContaining({ runId: "run-4", normalizedSessionId: "session-inv-1" }),
      );
      await recoveredAdoptedBundle.transport.close();
      recoveredAdoptedBundle = null;

      // 2. Standard ACPX owner (without authorizeRunnerAdoption): skips prepareLaunch on an MCP-only
      // cached warm attach while persisting the updated MCP binding for restart recovery, preserves B's
      // active recovery record if C's changed-config attach fails, and cleanly retargets provider.runId!
      let standardAcpxPrepareCalls = 0;
      let failNextStandardRunAttach = false;
      const recoveredDescriptors: PreparedRunnerProviderLaunch[] = [];
      const stdAcpxStateDir = join(root, "state-acpx-restart");
      const skillRoot = join(root, "skills");
      const instructionRoot = join(root, "instructions");
      await mkdir(skillRoot, { recursive: true, mode: 0o700 });
      await mkdir(instructionRoot, { recursive: true, mode: 0o700 });
      await writeFile(join(instructionRoot, "AGENTS.md"), "# Agent\n", { mode: 0o600 });
      const initialMcpContext = assignedRuntimeContext(skillRoot, instructionRoot);
      const { aggregateDigest: _initialAgg, ...mcpContextBase } = initialMcpContext;
      const rotatedMcpBase = {
        ...mcpContextBase,
        mcp: { assignmentSetId: "assigned-rotated", digest: "2".repeat(64), bindingId: "binding-rotated-run2" },
      };
      const rotatedMcpContext: NativeRuntimeContextSnapshot = {
        ...rotatedMcpBase,
        aggregateDigest: canonicalNativeRuntimeContextDigest(rotatedMcpBase),
      };
      const createStandardAcpx = (options?: {
        identity?: DurableRecoveryIdentity;
        runtimeContext?: NativeRuntimeContextSnapshot | null;
      }) =>
        createCapabilityRunnerdCodexTransport({
          provider: "acpx",
          acpxAgent: "claude",
          runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
          stateDirectory: stdAcpxStateDir,
          runtimeContext: options?.runtimeContext !== undefined ? options.runtimeContext : initialMcpContext,
          prpIdentity: options?.identity ?? {
            runnerInstanceId: "runner-acpx-std",
            environmentLeaseId: "lease-acpx-std",
            runId: "run-1",
            normalizedSessionId: "session-acpx-std",
            turnId: "turn-1",
            itemId: "item-1",
          },
          ...(options?.identity
            ? {
                resumeProviderSession: {
                  driverSessionId: "thread_acpx_1",
                  providerSessionId: "prov_acpx_1",
                },
              }
            : {}),
          lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
          runnerReconnectGraceMs: 2_000,
          prepareLaunch: async (requirements, recovery) => {
            standardAcpxPrepareCalls += 1;
            if (recovery) {
              recoveredDescriptors.push(recovery);
              return recovery;
            }
            return {
              configurationId: `cfg-acpx-std-${standardAcpxPrepareCalls}`,
              requirementsDigest: runnerLaunchRequirementsDigest(requirements),
              provider: createRunnerProviderLaunch(requirements, {
                options: {},
                root,
                cwd: root,
                codexHome: root,
                codexCommand: "",
                providerNodeCommand: process.execPath,
                opencodeProxyPath: "",
                acpxSidecarPath: "/guest/acpx-sidecar.cjs",
              }),
            };
          },
          controlPlaneRegistration: async (authority) => {
            activeAuthority = authority;
            return {
              connectUrl: `ws://127.0.0.1:${address.port}/runner`,
              release: vi.fn(),
              checkpoint: vi.fn(),
            };
          },
          runnerProcessLauncher: (spec) =>
            startSimulatedRemoteRunnerd(spec, {
              harness: "acpx",
              failNextRunAttach: () => {
                if (!failNextStandardRunAttach) return false;
                return true;
              },
              onRemoteCommandRpc: async () => undefined,
            }),
        });

      standardAcpxBundle = createStandardAcpx();
      const openedStdAcpx = await standardAcpxBundle.transport.request("thread/start", {
        cwd: root,
        model: "explicit-source-model",
        baseInstructions: "Standard ACPX instructions.",
        dynamicTools: [],
      });
      const doneStdTurn1 = (async () => {
        for await (const note of standardAcpxBundle!.transport.notifications()) {
          if (note.method === "turn/completed") break;
        }
      })();
      await standardAcpxBundle.transport.request("turn/start", {
        input: [{ type: "text", text: "Turn 1" }],
      });
      await doneStdTurn1;
      expect(standardAcpxPrepareCalls).toBe(1);

      // MCP-only warm attach to run-2 STILL hits the preparation cache (skips remote prepareLaunch!)
      // while persisting the rotated MCP binding so controller restart recovers cleanly!
      await standardAcpxBundle.transport.attachRun!({
        runId: "run-2",
        turnId: "turn-2",
        itemId: "item-2",
        currentRunGrant: { runtimeContext: rotatedMcpContext, instructions: "Standard ACPX instructions." },
      });
      expect(standardAcpxPrepareCalls).toBe(1);

      // Suspend and simulate controller restart while attached to run-2 after the MCP-only cached attach;
      // fresh controller recovers run-2 with cfg-acpx-std-1, provider.runId === "run-2", and rotated MCP binding!
      await standardAcpxBundle.transport.close();
      standardAcpxBundle = null;
      recoveredStandardAcpxBundle = createStandardAcpx({
        runtimeContext: rotatedMcpContext,
        identity: {
          runnerInstanceId: "runner-acpx-std",
          environmentLeaseId: "lease-acpx-std",
          runId: "run-2",
          normalizedSessionId: "session-acpx-std",
          turnId: "turn-2",
          itemId: "item-2",
        },
      });
      await recoveredStandardAcpxBundle.transport.request("thread/read", {
        threadId: (openedStdAcpx.thread as { id: string }).id,
      });
      expect(recoveredDescriptors).toHaveLength(1);
      expect(recoveredDescriptors[0]?.configurationId).toBe("cfg-acpx-std-1");
      expect(recoveredDescriptors[0]?.provider.runId).toBe("run-2");
      expect(
        (recoveredDescriptors[0]?.provider.runtimeContext as { mcp: { bindingId: string } }).mcp.bindingId,
      ).toBe("binding-rotated-run2");

      // Complete a turn on run-2, cached-attach to run-3 with UNCHANGED MCP (reusing cfg-acpx-std-1 without disk rewrite),
      // then prepare run-4 with CHANGED instructions (cfg-acpx-std-3) whose run.attach fails:
      // run-3's active recovery record MUST survive in launch-preparation.json!
      const doneRecTurn2 = (async () => {
        for await (const note of recoveredStandardAcpxBundle!.transport.notifications()) {
          if (note.method === "turn/completed") break;
        }
      })();
      await recoveredStandardAcpxBundle.transport.request("turn/start", {
        input: [{ type: "text", text: "Turn on run-2" }],
      });
      await doneRecTurn2;
      await recoveredStandardAcpxBundle.transport.attachRun!({
        runId: "run-3",
        turnId: "turn-3",
        itemId: "item-3",
        currentRunGrant: { runtimeContext: rotatedMcpContext, instructions: "Standard ACPX instructions." },
      });
      expect(standardAcpxPrepareCalls).toBe(2);
      failNextStandardRunAttach = true;
      await expect(
        recoveredStandardAcpxBundle.transport.attachRun!({
          runId: "run-4-failed",
          turnId: "turn-4-failed",
          itemId: "item-4-failed",
          currentRunGrant: { runtimeContext: rotatedMcpContext, instructions: "Changed instructions for run-4!" },
        }),
      ).rejects.toThrow();
      failNextStandardRunAttach = false;
      expect(standardAcpxPrepareCalls).toBe(3);
      const preservedRun3 = new RunnerLaunchPreparationStore(stdAcpxStateDir).load({
        runnerInstanceId: "runner-acpx-std",
        environmentLeaseId: "lease-acpx-std",
        runId: "run-3",
        normalizedSessionId: "session-acpx-std",
        turnId: "turn-3",
        itemId: "item-3",
      });
      expect(preservedRun3?.prepared.configurationId).toBe("cfg-acpx-std-1");
      expect(preservedRun3?.prepared.provider.runId).toBe("run-3");

      // 3. Staged Codex attachment (`onStagedRunAttachment` without `prepareLaunch`):
      // if fast-path `run.attach` rejects transiently before warmTransition, retry rebinds
      // stagedRunAttachment.commandId cleanly without throwing "Staged run attachment command conflicts."!
      let failFirstStagedAttach = true;
      const stagedInvocations: string[] = [];
      const stagedCodexBundle = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
        stateDirectory: join(root, "state-staged-retry"),
        prpIdentity: {
          runnerInstanceId: "runner-staged-retry",
          environmentLeaseId: "lease-staged-retry",
          runId: "run-1",
          normalizedSessionId: "session-staged-retry",
          turnId: "turn-1",
          itemId: "item-1",
        },
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        onStagedRunAttachment: async (_core, stagedInfo) => {
          stagedInvocations.push(stagedInfo.targetIdentity.runId);
        },
        controlPlaneRegistration: async (authority) => {
          activeAuthority = authority;
          return {
            connectUrl: `ws://127.0.0.1:${address.port}/runner`,
            release: vi.fn(),
            checkpoint: vi.fn(),
          };
        },
        runnerProcessLauncher: (spec) =>
          startSimulatedRemoteRunnerd(spec, {
            harness: "codex",
            failNextRunAttach: () => {
              if (!failFirstStagedAttach) return false;
              failFirstStagedAttach = false;
              return true;
            },
            onRemoteCommandRpc: async () => undefined,
          }),
      });
      try {
        await stagedCodexBundle.transport.request("thread/start", {
          cwd: root,
          model: "gpt-5.4",
          dynamicTools: [],
        });
        const doneStaged1 = (async () => {
          for await (const note of stagedCodexBundle.transport.notifications()) {
            if (note.method === "turn/completed") break;
          }
        })();
        await stagedCodexBundle.transport.request("turn/start", {
          input: [{ type: "text", text: "Staged turn 1" }],
        });
        await doneStaged1;

        await stagedCodexBundle.transport.attachRun!({
          runId: "run-staged-2",
          turnId: "turn-staged-2",
          itemId: "item-staged-2",
        });
        expect(failFirstStagedAttach).toBe(false);
      } finally {
        await stagedCodexBundle.transport.close().catch(() => undefined);
      }

      // 4. Fresh ownership check before warm turn submission: if another controller takes
      // ownership while `prepareWakeAttachmentPrompt` / `getFirstTurnQueuedInput` waits
      // (after the early deferred checkpoint has already settled), `executeNativeSession`
      // performs a fresh fenced checkpoint right before `session.startTurn` and refuses to submit!
      let warmTurnStartDispatches = 0;
      const ownerFenceBundle = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
        stateDirectory: join(root, "state-owner-fence"),
        prpIdentity: {
          runnerInstanceId: "runner-owner-fence",
          environmentLeaseId: "lease-owner-fence",
          runId: "run-fence-1",
          normalizedSessionId: "session-owner-fence",
          turnId: "turn-fence-1",
          itemId: "item-fence-1",
        },
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        controlPlaneRegistration: async (authority) => {
          activeAuthority = authority;
          const orig = authority.queueCommand.bind(authority);
          authority.queueCommand = ((type, payload, commandId, deliverImmediately) => {
            if (type === "turn.start") warmTurnStartDispatches += 1;
            return orig(type, payload, commandId, deliverImmediately);
          }) as typeof authority.queueCommand;
          return {
            connectUrl: `ws://127.0.0.1:${address.port}/runner`,
            release: vi.fn(),
            checkpoint: vi.fn(),
          };
        },
        runnerProcessLauncher: (spec) =>
          startSimulatedRemoteRunnerd(spec, {
            harness: "codex",
            onRemoteCommandRpc: async () => undefined,
          }),
      });
      let retainedFenceSession = null as NativeSession | null;
      const fenceCommitted: PrpEvent[] = [];
      try {
        const exec1 = buildExecutionInput(
          "codex",
          root,
          "company-fence",
          "run-fence-1",
          "session-owner-fence",
          "Prime turn 1",
        );
        const backend1 = createNativeSessionBackend(exec1, {
          codexTransportFactory: () => ownerFenceBundle.transport,
          environment: { PAPERCLIP_WORKSPACE_CWD: root },
          dynamicTools: [],
        });
        await executeNativeSession({
          input: exec1,
          backend: backend1,
          keepSessionOpen: true,
          onSession: (next) => {
            retainedFenceSession = next;
          },
          resolveMissingResult: async () => makeStructuredRunResult("Prime turn 1 ok"),
          controlPlane: {
            async openRun() {},
            async checkpointSession() {},
            async appendEvent(event) {
              return storeSourceEvent(fenceCommitted, event as PrpEvent);
            },
            async replayEvents({ runId: replayRunId, sourceInstanceId, afterSourceSeq, limit }) {
              const events = fenceCommitted
                .filter(
                  (event) =>
                    event.runId === replayRunId &&
                    event.sourceInstanceId === sourceInstanceId &&
                    event.sourceSeq > afterSourceSeq,
                )
                .slice(0, limit);
              return {
                events,
                highestContiguousSourceSeq: events.at(-1)?.sourceSeq ?? afterSourceSeq,
              };
            },
            async completeRun() {},
          },
          runnerInstanceId: "runner-owner-fence",
          controlPlaneInstanceId: "control-owner-fence",
          turnTimeoutMs: 5_000,
        });
        expect(warmTurnStartDispatches).toBe(1);
        expect(retainedFenceSession).not.toBeNull();

        let takenOverWhileOnSessionPending = false;
        let run2Checkpoints = 0;
        const exec2 = buildExecutionInput(
          "codex",
          root,
          "company-fence",
          "run-fence-2",
          "session-owner-fence",
          "Warm turn 2 after takeover",
        );
        const backend2 = createNativeSessionBackend(exec2, {
          codexTransportFactory: () => ownerFenceBundle.transport,
          environment: { PAPERCLIP_WORKSPACE_CWD: root },
          dynamicTools: [],
        });
        let sessionPublished = false;
        let sessionPublishedBeforeAttachmentPrep = false;
        let onSessionResolved = false;
        let inputsSettledWhileOnSessionPending = false;
        let resolveInputsSettled!: () => void;
        const inputsSettled = new Promise<void>((resolve) => {
          resolveInputsSettled = resolve;
        });
        let attachmentsDone = false;
        let queuedInputDone = false;
        const noteInputDone = () => {
          if (attachmentsDone && queuedInputDone) {
            inputsSettledWhileOnSessionPending = !onSessionResolved;
            resolveInputsSettled();
          }
        };
        await expect(
          executeNativeSession({
            input: exec2,
            backend: backend2,
            existingSession: retainedFenceSession!,
            keepSessionOpen: true,
            onSession: async (next) => {
              retainedFenceSession = next;
              sessionPublished = next !== null;
              if (next !== null) {
                await inputsSettled;
                takenOverWhileOnSessionPending = true;
                onSessionResolved = true;
              }
            },
            getFirstTurnQueuedInput: async () => {
              queuedInputDone = true;
              noteInputDone();
              return null;
            },
            prepareWakeAttachmentPrompt: async () => {
              sessionPublishedBeforeAttachmentPrep = sessionPublished;
              attachmentsDone = true;
              noteInputDone();
              return "";
            },
            resolveMissingResult: async () => makeStructuredRunResult("Should not submit"),
            controlPlane: {
              async openRun() {},
              async checkpointSession() {
                run2Checkpoints += 1;
                if (takenOverWhileOnSessionPending) {
                  throw new Error("native_runner_checkpoint_owner_lost");
                }
              },
              async appendEvent(event) {
                return storeSourceEvent(fenceCommitted, event as PrpEvent);
              },
              async replayEvents({ runId: replayRunId, sourceInstanceId, afterSourceSeq, limit }) {
                const events = fenceCommitted
                  .filter(
                    (event) =>
                      event.runId === replayRunId &&
                      event.sourceInstanceId === sourceInstanceId &&
                      event.sourceSeq > afterSourceSeq,
                  )
                  .slice(0, limit);
                return {
                  events,
                  highestContiguousSourceSeq: events.at(-1)?.sourceSeq ?? afterSourceSeq,
                };
              },
              async completeRun() {},
            },
            runnerInstanceId: "runner-owner-fence",
            controlPlaneInstanceId: "control-owner-fence",
            turnTimeoutMs: 5_000,
          }),
        ).rejects.toThrow("native_runner_checkpoint_owner_lost");
        expect(sessionPublishedBeforeAttachmentPrep).toBe(true);
        expect(inputsSettledWhileOnSessionPending).toBe(true);
        expect(takenOverWhileOnSessionPending).toBe(true);
        expect(run2Checkpoints).toBe(1);
        // The stale owner NEVER submitted `turn.start` to the warm runner!
        expect(warmTurnStartDispatches).toBe(1);
      } finally {
        await retainedFenceSession?.close({ reason: "done" }).catch(() => undefined);
        await ownerFenceBundle.transport.close().catch(() => undefined);
      }
    } finally {
      await recoveredStandardAcpxBundle?.transport.close().catch(() => undefined);
      await standardAcpxBundle?.transport.close().catch(() => undefined);
      await recoveredAdoptedBundle?.transport.close().catch(() => undefined);
      await adoptedOwnerBundle.transport.close().catch(() => undefined);
      peerHandle?.stop();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("wakes RunnerdExternalDriver commands immediately on state change without 20ms polling sleeps", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "warm-external-driver-rtt-")));
    let activeAuthority = null as DurablePrpControlPlane | null;
    const upgradedSockets = new Set<import("node:stream").Duplex>();
    const server = createServer();
    server.on("upgrade", (request, socket, head) => {
      upgradedSockets.add(socket);
      socket.on("close", () => upgradedSockets.delete(socket));
      return activeAuthority ? activeAuthority.handleUpgrade(request, socket, "/runner", head) : socket.destroy();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture listener");

    const identity: DurableRecoveryIdentity = {
      runnerInstanceId: "runner-ext-1",
      environmentLeaseId: "lease-ext-1",
      runId: "run-ext-1",
      normalizedSessionId: "session-ext-1",
      turnId: "turn-ext-1",
      itemId: "item-ext-1",
    };
    const commands: string[] = [];
    const driver = new RunnerdExternalDriver(
      {
        stateDirectory: root,
        runnerArtifact: { version: TEST_RUNNER_VERSION, digest: TEST_RUNNER_DIGEST },
        identity,
        execution: {
          schema: "paperclip.native-execution-input.v6",
          binding: {
            companyId: "company-ext",
            agentId: "agent-ext",
            issueId: "issue-ext",
            runId: identity.runId,
            executionWorkspaceId: "workspace-ext",
          },
          task: {
            identifier: "EXT-1",
            title: "External command wakeup",
            description: null,
            prompt: "Ping external bot",
            workMode: "standard",
          },
          workspace: { cwd: root, repoUrl: null, repoRef: null, branchName: null },
          session: {
            normalizedSessionId: identity.normalizedSessionId,
            driverKind: "openai_dot_mcp",
            protocolVersion: 1,
            lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
          },
          provider: {
            kind: "openai_dot",
            binding: {
              botAccountId: "bot-1",
              conversationId: "conv-1",
              expiresAtUnixMs: Date.now() + 3_600_000,
            },
          },
          completionContract: {
            id: "contract-ext",
            sha256: sha("contract-ext"),
            schemaVersion: "paperclip.completion-contract.v1",
            contract: {
              revision: "ext-v1",
              objective: "Ping external bot",
              criteria: [{ id: "objective", requirement: "Ping external bot" }],
            },
          },
          interactionResponses: [],
          credentialBindings: [],
        } as unknown as RunnerdExternalDriver["options"]["execution"],
        port: {
          attach: async () => async () => undefined,
          dispatch: async () => "acknowledge" as const,
          settle: async () => undefined,
        },
        readProviderState: async () => null,
        controlPlaneRegistration: async (authority) => {
          activeAuthority = authority;
          authority.setCheckpointPersistence(async () => {});
          return {
            connectUrl: `ws://127.0.0.1:${address.port}/runner`,
            release: vi.fn(),
          };
        },
        runnerProcessLauncher: (spec) =>
          startSimulatedRemoteRunnerd(spec, {
            harness: "codex",
            commandDelayMs: 2,
            external: true,
            onRemoteCommandRpc: async type => { commands.push(type); },
          }),
      },
      DOT_EXTERNAL_CODEC,
    );

    let session: Awaited<ReturnType<typeof driver.openSession>> | null = null;
    try {
      session = await driver.openSession({
        runId: identity.runId,
        normalizedSessionId: identity.normalizedSessionId,
        workingDirectory: root,
      });
      expect(commands).toEqual(["run.attach"]);
      const turnStartedAt = performance.now();
      await session.startTurn({ message: { role: "user", text: "Hello Dot" } });
      const turnStartElapsedMs = performance.now() - turnStartedAt;
      // With 2ms command delay, event-driven wakeup settles turn.start well under the old 20ms sleep loop!
      expect(turnStartElapsedMs).toBeLessThan(18);
      await session.close({ reason: "done" });
      session = null;
    } finally {
      await session?.close({ reason: "done" }).catch(() => undefined);
      await activeAuthority?.stop().catch(() => undefined);
      for (const sock of upgradedSockets) sock.destroy();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.platform === "win32" || !existsSync(defaultCapabilityRunnerdBinary()))(
    "skips warm prepareLaunch and session.snapshot probes end-to-end against real paperclip-runnerd across codex, opencode, and acpx",
    async () => {
      for (const harness of ["codex", "opencode", "acpx"] as const) {
        const root = await realpath(await mkdtemp(join(tmpdir(), `warm-real-runnerd-${harness}-`)));
        const workspace = join(root, "workspace");
        await mkdir(workspace, { recursive: true, mode: 0o700 });
        const binary = defaultCapabilityRunnerdBinary();
        const artifact = readRunnerdArtifactBinding(binary);

        const acpxSidecarBin = resolve(import.meta.dirname, "../../runner/target/debug/fake-acpx-sidecar");
        const acpxWrapper = join(root, "acpx-sidecar");
        const acpxScript = join(root, "acpx-sidecar-entry");
        if (harness === "acpx") {
          await mkdir(join(root, "acpx"), { mode: 0o700 });
          await writeFile(acpxScript, "qualified fixture entry");
          await writeFile(join(root, "acpx-bg"), "");
          await writeFile(
            acpxWrapper,
            `#!/bin/sh\nexec ${quote(acpxSidecarBin)} --mode source-reconcile --profile-digest ${quote(QUALIFIED_ACPX_PROFILES.claude.commandDigest)} --journal ${quote(join(root, "acpx-calls"))} --source-fault ${quote(join(root, "acpx-fault"))} --background-tasks ${quote(join(root, "acpx-bg"))}\n`,
            { mode: 0o700 },
          );
        }

        let providerNode = process.execPath;
        const opencodeExecutable = join(root, "fake-opencode");
        const opencodeProxy = join(root, "opencode-app-server-proxy.cjs");
        if (harness === "opencode") {
          await mkdir(join(root, "opencode-runtime"), { recursive: true, mode: 0o700 });
          await writeFile(opencodeProxy, resolveBundledOpenCodeProxyBytes(), { mode: 0o755 });
          if (process.platform === "linux") {
            providerNode = join(root, "node");
            await cp(process.execPath, providerNode, { dereference: true });
            await chmod(providerNode, 0o500);
          }
          const fixture = resolve(import.meta.dirname, "../../test/fixtures/fake-opencode-server.mjs");
          execFileSync("cc", ["-x", "c", "-o", opencodeExecutable, "-"], {
            input: `#include <unistd.h>\n#include <stdlib.h>\nint main(int argc, char **argv) { char **args = calloc(argc + 2, sizeof(char *)); args[0] = ${JSON.stringify(providerNode)}; args[1] = ${JSON.stringify(fixture)}; for (int i = 1; i < argc; i++) args[i + 1] = argv[i]; execv(args[0], args); return 127; }`,
          });
          await chmod(opencodeExecutable, 0o755);
        }

        let activeAuthority: DurablePrpControlPlane | null = null;
        const server = createServer();
        server.on("upgrade", (request, socket, head) =>
          activeAuthority ? activeAuthority.handleUpgrade(request, socket, "/runner", head) : socket.destroy(),
        );
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("missing fixture listener");

        let prepareLaunchCalls = 0;
        let snapshotProbeCalls = 0;
        const patched = new WeakSet<DurablePrpControlPlane>();
        const runnerPids = new Set<number>();

        const bundle = createCapabilityRunnerdCodexTransport({
          provider: harness,
          ...(harness === "acpx" ? { acpxAgent: "claude" } : {}),
          runnerBinary: binary,
          runnerArtifact: artifact,
          stateDirectory: join(root, "state"),
          prpIdentity: {
            runnerInstanceId: `real-runner-${harness}`,
            environmentLeaseId: `real-lease-${harness}`,
            runId: "run-1",
            normalizedSessionId: `real-session-${harness}`,
            turnId: "turn-1",
            itemId: "item-1",
          },
          lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
          environment:
            harness === "opencode"
              ? {
                  PATH: process.env.PATH,
                  HOME: root,
                  PAPERCLIP_OPENCODE_RUNTIME_DIR: join(root, "opencode-runtime"),
                  OPENROUTER_API_KEY: "synthetic-fixture-key",
                }
              : { PATH: process.env.PATH, HOME: root },
          prepareLaunch: async (requirements) => {
            prepareLaunchCalls += 1;
            return {
              configurationId: `cfg-real-${harness}-${runnerLaunchRequirementsDigest(requirements).slice(7, 23)}`,
              requirementsDigest: runnerLaunchRequirementsDigest(requirements),
              provider: createRunnerProviderLaunch(requirements, {
                options: harness === "codex" ? { codexArgs: fakeCodexArgs(root) } : {},
                root,
                cwd: workspace,
                codexHome: join(root, "codex-home"),
                codexCommand: harness === "codex" ? fakeCodex : "",
                providerNodeCommand: harness === "acpx" ? acpxWrapper : providerNode,
                opencodeProxyPath: harness === "opencode" ? opencodeProxy : "",
                acpxSidecarPath: harness === "acpx" ? acpxScript : "",
              }),
            };
          },
          controlPlaneRegistration: async (authority) => {
            activeAuthority = authority;
            if (!patched.has(authority)) {
              patched.add(authority);
              authority.setCheckpointPersistence(async () => {});
              const orig = authority.queueCommand.bind(authority);
              authority.queueCommand = ((type, payload, commandId, deliverImmediately) => {
                if (type === "session.snapshot" && (payload as Record<string, unknown> | undefined)?.quiesceForWarmAttach === true) {
                  snapshotProbeCalls += 1;
                }
                return orig(type, payload, commandId, deliverImmediately);
              }) as typeof authority.queueCommand;
            }
            return {
              connectUrl: `ws://127.0.0.1:${address.port}/runner`,
              release: vi.fn(),
              checkpoint: vi.fn(),
            };
          },
          runnerProcessLauncher: (spec) => {
            const stderr = openSync(join(root, "runnerd.stderr"), "a", 0o600);
            const extraArgs =
              harness === "acpx"
                ? [
                    "--acpx-launch-authority-digest",
                    sha("fixture authority"),
                    "--acpx-sidecar-command",
                    acpxWrapper,
                    "--acpx-sidecar-command-sha256",
                    fileDigest(acpxWrapper),
                    "--acpx-sidecar-script",
                    acpxScript,
                    "--acpx-sidecar-script-sha256",
                    fileDigest(acpxScript),
                  ]
                : harness === "opencode"
                  ? [
                      "--opencode-proxy-command",
                      providerNode,
                      "--opencode-proxy-command-sha256",
                      fileDigest(providerNode),
                      "--opencode-proxy-script",
                      opencodeProxy,
                      "--opencode-proxy-script-sha256",
                      fileDigest(opencodeProxy),
                      "--opencode-executable",
                      opencodeExecutable,
                      "--opencode-executable-sha256",
                      fileDigest(opencodeExecutable),
                    ]
                  : [];
            const child = spawn(binary, [...spec.args, ...extraArgs], {
              env: {
                PATH: process.env.PATH,
                HOME: root,
                ...(harness === "opencode"
                  ? {
                      PAPERCLIP_OPENCODE_RUNTIME_DIR: join(root, "opencode-runtime"),
                      OPENROUTER_API_KEY: "synthetic-fixture-key",
                    }
                  : {}),
                ...spec.environment,
              },
              stdio: ["ignore", "ignore", stderr],
              detached: true,
            });
            closeSync(stderr);
            if (child.pid) runnerPids.add(child.pid);
            return {
              child,
              completion: new Promise((done, reject) => {
                child.once("error", reject);
                child.once("exit", (code, signal) => done({ code, signal, stdout: "", stderr: "" }));
              }),
            };
          },
        });

        let retained = null as NativeSession | null;
        const committed: PrpEvent[] = [];
        try {
          for (const turnNumber of [1, 2]) {
            const runId = `run-${turnNumber}`;
            const execution = buildExecutionInput(
              harness,
              workspace,
              `company-real-${harness}`,
              runId,
              `real-session-${harness}`,
              harness === "opencode" ? "Invoke paperclip_finish immediately." : "Respond and complete.",
            );
            const backend = createNativeSessionBackend(execution, {
              codexTransportFactory: () => bundle.transport,
              environment: { PAPERCLIP_WORKSPACE_CWD: workspace },
              dynamicTools: [],
            });
            const outcome = await executeNativeSession({
              input: execution,
              backend,
              ...(retained ? { existingSession: retained } : {}),
              keepSessionOpen: true,
              onSession: (next) => {
                retained = next;
              },
              resolveMissingResult: async () => makeStructuredRunResult(`Turn ${turnNumber} ok`),
              controlPlane: {
                async openRun() {},
                async checkpointSession() {},
                async appendEvent(event) {
                  return storeSourceEvent(committed, event as PrpEvent);
                },
                async replayEvents({ runId: replayRunId, sourceInstanceId, afterSourceSeq, limit }) {
                  const events = committed
                    .filter(
                      (event) =>
                        event.runId === replayRunId &&
                        event.sourceInstanceId === sourceInstanceId &&
                        event.sourceSeq > afterSourceSeq,
                    )
                    .slice(0, limit);
                  return {
                    events,
                    highestContiguousSourceSeq: events.at(-1)?.sourceSeq ?? afterSourceSeq,
                  };
                },
                async completeRun() {},
              },
              runnerInstanceId: `real-runner-${harness}`,
              controlPlaneInstanceId: "real-control",
              turnTimeoutMs: 20_000,
            });
            expect(outcome.terminal.runTerminalState).toBe("succeeded");
          }
          expect(prepareLaunchCalls).toBe(1);
          expect(snapshotProbeCalls).toBe(0);
        } finally {
          await retained?.close({ reason: "done" }).catch(() => undefined);
          await bundle.transport.close().catch(() => undefined);
          server.closeAllConnections();
          await new Promise<void>((done) => server.close(() => done()));
          for (const pid of runnerPids) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              // already exited
            }
          }
          await rm(root, { recursive: true, force: true });
        }
      }
    },
    90_000,
  );
});
