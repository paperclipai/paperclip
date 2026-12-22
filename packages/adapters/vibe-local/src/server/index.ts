import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeParams(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sessionId =
    readNonEmptyString(record.sessionId) ??
    readNonEmptyString(record.session_id) ??
    readNonEmptyString(record.session);
  if (!sessionId) return null;
  const cwd = readNonEmptyString(record.cwd) ?? readNonEmptyString(record.workdir);
  const vibeHome = readNonEmptyString(record.vibeHome) ?? readNonEmptyString(record.vibe_home);
  const model = readNonEmptyString(record.model);
  const thinking = readNonEmptyString(record.thinking);
  return {
    sessionId,
    ...(cwd ? { cwd } : {}),
    ...(vibeHome ? { vibeHome } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown) {
    return normalizeParams(raw);
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    return normalizeParams(params);
  },
  getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    return (
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id) ??
      readNonEmptyString(params.session)
    );
  },
};

export { execute } from "./execute.js";
export { testEnvironment } from "./test.js";
export { listVibeSkills, syncVibeSkills, ensureVibeSkillsLinked, resolveVibeSkillsHome } from "./skills.js";
export { parseVibeExport, isVibeUnknownSessionError, createVibeStreamParser } from "./parse.js";
export {
  buildVibeCliArgs,
  resolveVibeHome,
  resolveDefaultVibeHome,
  resolveVibeAgentsHome,
  ensureVibeHomeDir,
  resolveVibeExtraArgs,
  resolveVibeThinking,
  resolveVibeApprovalPolicy,
  resolveVibeModel,
  resolveVibeCommand,
  VIBE_THINKING_LEVELS,
  VIBE_APPROVAL_POLICIES,
  DEFAULT_VIBE_APPROVAL_POLICY,
  MINIMUM_VIBE_VERSION,
} from "./config.js";
