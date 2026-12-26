import { normalizeAdapterExecutionTargetSessionIdentity } from "@paperclipai/adapter-utils/execution-target";
import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const sessionId =
      readNonEmptyString(record.sessionId) ??
      readNonEmptyString(record.session_id) ??
      readNonEmptyString(record.sessionID);
    if (!sessionId) return null;
    const cwd =
      readNonEmptyString(record.cwd) ??
      readNonEmptyString(record.workdir) ??
      readNonEmptyString(record.folder);
    const workspaceId = readNonEmptyString(record.workspaceId) ?? readNonEmptyString(record.workspace_id);
    const repoUrl = readNonEmptyString(record.repoUrl) ?? readNonEmptyString(record.repo_url);
    const repoRef = readNonEmptyString(record.repoRef) ?? readNonEmptyString(record.repo_ref);
    const remoteExecution = normalizeAdapterExecutionTargetSessionIdentity(record.remoteExecution);
    return {
      sessionId,
      ...(remoteExecution ? { remoteExecution } : {}),
      ...(cwd ? { cwd } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(repoRef ? { repoRef } : {}),
    };
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const sessionId =
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id) ??
      readNonEmptyString(params.sessionID);
    if (!sessionId) return null;
    const cwd =
      readNonEmptyString(params.cwd) ??
      readNonEmptyString(params.workdir) ??
      readNonEmptyString(params.folder);
    const workspaceId = readNonEmptyString(params.workspaceId) ?? readNonEmptyString(params.workspace_id);
    const repoUrl = readNonEmptyString(params.repoUrl) ?? readNonEmptyString(params.repo_url);
    const repoRef = readNonEmptyString(params.repoRef) ?? readNonEmptyString(params.repo_ref);
    const remoteExecution = normalizeAdapterExecutionTargetSessionIdentity(params.remoteExecution);
    return {
      sessionId,
      ...(remoteExecution ? { remoteExecution } : {}),
      ...(cwd ? { cwd } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(repoRef ? { repoRef } : {}),
    };
  },
  getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    return (
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id) ??
      readNonEmptyString(params.sessionID)
    );
  },
};

export { execute } from "./execute.js";
export { listGrokSkills, syncGrokSkills } from "./skills.js";
export { testEnvironment } from "./test.js";
export { parseGrokJsonl, isGrokUnknownSessionError } from "./parse.js";
export {
  GROK_DEVICE_LOGIN_COMMAND,
  GROK_DEVICE_LOGIN_URL_ORIGIN,
  GROK_DEVICE_LOGIN_URL_PATH,
  parseGrokDeviceLoginPrompt,
  type DeviceLoginPrompt as GrokDeviceLoginPrompt,
} from "./device-login-parse.js";
export { resolveManagedGrokHomeDir, grokHomeHasUsableAuth } from "./grok-home.js";
export {
  promoteGrokDeviceLoginCredential,
  checkStagedGrokCredentialReadiness,
  DeviceLoginReadinessError as GrokDeviceLoginReadinessError,
  type CredentialReadinessResult as GrokCredentialReadinessResult,
  type PromoteGrokDeviceLoginCredentialInput,
  type PromoteGrokDeviceLoginCredentialOutcome,
} from "./adapter-auth-promotion.js";

export { decideGrokAuthMerge } from "./grok-auth-merge-decision.js";

export {
  parseGrokAuthPayload,
  hasUsableGrokAuthValue,
  isGrokUuidIdentityKey,
  isSameGrokAuthAccount,
  resolveGrokAuthOrigin,
  verifyGrokAuthPayload,
  type GrokAuthOrigin,
  type GrokAuthPayload,
} from "./grok-home.js";

export { copyBackGrokAuth } from "./grok-auth-copyback.js";

export {
  GROK_BROWSER_LOGIN_COMMAND,
  isGrokSignInMenu,
  parseGrokBrowserLoginPrompt,
  runGrokBrowserLogin,
  type GrokBrowserLoginDriver,
  type GrokBrowserLoginPrompt,
} from "./browser-login.js";
