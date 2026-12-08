import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildRuntimeMountedSkillSnapshot,
  parseObject,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import { resolveCopilotHome } from "./home.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

export async function readCopilotSkills(config: Record<string, unknown>): Promise<{
  entries: PaperclipSkillEntry[];
  desiredKeys: string[];
}> {
  const entries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  return { entries, desiredKeys: resolveLegacyPaperclipDesiredSkillNames(config, entries) };
}

function resolveCopilotSkillsHome(config: Record<string, unknown>): string {
  return path.join(resolveCopilotHome(parseObject(config.env)), "skills");
}

async function buildCopilotSkillSnapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const { entries, desiredKeys } = await readCopilotSkills(config);
  const skillsHome = resolveCopilotSkillsHome(config);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: "copilot_local",
    availableEntries: entries,
    desiredSkills: desiredKeys,
    configuredDetail:
      "Will be linked into a per-run skills directory and handed to Copilot through COPILOT_SKILLS_DIRS on the next run.",
    externalInstalled: await readInstalledSkillTargets(skillsHome),
    externalLocationLabel: "~/.copilot/skills",
    externalDetail: "Installed outside Paperclip management in the Copilot skills home.",
    skillsHome,
  });
}

export async function listCopilotSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildCopilotSkillSnapshot(ctx.config);
}

export async function syncCopilotSkills(
  ctx: AdapterSkillContext,
  _desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  return buildCopilotSkillSnapshot(ctx.config);
}
