import { normalizeAdapterExecutionTargetSessionIdentity } from "@paperclipai/adapter-utils/execution-target";
import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * AtomCode resumes with `--resume <id>` and keeps no session file of its own
 * that Paperclip could read, so the only state carried across heartbeats is the
 * id captured from the `run.started` event plus the cwd it ran in. A resumed
 * session is only valid in the same cwd; the codec records it so the caller can
 * compare.
 */
export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const sessionId =
      readNonEmptyString(record.sessionId) ?? readNonEmptyString(record.session_id);
    if (!sessionId) return null;
    const cwd = readNonEmptyString(record.cwd) ?? readNonEmptyString(record.workdir);
    const remoteExecution = normalizeAdapterExecutionTargetSessionIdentity(record.remoteExecution);
    return {
      sessionId,
      ...(remoteExecution ? { remoteExecution } : {}),
      ...(cwd ? { cwd } : {}),
    };
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const sessionId =
      readNonEmptyString(params.sessionId) ?? readNonEmptyString(params.session_id);
    if (!sessionId) return null;
    const cwd = readNonEmptyString(params.cwd) ?? readNonEmptyString(params.workdir);
    const remoteExecution = normalizeAdapterExecutionTargetSessionIdentity(params.remoteExecution);
    return {
      sessionId,
      ...(remoteExecution ? { remoteExecution } : {}),
      ...(cwd ? { cwd } : {}),
    };
  },
  getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    return readNonEmptyString(params.sessionId) ?? readNonEmptyString(params.session_id);
  },
};

export { execute } from "./execute.js";
export { testEnvironment } from "./test.js";
export {
  createAtomCodeJsonlParser,
  parseAtomCodeJsonl,
  describeAtomCodeFailure,
  isAtomCodeAuthRequired,
} from "./parse.js";
