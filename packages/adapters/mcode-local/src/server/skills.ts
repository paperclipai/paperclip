import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterSkillContext,
  AdapterSkillSnapshot,
} from "@paperclipai/adapter-utils";
import {
  buildRuntimeMountedSkillSnapshot,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function buildMcodeSkillSnapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: "mcode_local",
    availableEntries,
    desiredSkills,
    mode: "unsupported",
    configuredDetail:
      "MiniMax Code does not expose a skills directory Paperclip can manage; desired skills are tracked in Paperclip but not delivered to the agent.",
  });
}

export async function listMcodeSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildMcodeSkillSnapshot(ctx.config);
}

export async function syncMcodeSkills(
  ctx: AdapterSkillContext,
  _desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  return buildMcodeSkillSnapshot(ctx.config);
}
