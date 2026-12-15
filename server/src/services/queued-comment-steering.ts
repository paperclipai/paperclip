import type { Db } from "@paperclipai/db";
import { reconcileSteeredIdentity, storedSteeringAcknowledgement, type RunIdentityContext } from "./run-identity.js";
import { NativeSessionSteeringError, steerNativeSession } from "./native-runtime/native-session-executor.js";
import { steerRunViaPeer } from "./heartbeat/run-control.js";
import { peerIpcConfigured, type PeerIpcService } from "./peer-ipc.js";

export function steeringDeliveryIsUncertain(error: unknown, attempted: boolean): boolean {
  return attempted && (!(error instanceof NativeSessionSteeringError) || error.code === "steering_timeout");
}

function toPeerSteeringError(reason: string | undefined): NativeSessionSteeringError {
  switch (reason) {
    case "steering_unsupported":
      return new NativeSessionSteeringError("steering_unsupported", "This provider does not support same-turn steering.");
    case "steering_stale_turn":
    case "run_not_running":
      return new NativeSessionSteeringError("steering_stale_turn", "The target turn is no longer active.");
    case "steering_rejected":
      return new NativeSessionSteeringError("steering_rejected", "The provider rejected the steering message.");
    case "steering_timeout":
    case "timeout":
      return new NativeSessionSteeringError("steering_timeout", "The owning peer did not acknowledge steering in time.");
    default:
      return new NativeSessionSteeringError("steering_temporarily_unavailable", "The active native session is not attached.");
  }
}

export async function deliverSteeredMessage(db: Db, input: {
  executor?: Pick<Db, "select">;
  companyId: string;
  runId: string;
  messageId: string;
  message: string;
  identity: RunIdentityContext | null;
  onAcknowledged?: () => Promise<void>;
  peerIpc?: PeerIpcService;
  localBootId?: string;
}) {
  const existing = await storedSteeringAcknowledgement(input.executor ?? db, input.identity ?? {
    companyId: input.companyId, runId: input.runId, messageId: input.messageId,
  });
  if (existing) return existing;

  const onAcknowledged = input.onAcknowledged ?? (input.identity ? () => reconcileSteeredIdentity(db, input.identity!) : undefined);
  try {
    return await steerNativeSession({
      runId: input.runId,
      correlationId: input.messageId,
      message: input.message,
      onAcknowledged,
    });
  } catch (error) {
    const peerEnabled = input.peerIpc ? input.peerIpc.isConfigured() : peerIpcConfigured();
    if (
      !(error instanceof NativeSessionSteeringError) ||
      error.code !== "steering_temporarily_unavailable" ||
      !peerEnabled
    ) {
      throw error;
    }

    const remote = await steerRunViaPeer(db, {
      runId: input.runId,
      companyId: input.companyId,
      messageId: input.messageId,
      message: input.message,
      remoteOnly: true,
      ...(input.peerIpc ? { peerIpc: input.peerIpc } : {}),
      ...(input.localBootId ? { localBootId: input.localBootId } : {}),
    });
    if (!remote.routedToPeer) {
      throw error;
    }
    if (remote.delivered && remote.turnId) {
      if (onAcknowledged) void Promise.resolve().then(onAcknowledged).catch(() => undefined);
      return { turnId: remote.turnId };
    }
    throw toPeerSteeringError(remote.reason);
  }
}
