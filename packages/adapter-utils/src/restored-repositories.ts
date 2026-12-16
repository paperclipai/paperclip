import { promises as fs } from "node:fs";
import path from "node:path";
import { formatRepositorySettings, isPlainRepositorySetting, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";

type Entries = {
  has(relative: string): boolean;
  [Symbol.iterator](): Iterator<[string, { kind: string }]>;
};

export type RestoredRepositoryPlan = {
  withheld: ReadonlySet<string>;
  kept: ReadonlySet<string>;
  ordinarySettings: ReadonlyMap<string, string>;
  overLimit: boolean;
};

export const RESTORED_SETTINGS_LIMITS = { files: 1_000, timeMs: 30_000 };

const SETTINGS_FILES = new Set(["config", "config.worktree"]);
const REPOSITORY_NAMES = new Set(["head", "objects", "refs", "commondir", "hooks", ...SETTINGS_FILES]);
const MAX_LINKS = 40;
const PARALLEL_FOLDERS = 8;

type Folder = { names: string[]; head: boolean };
type Location = { inside: string | null; links: string[] };

const at = (directory: string, name: string) => directory ? `${directory}/${name}` : name;
const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
const baseName = (relative: string) => relative.slice(relative.lastIndexOf("/") + 1).toLowerCase();

async function isRepositoryHead(file: string): Promise<boolean> {
  const stats = await fs.lstat(file).catch(() => null);
  if (stats?.isSymbolicLink()) return (await fs.readlink(file)).startsWith("refs/");
  if (!stats?.isFile()) return false;
  const handle = await fs.open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
    return /^(ref:\s*refs\/|[0-9a-f]{40})/i.test(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await handle.close();
  }
}

async function readFolder(root: string, directory: string): Promise<Folder> {
  const names = (await fs.readdir(path.join(root, directory)).catch(() => [] as string[])).filter((name) => REPOSITORY_NAMES.has(name.toLowerCase()));
  const heads = await Promise.all(names.filter((name) => name.toLowerCase() === "head").map((name) => isRepositoryHead(path.join(root, directory, name))));
  return { names, head: heads.includes(true) };
}

function opensAsRepository(folder: Folder, shared: boolean): boolean {
  const names = new Set(folder.names.map((name) => name.toLowerCase()));
  return (folder.head || shared) && names.has("objects") && names.has("refs") || folder.head && names.has("commondir");
}

async function listHooks(root: string, relative: string): Promise<string[]> {
  const stats = await fs.lstat(path.join(root, relative)).catch(() => null);
  if (!stats) return [];
  if (!stats.isDirectory()) return [relative];
  return (await fs.readdir(path.join(root, relative))).filter((name) => !name.toLowerCase().endsWith(".sample")).map((name) => `${relative}/${name}`);
}

async function readPointer(file: string): Promise<string | null> {
  const stats = await fs.lstat(file).catch(() => null);
  if (stats?.isSymbolicLink()) return baseName(file) === ".git" ? await fs.readlink(file) : null;
  if (!stats?.isFile() || stats.size > 16 * 1024) return null;
  return (await fs.readFile(file, "utf8")).replace(/^gitdir:\s*/, "").trim() || null;
}

export async function planRestoredRepositories(input: {
  sourceDir: string;
  targetDir: string;
  source: Entries;
  isChanged: (relative: string) => boolean | Promise<boolean>;
  isRemoved: (relative: string) => boolean;
  limits?: { files: number; timeMs: number };
}): Promise<RestoredRepositoryPlan> {
  const { sourceDir, targetDir, source } = input;
  const limits = input.limits ?? RESTORED_SETTINGS_LIMITS;
  const withheld = new Set<string>();
  const kept = new Set<string>();
  const ordinarySettings = new Map<string, string>();
  const changes = new Map<string, boolean>();
  const isChanged = async (relative: string) => {
    let changed = changes.get(relative);
    if (changed === undefined) changes.set(relative, changed = await input.isChanged(relative));
    return changed;
  };

  const folders = new Map<string, string[]>();
  const pointers: string[] = [];
  const symlinks: string[] = [];
  for (const [relative, entry] of source) {
    if (entry.kind === "symlink") symlinks.push(relative);
    const name = baseName(relative);
    if (name === ".git") {
      if (entry.kind !== "dir") pointers.push(relative);
    } else if (REPOSITORY_NAMES.has(name)) {
      const directory = parentOf(relative);
      const entries = folders.get(directory);
      if (entries) entries.push(relative);
      else folders.set(directory, [relative]);
      if (name === "commondir") pointers.push(relative);
    }
  }

  const realTarget = await fs.realpath(targetDir).catch(() => path.resolve(targetDir));
  const locate = async (directory: string, target: string, when: "before" | "after"): Promise<Location> => {
    const links: string[] = [];
    const pending = [target];
    let position = directory ? directory.split("/") : [];
    let depth = 0;
    while (pending.length > 0) {
      let next = pending.pop()!;
      if (path.isAbsolute(next)) {
        const relative = path.relative(realTarget, path.normalize(next));
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return { inside: null, links };
        position = [];
        next = relative;
      }
      const [name, ...rest] = next.split(/[\\/]+/);
      if (rest.length > 0) pending.push(rest.join("/"));
      if (!name || name === ".") continue;
      if (name === "..") {
        if (position.length === 0) return { inside: null, links };
        position.pop();
        continue;
      }
      const relative = [...position, name].join("/");
      let file = path.join(targetDir, relative);
      let stats = null;
      if (when === "after" && !isWithheldEntry(relative, withheld)) {
        stats = await fs.lstat(path.join(sourceDir, relative)).catch(() => null);
        if (stats) file = path.join(sourceDir, relative);
      }
      if (!stats && (when === "before" || !input.isRemoved(relative))) stats = await fs.lstat(file).catch(() => null);
      if (stats?.isSymbolicLink()) {
        links.push(relative);
        if ((depth += 1) > MAX_LINKS) return { inside: null, links };
        pending.push(await fs.readlink(file));
      } else {
        position.push(name);
      }
    }
    return { inside: position.join("/"), links };
  };

  const started = Date.now();
  let filesRead = 0;
  let overLimit = false;
  const unread = new Set<string>();
  const readSettings = async (root: string, relative: string): Promise<RepositorySetting[] | null> => {
    const remaining = started + limits.timeMs - Date.now();
    if (filesRead < limits.files && remaining > 0) {
      filesRead += 1;
      const settings = await readRepositorySettingsFile(path.join(root, relative), Math.min(10_000, remaining));
      if (settings !== null || Date.now() < started + limits.timeMs) return settings;
    }
    overLimit = true;
    unread.add(parentOf(relative));
    return null;
  };
  const ordinaryOf = async (settings: readonly RepositorySetting[], directory: string) => {
    const ordinary: RepositorySetting[] = [];
    for (const setting of settings) {
      if (setting.key === "core.worktree" ? (await locate(directory, setting.value, "after")).inside !== null : isPlainRepositorySetting(setting)) ordinary.push(setting);
    }
    return ordinary;
  };

  const keepPointersInside = async () => {
    let links = false;
    for (const relative of symlinks) links ||= await isChanged(relative);
    const check = async (relative: string, directory: string, target: string | null) => {
      const after = target === null ? { inside: null, links: [] } : await locate(directory, target, "after");
      if (after.inside !== null) return false;
      if (await isChanged(relative)) return true;
      if (target === null || (await locate(directory, target, "before")).inside === null) return false;
      for (const link of after.links) if (source.has(link) && await isChanged(link)) withheld.add(link);
      return false;
    };
    for (let size = -1; size !== withheld.size;) {
      size = withheld.size;
      for (const relative of pointers) {
        if (withheld.has(relative) || !links && !await isChanged(relative)) continue;
        if (await check(relative, parentOf(relative), await readPointer(path.join(sourceDir, relative)))) withheld.add(relative);
      }
      if (!links) continue;
      for (const entries of folders.values()) {
        for (const relative of entries) {
          if (!SETTINGS_FILES.has(baseName(relative)) || await isChanged(relative)) continue;
          const text = await fs.readFile(path.join(targetDir, relative), "utf8").catch(() => "");
          if (text.length > 1024 * 1024 || !/worktree/i.test(text)) continue;
          const settings = await readSettings(targetDir, relative);
          if (!settings) {
            for (const link of symlinks) if (await isChanged(link) && (await locate("", link, "after")).inside === null) withheld.add(link);
          }
          for (const setting of settings ?? []) {
            if (setting.key === "core.worktree") await check(relative, parentOf(relative), setting.value);
          }
        }
      }
    }
  };
  await keepPointersInside();

  const shared = new Map<string, string>();
  for (const relative of pointers) {
    if (baseName(relative) !== "commondir" || withheld.has(relative)) continue;
    const target = await readPointer(path.join(sourceDir, relative));
    const location = target === null ? null : (await locate(parentOf(relative), target, "after")).inside;
    if (location !== null) shared.set(parentOf(relative), location);
  }
  const sharedTargets = new Set(shared.values());

  const judged = new Map<string, Promise<{ isOrdinary: () => Promise<boolean>; opensAlready: boolean; opensAfter: boolean; existing: Folder }>>();
  const judge = (directory: string) => {
    let result = judged.get(directory);
    if (!result) judged.set(directory, result = judgeFolder(directory));
    return result;
  };
  const judgeFolder = async (directory: string) => {
    const incoming = await readFolder(sourceDir, directory);
    const existing = await readFolder(targetDir, directory);
    const isShared = sharedTargets.has(directory);
    const opensAlready = opensAsRepository(existing, isShared);
    const staying = existing.names.filter((name) => incoming.names.includes(name) || !input.isRemoved(at(directory, name)));
    const incomingHead = incoming.names.some((name) => name.toLowerCase() === "head");
    const after = { names: [...incoming.names, ...staying], head: incomingHead ? incoming.head : existing.head && staying.some((name) => name.toLowerCase() === "head") };
    if (!opensAsRepository(after, isShared)) return { isOrdinary: async () => true, opensAlready, opensAfter: false, existing };
    for (const name of incoming.names) {
      const relative = at(directory, name);
      const lower = name.toLowerCase();
      if (SETTINGS_FILES.has(lower) && await isChanged(relative)) {
        const settings = await readSettings(sourceDir, relative);
        const ordinary = settings && await ordinaryOf(settings, directory);
        if (!ordinary || ordinary.length !== settings.length) {
          withheld.add(relative);
          if (ordinary && !existing.names.includes(name)) ordinarySettings.set(relative, formatRepositorySettings(ordinary));
        }
      } else if (lower === "hooks") {
        for (const hook of await listHooks(sourceDir, relative)) if (await isChanged(hook)) withheld.add(hook);
      }
    }
    const stayingSettings: string[] = [];
    let hooks = false;
    for (const name of existing.names) {
      const relative = at(directory, name);
      const lower = name.toLowerCase();
      if (SETTINGS_FILES.has(lower)) {
        if (!source.has(relative) && input.isRemoved(relative)) {
          if (opensAlready) kept.add(relative);
        } else if (!source.has(relative) || withheld.has(relative) || !await isChanged(relative)) stayingSettings.push(relative);
      } else if (lower === "hooks") {
        for (const hook of await listHooks(targetDir, relative)) {
          if (source.has(hook) || !input.isRemoved(hook)) hooks = true;
          else if (opensAlready) kept.add(hook);
        }
      }
    }
    let ordinary: Promise<boolean> | undefined;
    const isOrdinary = () => ordinary ??= checkStayingFiles();
    const checkStayingFiles = async () => {
      if (hooks) return false;
      for (const relative of stayingSettings) {
        const settings = await readSettings(targetDir, relative);
        if (!settings || (await ordinaryOf(settings, directory)).length !== settings.length) return false;
      }
      return !unread.has(directory);
    };
    return { isOrdinary, opensAlready, opensAfter: true, existing };
  };

  const waiting = [...folders.keys()];
  await Promise.all(Array.from({ length: PARALLEL_FOLDERS }, async () => {
    for (let directory = waiting.pop(); directory !== undefined; directory = waiting.pop()) await judge(directory);
  }));
  for (const [directory, entries] of folders) {
    const result = await judge(directory);
    if (!result.opensAfter) continue;
    const common = shared.get(directory);
    const linkChanged = common !== undefined && (await Promise.all(entries.filter((relative) => baseName(relative) === "commondir").map(isChanged))).includes(true);
    if (result.opensAlready && !linkChanged) continue;
    if (await result.isOrdinary() && (common === undefined || await (await judge(common)).isOrdinary())) continue;
    const present = new Set(result.existing.names.map((name) => name.toLowerCase()));
    const completes = result.existing.head || sharedTargets.has(directory)
      ? (name: string) => name === "commondir" || (name === "objects" || name === "refs") && !present.has(name)
      : (name: string) => name === "head";
    for (const relative of entries) if (completes(baseName(relative))) withheld.add(relative);
  }
  return { withheld, kept, ordinarySettings, overLimit };
}

export function isWithheldEntry(relative: string, withheld: ReadonlySet<string>): boolean {
  if (withheld.size === 0) return false;
  for (let current = relative; current; current = parentOf(current)) {
    if (withheld.has(current)) return true;
  }
  return false;
}

async function readEntry(file: string): Promise<string | null> {
  const stats = await fs.lstat(file).catch(() => null);
  if (!stats) return null;
  if (stats.isDirectory()) return "dir";
  if (stats.isSymbolicLink()) return `symlink:${await fs.readlink(file)}`;
  return `file:${stats.mode & 0o777}:${stats.size > 1024 * 1024 ? stats.mtimeMs : (await fs.readFile(file)).toString("base64")}`;
}

async function listEntries(root: string, directory = "", entries = new Map<string, { kind: string }>()) {
  for (const entry of await fs.readdir(path.join(root, directory), { withFileTypes: true })) {
    const relative = at(directory, entry.name);
    entries.set(relative, { kind: entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "symlink" : "file" });
    if (entry.isDirectory()) await listEntries(root, relative, entries);
  }
  return entries;
}

export async function applyRepositoryPlanToStaging(input: {
  stagingDir: string;
  localDir: string;
  isPreserved: (relative: string) => boolean;
}): Promise<RestoredRepositoryPlan> {
  const { stagingDir, localDir } = input;
  const source = await listEntries(stagingDir);
  const plan = await planRestoredRepositories({
    sourceDir: stagingDir, targetDir: localDir, source,
    isChanged: async (relative) => await readEntry(path.join(stagingDir, relative)) !== await readEntry(path.join(localDir, relative)),
    isRemoved: (relative) => !source.has(relative) && !input.isPreserved(relative),
  });
  for (const relative of [...plan.withheld, ...plan.kept]) {
    const [staged, local] = [path.join(stagingDir, relative), path.join(localDir, relative)];
    await fs.rm(staged, { recursive: true, force: true });
    if (await fs.lstat(local).catch(() => null)) await fs.cp(local, staged, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
  await writeOrdinarySettings(plan, stagingDir);
  return plan;
}

export async function writeOrdinarySettings(plan: RestoredRepositoryPlan, directory: string): Promise<void> {
  for (const [relative, text] of plan.ordinarySettings) {
    await fs.writeFile(path.join(directory, relative), text, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
}

const MAX_LISTED = 5;

function list(entries: ReadonlySet<string>): string {
  const listed = [...entries].sort().slice(0, MAX_LISTED).map((relative) => JSON.stringify(relative)).join(", ");
  return entries.size > MAX_LISTED ? `${listed} and ${entries.size - MAX_LISTED} more` : listed;
}

export function describeRestoredRepositories(plan: RestoredRepositoryPlan): string | null {
  const sentences: string[] = [];
  if (plan.withheld.size > 0) sentences.push(`Paperclip did not copy back some Git settings, hooks or links that it does not recognize: ${list(plan.withheld)}. It kept the ordinary settings and copied all other files.`);
  if (plan.kept.size > 0) sentences.push(`The run deleted some Git settings or hooks, but the local files stay: ${list(plan.kept)}.`);
  if (plan.overLimit) sentences.push("There were too many Git settings files to check, so Paperclip left out the others.");
  return sentences.length > 0 ? `[paperclip] ${sentences.join(" ")}\n` : null;
}
