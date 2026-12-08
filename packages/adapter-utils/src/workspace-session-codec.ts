import type { AdapterSessionCodec } from "./types.js";
import { normalizeAdapterExecutionTargetSessionIdentity } from "./execution-target.js";

const SESSION_ID_KEYS = ["sessionId", "session_id", "sessionID"] as const;
const CWD_KEYS = ["cwd", "workdir", "folder"] as const;
const WORKSPACE_ID_KEYS = ["workspaceId", "workspace_id"] as const;
const REPO_URL_KEYS = ["repoUrl", "repo_url"] as const;
const REPO_REF_KEYS = ["repoRef", "repo_ref"] as const;

function readFirstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function normalizeWorkspaceSessionParams(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sessionId = readFirstString(record, SESSION_ID_KEYS);
  if (!sessionId) return null;
  const cwd = readFirstString(record, CWD_KEYS);
  const workspaceId = readFirstString(record, WORKSPACE_ID_KEYS);
  const repoUrl = readFirstString(record, REPO_URL_KEYS);
  const repoRef = readFirstString(record, REPO_REF_KEYS);
  const remoteExecution = normalizeAdapterExecutionTargetSessionIdentity(record.remoteExecution);
  return {
    sessionId,
    ...(remoteExecution ? { remoteExecution } : {}),
    ...(cwd ? { cwd } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(repoUrl ? { repoUrl } : {}),
    ...(repoRef ? { repoRef } : {}),
  };
}

export const workspaceSessionCodec: AdapterSessionCodec = {
  deserialize: normalizeWorkspaceSessionParams,
  serialize: (params) => normalizeWorkspaceSessionParams(params),
  getDisplayId: (params) => (params ? readFirstString(params, SESSION_ID_KEYS) : null),
};
