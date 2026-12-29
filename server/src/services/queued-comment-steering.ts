import { and, eq } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { currentControllerBootId } from "./controller-process-identity.js";
import { reconcileSteeredIdentity, storedSteeringAcknowledgement, type RunIdentityContext } from "./run-identity.js";
import {
  getNativeSessionSteeringState,
  NativeSessionSteeringError,
  steerNativeSession,
} from "./native-runtime/native-session-executor.js";
import { peerIpcConfigured, sendToPeer, type PeerIpcService } from "./peer-ipc.js";

const PEER_RUN_CONTROL_TOPIC = "run-control";
const PEER_STEER_PROBE_TIMEOUT_MS = 500;

type PeerSteerDeliveryResult = {
  delivered?: boolean;
  steeredTurnId?: string;
  steeringDisposition?: "available" | "unsupported" | "temporarily_unavailable";
  ignoredReason?: string;
};

export function steeringDeliveryIsUncertain(error: unknown, attempted: boolean): boolean {
  return attempted && (!(error instanceof NativeSessionSteeringError) || error.code === "steering_timeout");
}

function readNonEmptyBootId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

async function resolveRemoteSteeringOwnerBootId(
  executor: Pick<Db, "select">,
  companyId: string,
  runId: string,
  localBootId: string,
): Promise<{ status: string; ownerBootId: string } | null> {
  const [run] = await executor
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      runtimeMode: heartbeatRuns.runtimeMode,
      controllerBootId: heartbeatRuns.controllerBootId,
      controllerProcess: heartbeatRuns.controllerProcess,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)))
    .limit(1);

  if (!run) return null;

  let ownerBootId = readNonEmptyBootId(run.controllerBootId);
  if (!ownerBootId && run.controllerProcess && typeof run.controllerProcess === "object") {
    ownerBootId = readNonEmptyBootId((run.controllerProcess as Record<string, unknown>).bootId);
  }
  if (!ownerBootId && run.runtimeMode === "native") {
    const [coordinator] = await executor
      .select({ controllerBootId: nativeRunFinalizations.controllerBootId })
      .from(nativeRunFinalizations)
      .where(and(eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, runId)))
      .limit(1);
    ownerBootId = readNonEmptyBootId(coordinator?.controllerBootId);
  }

  if (!ownerBootId || ownerBootId === localBootId) return null;
  return { status: run.status, ownerBootId };
}

/**
 * Maps peer steering failures to `NativeSessionSteeringError` while preserving
 * delivery uncertainty: only definite pre-delivery / local-unattached outcomes
 * map to `steering_temporarily_unavailable`. Transport failures after a request
 * may have reached the peer (`network_error`, `http_error`, `timeout`) remain
 * uncertain (`steering_timeout`) so callers preserve the pending identity until
 * the saved acknowledgement settles it.
 */
function toPeerSteeringError(
  reason: string | undefined,
  httpMeta?: { status?: number; errorCode?: string },
): NativeSessionSteeringError {
  if (reason === "http_error") {
    const status = httpMeta?.status;
    // Definite pre-handler rejections (4xx such as 401/404/413/429 nonce_cache_full,
    // or 503 peer_ipc_unconfigured) never invoked the steering handler, so callers
    // can safely release the reserved identity instead of stranding steering.
    const definitePreHandlerRejection =
      (typeof status === "number" && status >= 400 && status < 500) ||
      (status === 503 && httpMeta?.errorCode === "peer_ipc_unconfigured");
    if (definitePreHandlerRejection) {
      return new NativeSessionSteeringError("steering_temporarily_unavailable", "The owning peer rejected the steering request before delivery.");
    }
    return new NativeSessionSteeringError("steering_timeout", "Steering delivery to the owning peer had an uncertain outcome.");
  }
  switch (reason) {
    case "steering_unsupported":
      return new NativeSessionSteeringError("steering_unsupported", "This provider does not support same-turn steering.");
    case "steering_stale_turn":
    case "run_not_running":
      return new NativeSessionSteeringError("steering_stale_turn", "The target turn is no longer active.");
    case "steering_rejected":
      return new NativeSessionSteeringError("steering_rejected", "The provider rejected the steering message.");
    case "peer_not_found":
    case "missing_secret":
    case "invalid_internal_url":
    case "self":
    case "payload_too_large":
    case "invalid_topic":
    case "steering_temporarily_unavailable":
      return new NativeSessionSteeringError("steering_temporarily_unavailable", "The active native session is not attached.");
    case "steering_timeout":
    case "timeout":
    case "network_error":
    default:
      return new NativeSessionSteeringError("steering_timeout", "Steering delivery to the owning peer had an uncertain outcome.");
  }
}

