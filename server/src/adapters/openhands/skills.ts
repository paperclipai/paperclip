import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const MAX_DESCRIPTION_CHARS = 1024;

export type OpenHandsSkillPayload = {
  name: string;
  content: string;
  description: string | null;
  is_agentskills_format: true;
  trigger: null;
};

export type RuntimeSkillResult =
  | { ok: true; skills: OpenHandsSkillPayload[] }
  | { ok: false; reason: string };

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function splitSkillMarkdown(markdown: string): { description: string | null; body: string } {
  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (!match) return { description: null, body: normalized.trim() };
  let description: string | null = null;
  const lines = match[1].split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const field = /^description:\s*(.*)$/.exec(lines[index]!);
    if (!field) continue;
    let value = field[1]!.trim();
    const block = /^([>|])[+-]?$/.exec(value);
    if (block) {
      const parts: string[] = [];
      while (index + 1 < lines.length && (/^\s+\S/.test(lines[index + 1]!) || lines[index + 1]!.trim() === "")) {
        index += 1;
        parts.push(lines[index]!.trim());
      }
      value = block[1] === ">" ? parts.filter(Boolean).join(" ") : parts.join("\n").trim();
    } else {
      value = unquote(value);
    }
    description = value.length > 0 ? value.slice(0, MAX_DESCRIPTION_CHARS) : null;
  }
  return { description, body: normalized.slice(match[0].length).trim() };
}

export async function readRuntimeSkills(config: Record<string, unknown>): Promise<RuntimeSkillResult> {
  if (!Object.prototype.hasOwnProperty.call(config, "paperclipRuntimeSkills")) return { ok: true, skills: [] };
  const entries = await readPaperclipRuntimeSkillEntries(config, moduleDir);
  const desired = new Set(resolveLegacyPaperclipDesiredSkillNames(config, entries));
  const skills: OpenHandsSkillPayload[] = [];
  for (const entry of entries) {
    if (!desired.has(entry.key)) continue;
    if (isPaperclipSkillSourceMissing(entry)) {
      return { ok: false, reason: entry.missingDetail ?? `Skill "${entry.key}" is not available.` };
    }
    let markdown: string;
    try {
      markdown = await fs.readFile(path.join(entry.source, "SKILL.md"), "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `Cannot read skill "${entry.key}": ${message}` };
    }
    const { description, body } = splitSkillMarkdown(markdown);
    skills.push({
      name: entry.runtimeName,
      content: body,
      description,
      is_agentskills_format: true,
      trigger: null,
    });
  }
  return { ok: true, skills };
}
