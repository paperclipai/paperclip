import { promises as fs } from "node:fs";
import path from "node:path";
import { isPlainRepositorySettingsFile, readPlainRepositorySettingsText } from "./repository-settings.js";

type Entries = {
  get(relative: string): { kind: string } | undefined;
  has(relative: string): boolean;
  [Symbol.iterator](): Iterator<[string, { kind: string }]>;
};

const LINK_FILES = new Set(["commondir", "gitdir"]);
const SETTINGS_FILES = new Set(["config", "config.worktree"]);
const STRUCTURE = new Set(["head", "objects", "refs", "reftable"]);

async function childNames(root: string, directory: string): Promise<Map<string, string>> {
  const names = await fs.readdir(path.join(root, directory)).catch(() => [] as string[]);
  return new Map(names.map((name) => [name.toLowerCase(), name]));
}

function isRepositoryLayout(names: ReadonlyMap<string, string>): boolean {
  return names.has("objects") && (names.has("refs") || names.has("reftable")) || names.has("head") && names.has("commondir");
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function linkStaysInside(file: string, directory: string, root: string): Promise<boolean> {
  const stats = await fs.lstat(file).catch(() => null);
  if (!stats?.isFile() || stats.size > 16 * 1024) return false;
  const target = (await fs.readFile(file, "utf8")).replace(/^gitdir:\s*/, "").trim();
  return !path.isAbsolute(target) && isInside(root, path.resolve(directory, target));
}

export async function findWithheldRepositoryEntries(input: {
  sourceDir: string;
  targetDir: string;
  source: Entries;
  isChanged: (relative: string) => boolean;
}): Promise<string[]> {
  const candidates = new Map<string, string[]>();
  const pointers: string[] = [];
  for (const [relative, entry] of input.source) {
    if (entry.kind === "dir" && !/(^|\/)(objects|refs|reftable|hooks)$/i.test(relative)) continue;
    const parts = relative.split("/");
    const name = parts.at(-1)!.toLowerCase();
    const directories = new Set<string>();
    if (STRUCTURE.has(name) || SETTINGS_FILES.has(name) || LINK_FILES.has(name) || name === "hooks") directories.add(parts.slice(0, -1).join("/"));
    parts.slice(0, -1).forEach((part, index) => {
      if (part.toLowerCase() === "hooks") directories.add(parts.slice(0, index).join("/"));
    });
    if (directories.size === 0 && name !== ".git") continue;
    if (!input.isChanged(relative)) continue;
    if (name === ".git" && entry.kind !== "dir") pointers.push(relative);
    for (const directory of directories) {
      const changed = candidates.get(directory);
      if (changed) changed.push(relative);
      else candidates.set(directory, [relative]);
    }
  }

  const withheld: string[] = [];
  for (const relative of pointers) {
    const directory = path.posix.dirname(relative);
    if (!await linkStaysInside(path.join(input.sourceDir, relative), path.join(input.sourceDir, directory), input.sourceDir)) withheld.push(relative);
  }
  for (const [directory, changed] of candidates) {
    const incoming = await childNames(input.sourceDir, directory);
    const existing = await childNames(input.targetDir, directory);
    if (!isRepositoryLayout(new Map([...existing, ...incoming]))) continue;
    const before = withheld.length;
    for (const relative of changed) {
      const name = relative.slice(directory ? directory.length + 1 : 0);
      const lower = name.toLowerCase();
      const file = path.join(input.sourceDir, relative);
      if (SETTINGS_FILES.has(lower)) {
        if (!await isPlainRepositorySettingsFile(file, path.join(input.sourceDir, directory), input.sourceDir)) withheld.push(relative);
      } else if (LINK_FILES.has(lower)) {
        if (lower === "commondir" && !await linkStaysInside(file, path.join(input.sourceDir, directory), input.sourceDir)) withheld.push(relative);
      } else if (lower === "hooks") {
        if (input.source.get(relative)?.kind !== "dir") withheld.push(relative);
      } else if (lower.startsWith("hooks/") && !lower.endsWith(".sample")) withheld.push(relative);
    }
    if (withheld.length > before || isRepositoryLayout(existing)) continue;
    const settings = [...SETTINGS_FILES].map((name) => existing.get(name)).filter((name): name is string => name !== undefined);
    const hooks = existing.get("hooks");
    const hookNames = hooks ? await fs.readdir(path.join(input.targetDir, directory, hooks)).catch(() => ["unreadable"]) : [];
    const plain = hookNames.every((name) => name.toLowerCase().endsWith(".sample")) && (await Promise.all(settings.map((name) =>
      isPlainRepositorySettingsFile(path.join(input.targetDir, directory, name), path.join(input.targetDir, directory), input.targetDir)))).every(Boolean);
    if (!plain) withheld.push(...changed.filter((relative) => STRUCTURE.has(path.posix.basename(relative).toLowerCase()) || LINK_FILES.has(path.posix.basename(relative).toLowerCase())));
  }
  return [...new Set(withheld)].sort();
}

export function isWithheldEntry(relative: string, withheld: ReadonlySet<string>): boolean {
  if (withheld.size === 0) return false;
  for (let current = relative; current; current = current.slice(0, Math.max(0, current.lastIndexOf("/")))) {
    if (withheld.has(current)) return true;
  }
  return false;
}

export async function writePlainRepositorySettings(input: {
  withheld: readonly string[];
  sourceDir: string;
  targetDir: string;
}): Promise<void> {
  for (const relative of input.withheld) {
    if (path.posix.basename(relative).toLowerCase() !== "config") continue;
    const target = path.join(input.targetDir, relative);
    if (await fs.lstat(target).catch(() => null)) continue;
    const source = path.join(input.sourceDir, relative);
    const text = await readPlainRepositorySettingsText(source, path.dirname(source), input.sourceDir);
    if (text !== null) await fs.writeFile(target, text, { flag: "wx" });
  }
}

const MAX_LISTED = 5;

export function describeWithheldRepositoryEntries(withheld: readonly string[]): string {
  const listed = withheld.slice(0, MAX_LISTED).map((relative) => JSON.stringify(relative)).join(", ");
  const more = withheld.length > MAX_LISTED ? ` and ${withheld.length - MAX_LISTED} more` : "";
  return `[paperclip] Paperclip did not copy back some Git settings or hooks that it does not recognize: ${listed}${more}. It kept the other settings and copied all other files.\n`;
}