export async function getSteerableSessionDisposition(
  db: Db,
  input: {
    executor?: Pick<Db, "select">;
    companyId: string;
    runId: string;
    peerIpc?: PeerIpcService;
    localBootId?: string;
  },
): Promise<"available" | "unsupported" | "temporarily_unavailable"> {
  const local = await getNativeSessionSteeringState(input.runId)
    .then((state) => state.disposition)
    .catch(() => "temporarily_unavailable" as const);
  if (local !== "temporarily_unavailable") return local;

  const peerEnabled = input.peerIpc ? input.peerIpc.isConfigured() : peerIpcConfigured();
  if (!peerEnabled) return local;

  const localBootId = input.localBootId ?? input.peerIpc?.localBootId ?? currentControllerBootId();
  const remoteOwner = await resolveRemoteSteeringOwnerBootId(
    input.executor ?? db,
    input.companyId,
    input.runId,
    localBootId,
  ).catch(() => null);
  if (!remoteOwner || remoteOwner.status !== "running") return local;

  const send = input.peerIpc
    ? input.peerIpc.sendToPeer.bind(input.peerIpc)
    : sendToPeer;
  const probe = await send<PeerSteerDeliveryResult>(
    db,
    remoteOwner.ownerBootId,
    PEER_RUN_CONTROL_TOPIC,
    { action: "steer-probe", runId: input.runId, companyId: input.companyId },
    { timeoutMs: PEER_STEER_PROBE_TIMEOUT_MS },
  );
  if (!probe.ok) return local;
  const disposition = probe.result?.steeringDisposition;
  if (disposition === "available" || disposition === "unsupported" || disposition === "temporarily_unavailable") {
    return disposition;
  }
  return local;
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
  if (existing) return { ...existing, replayed: true };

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

    const localBootId = input.localBootId ?? input.peerIpc?.localBootId ?? currentControllerBootId();
    const remoteOwner = await resolveRemoteSteeringOwnerBootId(
      input.executor ?? db,
      input.companyId,
      input.runId,
      localBootId,
    );
    if (!remoteOwner) {
      throw error;
    }
    if (remoteOwner.status !== "running") {
      throw toPeerSteeringError("run_not_running");
    }

    const send = input.peerIpc
      ? input.peerIpc.sendToPeer.bind(input.peerIpc)
      : sendToPeer;
    const sent = await send<PeerSteerDeliveryResult>(
      db,
      remoteOwner.ownerBootId,
      PEER_RUN_CONTROL_TOPIC,
      {
        action: "steer",
        runId: input.runId,
        companyId: input.companyId,
        messageId: input.messageId,
        message: input.message,
      },
    );
    if (!sent.ok) {
      throw toPeerSteeringError(sent.reason, { status: sent.status, errorCode: sent.errorCode });
    }
    if (sent.result?.delivered && sent.result.steeredTurnId) {
      if (onAcknowledged) void Promise.resolve().then(onAcknowledged).catch(() => undefined);
      return { turnId: sent.result.steeredTurnId };
    }
    throw toPeerSteeringError(sent.result?.ignoredReason);
  }
}
