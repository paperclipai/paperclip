import { runAttachRecoveryClass } from "../../vendor/paperclip-runner/index.js";
import {
  NATIVE_PROVIDER_SIDE_EFFECT_PENDING,
  NATIVE_PROVIDER_STATE_INCOMPATIBLE,
} from "./native-session-resume.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractJsonObjectPrefix(text: string): string | null {
  if (!text.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(0, i + 1);
    }
  }
  return null;
}

const RUN_ATTACH_INCOMPATIBLE_STATE_DETAIL =
  /run\.attach requires the same settled ACPX provider profile and session|ACPX run\.attach changed runtime context outside a new authenticated run|ACPX agent must name a known immutable profile|ACPX provider descriptor does not match a qualified immutable profile|ACPX permission mode must be pinned by runner policy|ACPX descriptor identity conflicts with the durable runner identity|ACPX descriptor run identity is malformed|ACPX instructions exceed their bounded contract|ACPX runtimeContext must be an object or null|run\.attach authority changed an immutable session binding|run\.attach cannot change the durable Codex provider profile|run\.attach cannot change protected launch arguments|run\.attach tool contract could not be rebound|managed run\.attach changed the session identity|Kimi run\.attach (?:requires exact trusted candidate admission|candidate admission is invalid)|run\.attach (?:requires provider|ACPX provider is invalid|authority identity is required|authority runId is required|runtime launch arguments are invalid|provider is invalid)|managed run\.attach requires runId/;

function runAttachRejection(message: string): Record<string, unknown> | null {
  const match = /\bPRP command run\.attach (?:failed|rejected): /.exec(message);
  if (!match) return null;
  const jsonText = extractJsonObjectPrefix(message.slice(match.index + match[0].length));
  if (!jsonText) return null;
  let envelope: Record<string, unknown>;
  try {
    envelope = record(JSON.parse(jsonText));
  } catch {
    return null;
  }
  if (envelope.commandType !== "run.attach" || envelope.status !== "failed") return null;
  const result = record(envelope.result);
  if (result.code !== "command_execution_failed" && result.code !== "invalid_request") return null;

  return result;
}

/** The fresh run needs an explicit refusal of saved state. Generic attach errors can include unsettled work. */
export function runAttachRefusedSavedSession(message: string): boolean {
  // A nested provider diagnostic can quote a PRP error without being the failed command.
  if (!/^(?:Error: )?(?:native_session_recovery_failed: )?(?:Error: )?PRP command run\.attach /.test(message)) return false;
  const result = runAttachRejection(message);
  return result !== null && runAttachRecoveryClass(result) === "provider_state_incompatible";
}

/**
 * Classifies confirmed deterministic `PRP command run.attach` rejections so
 * incompatible sessions or unsettled prior work do not schedule a doomed
 * same-run retry. Any unrecognized or transient `command_execution_failed`
 * (such as a network error while reopening the provider) returns null so the
 * normal retryable recovery path continues.
 */
export function deterministicRunAttachFailure(
  message: string,
): typeof NATIVE_PROVIDER_STATE_INCOMPATIBLE | typeof NATIVE_PROVIDER_SIDE_EFFECT_PENDING | null {
  const result = runAttachRejection(message);
  if (!result) return null;

  const classification = runAttachRecoveryClass(result);
  if (classification === "provider_side_effect_pending") return NATIVE_PROVIDER_SIDE_EFFECT_PENDING;
  if (classification === "provider_attach_refused" || classification === "provider_state_incompatible") {
    return NATIVE_PROVIDER_STATE_INCOMPATIBLE;
  }

  const detail = typeof result.message === "string" ? result.message : "";
  if (RUN_ATTACH_INCOMPATIBLE_STATE_DETAIL.test(detail)) return NATIVE_PROVIDER_STATE_INCOMPATIBLE;
  return null;
}
