import { and, eq } from "drizzle-orm";
import { nativeRunnerCheckpoints, type Db } from "@paperclipai/db";
import { createLocalEncryptedCipher } from "../../secrets/local-encrypted-provider.js";
import { readNativeCheckpointRetirement } from "./native-runner-checkpoint-retirement.js";
import {
  decryptNativeRunnerCheckpointParts,
  NATIVE_CHECKPOINT_INSPECTION_TOTAL_MAX_BYTES,
} from "./native-runner-checkpoint.js";

const PRE_TURN_CHECKPOINT_METADATA_PARTS = new Set([
  "header",
  "cursor",
  "run-attach-template",
  "predecessor",
]);
const MAX_PRE_TURN_CHECKPOINT_PARTS = 28;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function checkpointHasNoCurrentRunTurn(
  checkpointRecord: Record<string, unknown>,
  runId: string,
): boolean {
  if (
    checkpointRecord.activeTurnId != null ||
    checkpointRecord.awaitingProviderTurn === true ||
    checkpointRecord.activeSemanticTurnId != null ||
    checkpointRecord.governedWait != null ||
    (Array.isArray(checkpointRecord.pendingRuntimeRequests) &&
      checkpointRecord.pendingRuntimeRequests.length > 0) ||
    checkpointRecord.dispositionRecoveryRunId === runId
  ) {
    return false;
  }
  const ownTurnId = `turn-${runId}`;
  if (
    Array.isArray(checkpointRecord.terminalTurns) &&
    checkpointRecord.terminalTurns.some((entry) => {
      const turnId = asRecord(entry).turnId;
      return typeof turnId === "string" && (turnId === ownTurnId || turnId.endsWith(`:${runId}`));
    })
  ) {
    return false;
  }
  const checkpointRunId = asRecord(checkpointRecord.identity).runId;
  if (
    checkpointRunId === runId &&
    (checkpointRecord.semanticResult != null ||
      checkpointRecord.terminal != null ||
      checkpointRecord.dispositionOnlyRecoveryConsumed === true ||
      checkpointRecord.dispositionOnlyRecoveryTurnId != null)
  ) {
    return false;
  }
  return true;
}

export async function controllerCheckpointHasNoCurrentRunTurn(
  db: Pick<Db, "select">,
  binding: { companyId: string; issueId: string; runId: string },
): Promise<boolean> {
  try {
    const rows = await db
      .select({
        part: nativeRunnerCheckpoints.part,
        material: nativeRunnerCheckpoints.material,
      })
      .from(nativeRunnerCheckpoints)
      .where(
        and(
          eq(nativeRunnerCheckpoints.companyId, binding.companyId),
          eq(nativeRunnerCheckpoints.issueId, binding.issueId),
          eq(nativeRunnerCheckpoints.runId, binding.runId),
        ),
      )
      .limit(MAX_PRE_TURN_CHECKPOINT_PARTS + 1);
    if (rows.length === 0) return true;
    if (rows.length > MAX_PRE_TURN_CHECKPOINT_PARTS) return false;
    const headerRow = rows.find((row) => row.part === "header");
    if (!headerRow || readNativeCheckpointRetirement(headerRow.material, binding)) {
      return false;
    }
    const serializedBytes = rows.reduce(
      (total, row) => total + Buffer.byteLength(JSON.stringify(row.material)),
      0,
    );
    if (serializedBytes > 2 * NATIVE_CHECKPOINT_INSPECTION_TOTAL_MAX_BYTES) {
      return false;
    }
    for (const row of rows) {
      if (
        !PRE_TURN_CHECKPOINT_METADATA_PARTS.has(row.part) &&
        !/^(?:command|event):\d+$/.test(row.part)
      ) {
        return false;
      }
    }
    const records = await decryptNativeRunnerCheckpointParts(
      createLocalEncryptedCipher("read"),
      binding,
      rows,
    );
    const headerJson = records.get("header");
    if (!headerJson) return false;
    const headerRecord = asRecord(JSON.parse(headerJson));
    const stateIdentityRunId = asRecord(asRecord(headerRecord.state).identity).runId;
    for (const [part, rawJson] of records) {
      if (part.startsWith("command:")) {
        const command = asRecord(JSON.parse(rawJson));
        if (command.type === "turn.start" && stateIdentityRunId === binding.runId) {
          return false;
        }
      } else if (part.startsWith("event:")) {
        const event = asRecord(JSON.parse(rawJson));
        if (asRecord(event.envelope).runId === binding.runId) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

const WRAPPED_RUNNER_PROCESS_EXIT_PREFIX =
  /^(?:codex_turn_start_protocol_failure:\s*)?(?:notification_transport_failed:\s*)?(?:Notification transport failed closed:\s*)?(?:native_session_recovery_failed:\s*(?:[A-Za-z0-9_$.]+:\s*)*)?(?:(?:runner_ingress_unavailable|runner_local_connect_failed|runner_direct_wss_failed):\s*)?(?:native_runner_process_exited:\s*|runnerd exited unexpectedly\b)/i;

export function classifyCodexRunnerExitFailure(
  message: string,
): "provider_initialize_timeout" | "provider_request_timeout" | "provider_process_exited" | null {
  if (
    /\brunner_process_termination_unconfirmed\b/i.test(message) ||
    !WRAPPED_RUNNER_PROCESS_EXIT_PREFIX.test(message)
  ) {
    return null;
  }
  if (
    /\b(?:Codex initialize response timed out|Provider initialize exceeded its bounded response deadline)\b/i.test(
      message,
    )
  ) {
    return "provider_initialize_timeout";
  }
  if (
    /\b(?:Codex thread\/(?:start|read|resume) response timed out|Provider thread\/(?:start|read|resume) exceeded its bounded response deadline)\b/i.test(
      message,
    )
  ) {
    return "provider_request_timeout";
  }
  if (
    /\bCodex (?:initialize|thread\/(?:start|read|resume)|turn\/start) process exited before responding\b/i.test(
      message,
    ) ||
    /\bf?ailed to (?:start|resume) codex provider:[\s\S]*?\bsignal=Some\(\d+\)/i.test(
      message,
    ) ||
    /\bfailed to load models cache:\s*EOF\b/i.test(message)
  ) {
    return "provider_process_exited";
  }
  return null;
}

export function classifyDeterministicPrpPrepareOrTurnStartFailure(
  message: string,
): "provider_auth_failed" | "provider_process_exited" | "provider_transport_failed" | null {
  if (
    /\bPRP command run\.prepare (?:failed|rejected): /.test(message) &&
    /\bcredential observer invalid [^\r\n"]*?credential seed\b/i.test(message)
  ) {
    return "provider_auth_failed";
  }
  if (/\bPRP command turn\.start (?:failed|rejected): /.test(message)) {
    if (/\bCodex turn\/start failed:\s*Codex turn\/start process exited before responding\b/i.test(message)) {
      return "provider_process_exited";
    }
    if (/\bCodex turn\/start failed:\s*command serialization failed:\s*Broken pipe\b/i.test(message)) {
      return "provider_transport_failed";
    }
  }
  return null;
}
