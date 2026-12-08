import fs from "node:fs/promises";
import path from "node:path";
import { isPaperclipSkillSourceMissing, type PaperclipSkillEntry } from "./server-utils.js";

export async function linkDesiredSkills(input: {
  targetDir: string;
  entries: readonly PaperclipSkillEntry[];
  desiredKeys: readonly string[];
}): Promise<string[]> {
  await fs.mkdir(input.targetDir, { recursive: true });
  const desired = new Set(input.desiredKeys);
  const linked: string[] = [];
  for (const entry of input.entries) {
    if (!desired.has(entry.key) || isPaperclipSkillSourceMissing(entry)) continue;
    await fs.symlink(entry.source, path.join(input.targetDir, entry.runtimeName));
    linked.push(entry.runtimeName);
  }
  return linked;
}
