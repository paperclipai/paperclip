import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildPersistentSkillSnapshot,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  syncPersistentSkillLinks,
} from "@paperclipai/adapter-utils/server-utils";
import { ensureVibeHomeDir, resolveVibeHome } from "./config.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function resolveVibeSkillsHome(
  config: Record<string, unknown>,
  companyId: string,
  agentId: string,
): string {
  return path.join(resolveVibeHome(config, companyId, agentId), "skills");
}

async function buildVibeSkillSnapshot(
  ctx: AdapterSkillContext,
  availableEntries: Awaited<ReturnType<typeof readPaperclipRuntimeSkillEntries>>,
): Promise<AdapterSkillSnapshot> {
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(ctx.config, availableEntries);
  const skillsHome = resolveVibeSkillsHome(ctx.config, ctx.companyId, ctx.agentId);
  const installed = await readInstalledSkillTargets(skillsHome);
  return buildPersistentSkillSnapshot({
    adapterType: "vibe_local",
    availableEntries,
    desiredSkills,
    installed,
    skillsHome,
    locationLabel: "the agent's own VIBE_HOME/skills directory",
    installedDetail: "Installed in the agent's own VIBE_HOME/skills directory.",
    missingDetail: "Configured but not currently linked into the agent's VIBE_HOME/skills directory.",
    externalConflictDetail: "Skill name is occupied by an entry Paperclip did not install in the agent's skills directory.",
    externalDetail: "Installed outside Paperclip management in the agent's skills directory.",
  });
}

export async function listVibeSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(ctx.config, __moduleDir);
  return buildVibeSkillSnapshot(ctx, availableEntries);
}

export async function syncVibeSkills(
  ctx: AdapterSkillContext,
  desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  await ensureVibeHomeDir(resolveVibeHome(ctx.config, ctx.companyId, ctx.agentId));
  const availableEntries = await readPaperclipRuntimeSkillEntries(ctx.config, __moduleDir);
  await syncPersistentSkillLinks(
    resolveVibeSkillsHome(ctx.config, ctx.companyId, ctx.agentId),
    availableEntries,
    desiredSkills,
  );
  return buildVibeSkillSnapshot(ctx, availableEntries);
}

export async function ensureVibeSkillsLinked(
  config: Record<string, unknown>,
  companyId: string,
  agentId: string,
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>,
): Promise<void> {
  try {
    await ensureVibeHomeDir(resolveVibeHome(config, companyId, agentId));
    const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
    if (availableEntries.length === 0) return;
    await syncPersistentSkillLinks(
      resolveVibeSkillsHome(config, companyId, agentId),
      availableEntries,
      resolveLegacyPaperclipDesiredSkillNames(config, availableEntries),
    );
  } catch (err) {
    if (onLog) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog("stdout", `[paperclip] Failed to sync Vibe skills: ${reason}\n`).catch(() => {});
    }
  }
}
