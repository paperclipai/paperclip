import { ensurePathInEnv } from "@paperclipai/adapter-utils/server-utils";
import { hasNonEmptyEnvValue } from "@paperclipai/adapter-utils/paperclip-run-context";

export function buildCopilotHeadlessEnv(env: Record<string, string>): Record<string, string> {
  const next = { ...env };
  if (!next.NO_COLOR?.trim()) next.NO_COLOR = "1";
  if (!next.COPILOT_AUTO_UPDATE?.trim()) next.COPILOT_AUTO_UPDATE = "false";
  return next;
}

export function buildCopilotRuntimeEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...buildCopilotHeadlessEnv(env) })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export interface CopilotBilling {
  billingType: "api" | "subscription";
  biller: string;
}

export function resolveCopilotBilling(env: Record<string, string | undefined>): CopilotBilling {
  if (!hasNonEmptyEnvValue(env, "COPILOT_PROVIDER_BASE_URL")) {
    return { billingType: "subscription", biller: "github" };
  }
  return { billingType: "api", biller: env.COPILOT_PROVIDER_TYPE?.trim().toLowerCase() || "openai" };
}

export function buildCopilotSkillsEnv(
  skillsDir: string | null,
  existing?: string | null,
): { env: Record<string, string>; warning: string | null } {
  if (!skillsDir) return { env: {}, warning: null };
  if (skillsDir.includes(",")) {
    return {
      env: {},
      warning: `Skipped Copilot skills: "${skillsDir}" contains a comma, which COPILOT_SKILLS_DIRS cannot carry.`,
    };
  }
  const kept = existing?.trim() ?? "";
  return { env: { COPILOT_SKILLS_DIRS: kept ? `${kept},${skillsDir}` : skillsDir }, warning: null };
}
