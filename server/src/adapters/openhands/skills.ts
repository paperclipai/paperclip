import { createHash } from "node:crypto";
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
const MAX_SKILL_FILES = 200;
const MAX_SKILL_BYTES = 20 * 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "__pycache__"]);

export type OpenHandsSkillPayload = {
  name: string;
  content: string;
  description: string | null;
  is_agentskills_format: true;
  trigger: null;
  source?: string;
};

export type SkillFileUpload = { localPath: string; remotePath: string };

export type RuntimeSkillResult =
  | { ok: true; skills: OpenHandsSkillPayload[]; uploads: SkillFileUpload[] }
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

async function listSkillFiles(root: string): Promise<{ files: string[]; bytes: number }> {
  const files: string[] = [];
  let bytes = 0;
  const pending = [""];
  while (pending.length > 0) {
    const relativeDir = pending.pop()!;
    const entries = await fs.readdir(path.join(root, relativeDir), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const relativePath = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(relativePath);
        continue;
      }
      if (!entry.isFile() || relativePath === "SKILL.md") continue;
      files.push(relativePath);
      bytes += (await fs.stat(path.join(root, relativePath))).size;
    }
  }
  return { files: files.sort(), bytes };
}

export async function readRuntimeSkills(
  config: Record<string, unknown>,
  options: { remoteRoot?: string } = {},
): Promise<RuntimeSkillResult> {
  if (!Object.prototype.hasOwnProperty.call(config, "paperclipRuntimeSkills")) {
    return { ok: true, skills: [], uploads: [] };
  }
  const entries = await readPaperclipRuntimeSkillEntries(config, moduleDir);
  const desired = new Set(resolveLegacyPaperclipDesiredSkillNames(config, entries));
  const skills: OpenHandsSkillPayload[] = [];
  const uploads: SkillFileUpload[] = [];
  let totalFiles = 0;
  let totalBytes = 0;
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
    let source: string | undefined;
    if (options.remoteRoot) {
      let listed: { files: string[]; bytes: number };
      try {
        listed = await listSkillFiles(entry.source);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `Cannot read the files of skill "${entry.key}": ${message}` };
      }
      totalFiles += listed.files.length;
      totalBytes += listed.bytes;
      if (totalFiles > MAX_SKILL_FILES || totalBytes > MAX_SKILL_BYTES) {
        return {
          ok: false,
          reason: `The selected skills have more than ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES / (1024 * 1024)} MB of supporting files.`,
        };
      }
      if (listed.files.length > 0) {
        const digest = createHash("sha256");
        digest.update(markdown);
        for (const file of listed.files) {
          const bytes = await fs.readFile(path.join(entry.source, ...file.split("/")));
          digest.update(`\0${file}\0${bytes.byteLength}\0`);
          digest.update(bytes);
        }
        const version = digest.digest("hex").slice(0, 16);
        const remoteDir = path.posix.join(options.remoteRoot, `${entry.runtimeName}-${version}`);
        source = path.posix.join(remoteDir, "SKILL.md");
        uploads.push({ localPath: path.join(entry.source, "SKILL.md"), remotePath: source });
        for (const file of listed.files) {
          uploads.push({ localPath: path.join(entry.source, ...file.split("/")), remotePath: path.posix.join(remoteDir, file) });
        }
      }
    }
    skills.push({
      name: entry.runtimeName,
      content: body,
      description,
      is_agentskills_format: true,
      trigger: null,
      ...(source ? { source } : {}),
    });
  }
  return { ok: true, skills, uploads };
}
