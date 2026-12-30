import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterSkillContext,
  AdapterSkillSnapshot,
} from "@paperclipai/adapter-utils";
import {
  buildPersistentSkillSnapshot,
  syncPersistentSkillLinks,
  readPaperclipRuntimeSkillEntries,
  readInstalledSkillTargets,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readConfigEnv(config: Record<string, unknown>): Record<string, unknown> {
  return typeof config.env === "object" && config.env !== null && !Array.isArray(config.env)
    ? (config.env as Record<string, unknown>)
    : {};
}

function resolveOpenCodeConfigDir(config: Record<string, unknown>): string | null {
  const agentValue = readConfigEnv(config).OPENCODE_CONFIG_DIR;
  const configDir = asString(typeof agentValue === "string" ? agentValue : process.env.OPENCODE_CONFIG_DIR);
  return configDir && path.isAbsolute(configDir) ? path.resolve(configDir) : null;
}

export function resolveOpenCodeSkillsHome(config: Record<string, unknown>) {
  const configDir = resolveOpenCodeConfigDir(config);
  if (configDir) return path.join(configDir, "skills");
  const configuredHome = asString(readConfigEnv(config).HOME);
  const home = configuredHome ? path.resolve(configuredHome) : os.homedir();
  return path.join(home, ".claude", "skills");
}

const SHARED_CLAUDE_SKILLS_HOME_LABELS = {
  locationLabel: "~/.claude/skills",
  installedDetail: "Installed in the shared Claude/OpenCode skills home.",
  missingDetail: "Configured but not currently linked into the shared Claude/OpenCode skills home.",
  externalConflictDetail: "Skill name is occupied by an external installation in the shared skills home.",
  externalDetail: "Installed outside Paperclip management in the shared skills home.",
  warnings: [
    "OpenCode currently uses the shared Claude skills home (~/.claude/skills).",
  ],
};

const CONFIG_DIR_SKILLS_HOME_LABELS = {
  locationLabel: "$OPENCODE_CONFIG_DIR/skills",
  installedDetail: "Installed in the OpenCode config directory skills home.",
  missingDetail: "Configured but not currently linked into the OpenCode config directory skills home.",
  externalConflictDetail: "Skill name is occupied by an external installation in the OpenCode config directory.",
  externalDetail: "Installed outside Paperclip management in the OpenCode config directory.",
};

async function buildOpenCodeSkillSnapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
  const skillsHome = resolveOpenCodeSkillsHome(config);
  const installed = await readInstalledSkillTargets(skillsHome);
  return buildPersistentSkillSnapshot({
    adapterType: "opencode_local",
    availableEntries,
    desiredSkills,
    installed,
    skillsHome,
    ...(resolveOpenCodeConfigDir(config) ? CONFIG_DIR_SKILLS_HOME_LABELS : SHARED_CLAUDE_SKILLS_HOME_LABELS),
  });
}

export async function listOpenCodeSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildOpenCodeSkillSnapshot(ctx.config);
}

export async function syncOpenCodeSkills(
  ctx: AdapterSkillContext,
  desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(ctx.config, __moduleDir);
  await syncPersistentSkillLinks(resolveOpenCodeSkillsHome(ctx.config), availableEntries, desiredSkills);
  return buildOpenCodeSkillSnapshot(ctx.config);
}

export function resolveOpenCodeDesiredSkillNames(
  config: Record<string, unknown>,
  availableEntries: Array<{ key: string }>,
) {
  return resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
}
