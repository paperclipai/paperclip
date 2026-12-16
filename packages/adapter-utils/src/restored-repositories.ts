import { createHash, randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { formatRepositorySettings, isPlainRepositorySetting, readRepositorySettingsFile } from "./repository-settings.js";

type Entries = {
  has(relative: string): boolean;
  [Symbol.iterator](): Iterator<[string, { kind: string }]>;
};

export type RestoredRepositoryPlan = {
  withheld: ReadonlySet<string>;
  kept: ReadonlySet<string>;
  ordinarySettings: ReadonlyMap<string, string>;
  overLimit: boolean;
  unchecked: boolean;
  allGitChanges: boolean;
  staysLocal: (relative: string) => boolean;
};

export type RestoredSettingsLimits = { files: number; bytes: number; timeMs: number };
export const RESTORED_SETTINGS_LIMITS: RestoredSettingsLimits = { files: 1_000, bytes: 64 * 1024 * 1024, timeMs: 30_000 };

const SETTINGS_FILES = ["config", "config.worktree"];
const REPOSITORY_NAMES = [".git", "HEAD", "objects", "refs", "commondir", "hooks", ...SETTINGS_FILES];
const MAX_LINKS = 40;
const MAX_INCLUDES = 10;
const MAX_INCLUDE_ENTRIES = 100;
const MAX_HOOKS = 100;
const MAX_LISTED_SETTINGS = 200;
const MAX_LISTED_LENGTH = 64 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_NEW_SETTINGS_BYTES = 1024 * 1024;
const MAX_LOCAL_SETTINGS_BYTES = 16 * 1024 * 1024;
const MAX_TARGET_LENGTH = 4096;
const MAX_TARGET_PARTS = 256;
const PARALLEL = 8;

type Kind = "file" | "dir" | "symlink" | "other";
type Entry = { kind: Kind; file: string; isLocal: boolean; size: number; version: string };
type Place = { inside: string | null; outside: string };
type Input = { paths: string[]; same: string | null; settings?: Entry; effects: () => Promise<string[]> };
type Inputs = Map<string, Input[]>;
type SettingsText = { hash: string; hasInclude: boolean; hasWorktree: boolean };
type Settings = { effects: string[]; worktrees: string[]; includes: string[] };

const at = (directory: string, name: string) => directory ? `${directory}/${name}` : name;
const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
const baseName = (relative: string) => relative.slice(relative.lastIndexOf("/") + 1);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function once<T>(work: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => result ??= work();
}

function* ancestorsOf(relative: string): Generator<string> {
  for (let current = parentOf(relative); current; current = parentOf(current)) yield current;
}

async function readEntry(file: string, isLocal: boolean): Promise<Entry | null> {
  const stats = await fs.lstat(file, { bigint: true }).catch(() => null);
  return stats && {
    file, isLocal, size: Number(stats.size), version: `${stats.ino} ${stats.size} ${stats.mode} ${stats.mtimeNs} ${stats.ctimeNs}`,
    kind: stats.isFile() ? "file" : stats.isDirectory() ? "dir" : stats.isSymbolicLink() ? "symlink" : "other",
  };
}

const isUnchanged = async (entry: Entry) => (await readEntry(entry.file, entry.isLocal))?.version === entry.version;

async function contentHash(entry: Entry): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(entry.file)) hash.update(chunk as Buffer);
  return await isUnchanged(entry) ? `${((await fs.stat(entry.file)).mode & 0o111) !== 0}:${hash.digest("hex")}` : entry.version;
}

async function isRepositoryHead(entry: Entry): Promise<boolean> {
  if (entry.kind === "symlink") return (await fs.readlink(entry.file)).startsWith("refs/");
  if (entry.kind !== "file") return false;
  const handle = await fs.open(entry.file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
    return /^(ref:\s*refs\/|[0-9a-f]{40})/i.test(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await handle.close();
  }
}

let lastPause = 0;
async function pause(): Promise<void> {
  if (performance.now() - lastPause < 15) return;
  await new Promise((resolve) => { setImmediate(resolve); });
  lastPause = performance.now();
}

async function inParallel<T>(values: Iterable<T>, work: (value: T) => Promise<void>): Promise<void> {
  const waiting = [...values];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let value = waiting.pop(); value !== undefined; value = waiting.pop()) {
      await work(value);
      await pause();
    }
  }));
}

async function tellsCaseApart(directory: string): Promise<boolean> {
  const exists = (name: string) => fs.lstat(path.join(directory, name)).then(() => true, () => false);
  const names = new Set(await fs.readdir(directory));
  for (const name of names) {
    const other = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();
    if (other !== name) return names.has(other) || !await exists(other);
  }
  const probe = `.paperclip-case-${randomUUID()}`;
  await fs.writeFile(path.join(directory, probe), "", { flag: "wx" });
  try {
    return !await exists(probe.toUpperCase());
  } finally {
    await fs.rm(path.join(directory, probe), { force: true });
  }
}

class SettingsReader {
  overLimit = false;
  private readonly started = Date.now();
  private files = 0;
  private bytes = 0;
  private readonly texts = new Map<string, Promise<SettingsText | null>>();
  private readonly parsed = new Map<string, Promise<Settings | null>>();
  constructor(private readonly limits: RestoredSettingsLimits) {}

  text(entry: Entry): Promise<SettingsText | null> {
    const id = JSON.stringify([entry.file, entry.version]);
    let result = this.texts.get(id);
    if (!result) this.texts.set(id, result = this.allows(entry) ? this.read(entry) : Promise.resolve(null));
    return result;
  }

  settings(entry: Entry, { hash }: SettingsText): Promise<Settings | null> {
    let result = this.parsed.get(hash);
    if (!result) this.parsed.set(hash, result = this.parse(entry));
    return result;
  }

  private remaining() {
    return this.started + this.limits.timeMs - Date.now();
  }

  private allows(entry: Entry): boolean {
    if (entry.isLocal) return entry.size <= MAX_LOCAL_SETTINGS_BYTES;
    if (entry.size > MAX_NEW_SETTINGS_BYTES) return false;
    if (this.files >= this.limits.files || this.bytes + entry.size > this.limits.bytes || this.remaining() <= 0) {
      this.overLimit = true;
      return false;
    }
    this.files += 1;
    this.bytes += entry.size;
    return true;
  }

  private async read(entry: Entry): Promise<SettingsText | null> {
    const text = await fs.readFile(entry.file, "utf8").catch(() => null);
    return text === null ? null : { hash: sha256(text), hasInclude: /include/i.test(text), hasWorktree: /worktree/i.test(text) };
  }

  private async parse(entry: Entry): Promise<Settings | null> {
    if (this.remaining() <= 0) return null;
    const settings = await readRepositorySettingsFile(entry.file, Math.min(10_000, this.remaining()), MAX_LOCAL_SETTINGS_BYTES);
    if (!settings || !await isUnchanged(entry)) return null;
    const worktrees = new Set<string>();
    const effects = new Set<string>();
    let length = 0;
    for (const setting of settings) {
      if (setting.key === "core.worktree") worktrees.add(setting.value);
      else if (!isPlainRepositorySetting(setting)) effects.add(`setting ${setting.key}=${setting.value}`);
    }
    for (const value of [...effects, ...worktrees]) length += value.length;
    const isLong = effects.size + worktrees.size > MAX_LISTED_SETTINGS || length > MAX_LISTED_LENGTH;
    const includes = new Set<string>();
    for (const { key, value } of settings) {
      if (/^include(if\..*)?\.path$/.test(key) && !value.startsWith("~") && includes.size <= MAX_INCLUDE_ENTRIES) includes.add(value);
    }
    return { effects: isLong ? [`settings ${(await this.text(entry))!.hash}`] : [...effects], worktrees: isLong ? [] : [...worktrees], includes: [...includes] };
  }
}

abstract class WorkspaceView {
  readonly touched = new Set<string>();
  readonly listed = new Set<string>();
  private readonly entries = new Map<string, Promise<Entry | null>>();
  constructor(private readonly root: string) {}

  protected abstract read(relative: string): Promise<Entry | null>;
  protected abstract children(directory: string): Promise<Iterable<string>>;
  protected abstract spellings(relative: string): Promise<readonly string[] | null>;

  entry(relative: string): Promise<Entry | null> {
    this.touched.add(relative);
    let result = this.entries.get(relative);
    if (!result) this.entries.set(relative, result = this.read(relative));
    return result;
  }

  async list(directory: string): Promise<Iterable<string>> {
    this.listed.add(directory);
    return await this.children(directory);
  }

  async find(relative: string): Promise<{ relative: string; entry: Entry | null } | null> {
    const spellings = await this.spellings(relative);
    if (!spellings) return null;
    for (const spelling of spellings) {
      const entry = await this.entry(spelling);
      if (entry) return { relative: spelling, entry };
    }
    return { relative, entry: null };
  }

  async locate(directory: string, target: string): Promise<Place> {
    let position = directory ? directory.split("/") : [];
    let missing = false;
    let parts = 0;
    let pending: string[] = [];
    const tooLong = { inside: null, outside: `${directory} ${sha256(target)} is too long` };
    const add = (text: string): boolean => {
      if (text.length > MAX_TARGET_LENGTH) return false;
      const names = text.split(/[\\/]+/).filter((name) => name && name !== ".");
      parts += names.length;
      pending.push(...names.reverse());
      return parts <= MAX_TARGET_PARTS;
    };
    const leave = (next: string): Place | null => {
      const absolute = path.resolve(this.root, ...position, next, ...[...pending].reverse());
      const relative = path.relative(this.root, absolute);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return { inside: null, outside: `${absolute} ${missing}` };
      position = [];
      pending = [];
      return add(relative) ? null : tooLong;
    };
    const follow = (text: string): Place | null => {
      if (path.isAbsolute(text)) return text.length > MAX_TARGET_LENGTH ? tooLong : leave(text);
      return add(text) ? null : tooLong;
    };
    let stop = follow(target);
    for (let links = 0; !stop && pending.length > 0;) {
      const name = pending.pop()!;
      if (name === "..") {
        if (position.length > 0) position.pop();
        else stop = leave("..");
        continue;
      }
      const found = await this.find([...position, name].join("/"));
      if (!found) return { inside: null, outside: `${[...position, name].join("/")} has two spellings` };
      if (found.entry?.kind !== "symlink") {
        position = found.relative.split("/");
        missing ||= !found.entry;
      } else if ((links += 1) > MAX_LINKS) return { inside: null, outside: `${found.relative} loops` };
      else {
        position = found.relative.split("/").slice(0, -1);
        stop = follow(await fs.readlink(found.entry.file));
      }
    }
    return stop ?? { inside: position.join("/"), outside: "" };
  }
}

type PlanInput = {
  sourceDir: string;
  targetDir: string;
  source: Entries;
  local: Entries;
  isChanged: (relative: string) => boolean | Promise<boolean>;
  isRemoved: (relative: string) => boolean;
  limits?: RestoredSettingsLimits;
};

export async function planRestoredRepositories(input: PlanInput): Promise<RestoredRepositoryPlan> {
  const isCaseSensitive = await tellsCaseApart(input.targetDir);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const plan = await planOnce(input, isCaseSensitive);
    if (plan) return plan;
  }
  throw Object.assign(new Error("Paperclip could not restore the workspace, because it could not confirm that the Git data stays as it was."), { code: "WORKSPACE_RESTORE_INVALID_GIT_METADATA" });
}

async function planOnce(input: PlanInput, isCaseSensitive: boolean): Promise<RestoredRepositoryPlan | null> {
  const { sourceDir, targetDir, source } = input;
  const reader = new SettingsReader(input.limits ?? RESTORED_SETTINGS_LIMITS);
  const withheld = new Set<string>();
  const withheldIds = new Set<string>();
  const kept = new Set<string>();
  const ordinarySettings = new Map<string, string>();

  const idOf = (relative: string) => isCaseSensitive ? relative : relative.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
  const isNamed = (relative: string, name: string) => idOf(baseName(relative)) === idOf(name);
  const repositoryNames = new Set(REPOSITORY_NAMES.map(idOf));
  const withhold = (relative: string) => {
    withheld.add(relative);
    withheldIds.add(idOf(relative));
  };
  const isWithheld = (relative: string): boolean => {
    if (withheldIds.size === 0) return false;
    const id = idOf(relative);
    if (withheldIds.has(id)) return true;
    for (const ancestor of ancestorsOf(id)) if (withheldIds.has(ancestor)) return true;
    return false;
  };

  const folders = new Map<string, Set<string>>();
  const spellings = new Map<string, string[]>();
  const clashes = new Set<string>();
  const links = new Set<string>();
  const sourceFolders = new Set<string>();
  const note = (relative: string, kind: string, isSource = false) => {
    if (kind === "symlink") links.add(relative);
    if (!isCaseSensitive) {
      const id = idOf(relative);
      const known = spellings.get(id);
      if (!known) spellings.set(id, [relative]);
      else if (!known.includes(relative)) {
        known.push(relative);
        if (isSource) clashes.add(id);
      }
    }
    if (!repositoryNames.has(idOf(baseName(relative)))) return;
    const directory = idOf(parentOf(relative));
    const names = folders.get(directory);
    if (names) names.add(relative);
    else folders.set(directory, new Set([relative]));
  };
  for (const [relative, { kind }] of source) {
    note(relative, kind, true);
    if (kind === "dir") sourceFolders.add(relative);
  }
  for (const [relative, { kind }] of input.local) note(relative, kind);
  const noteLocal = async (directory: string) => {
    for (const entry of await fs.readdir(path.join(targetDir, directory), { withFileTypes: true }).catch(() => [])) {
      if (repositoryNames.has(idOf(entry.name))) note(at(directory, entry.name), entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "dir");
    }
  };
  await noteLocal("");
  await noteLocal(".git");
  for (const name of await fs.readdir(path.join(targetDir, ".git/worktrees")).catch(() => [])) await noteLocal(`.git/worktrees/${name}`);
  const spellingsOf = (relative: string) => spellings.get(idOf(relative)) ?? [relative];

  const changes = new Map<string, Promise<boolean>>();
  const arrives = async (relative: string): Promise<boolean> => {
    if (!source.has(relative) || isWithheld(relative)) return false;
    let changed = changes.get(relative);
    if (!changed) changes.set(relative, changed = Promise.resolve(input.isChanged(relative)));
    return await changed;
  };
  const arrivingObstacles = async (relative: string): Promise<string[]> => {
    const found: string[] = [];
    for (const ancestor of ancestorsOf(relative)) {
      for (const spelling of spellingsOf(ancestor)) if (!sourceFolders.has(spelling) && await arrives(spelling)) found.push(spelling);
    }
    return found;
  };
  const blockedFolders = new Map<string, Promise<boolean>>();
  const isBlocked = (relative: string): Promise<boolean> => {
    const directory = parentOf(relative);
    if (!directory) return Promise.resolve(false);
    let result = blockedFolders.get(directory);
    if (!result) blockedFolders.set(directory, result = (async () => await isBlocked(directory) || ((await readEntry(path.join(targetDir, directory), true))?.kind ?? "dir") !== "dir")());
    return result;
  };
  const isOutOfReach = async (relative: string) => {
    for (const ancestor of ancestorsOf(relative)) if (await arrives(ancestor)) return false;
    return await isBlocked(relative);
  };
  const localEntry = async (relative: string) => await isBlocked(relative) ? null : await readEntry(path.join(targetDir, relative), true);
  const removals = new Map<string, boolean>();
  const isRemoved = (relative: string): boolean => {
    let removed = removals.get(relative);
    if (removed === undefined) removals.set(relative, removed = input.isRemoved(relative));
    return removed && !isWithheld(relative);
  };
  const childrenByFolder = once(async () => {
    const children = new Map<string, string[]>();
    for (const [relative] of source) {
      const directory = idOf(parentOf(relative));
      const siblings = children.get(directory);
      if (siblings) siblings.push(baseName(relative));
      else children.set(directory, [baseName(relative)]);
    }
    return children;
  });
  const childrenInSource = async (directory: string) => (await childrenByFolder()).get(idOf(directory)) ?? [];
  const localChildren = async (directory: string) => await isBlocked(at(directory, "x")) ? [] : await fs.readdir(path.join(targetDir, directory)).catch(() => []);

  const root = await fs.realpath(targetDir).catch(() => path.resolve(targetDir));
  class BeforeView extends WorkspaceView {
    protected read(relative: string) { return localEntry(relative); }
    protected children(directory: string) { return localChildren(directory); }
    protected async spellings(relative: string) { return [relative]; }
  }
  class AfterView extends WorkspaceView {
    private readonly staying = new Map<string, Promise<boolean>>();
    private readonly receiving = new Map<string, Promise<boolean>>();
    private stays(relative: string): Promise<boolean> {
      let result = this.staying.get(relative);
      if (!result) this.staying.set(relative, result = this.checkStays(relative));
      return result;
    }
    private async checkStays(relative: string): Promise<boolean> {
      if (!isRemoved(relative) || kept.has(relative)) return true;
      if ((await localEntry(relative))?.kind !== "dir") return false;
      for (const name of await fs.readdir(path.join(targetDir, relative))) if (await this.stays(at(relative, name))) return true;
      return false;
    }
    private receives(directory: string): Promise<boolean> {
      let result = this.receiving.get(directory);
      if (!result) this.receiving.set(directory, result = this.checkReceives(directory));
      return result;
    }
    private async checkReceives(directory: string): Promise<boolean> {
      for (const name of await childrenInSource(directory)) {
        const child = at(directory, name);
        if (await arrives(child) || sourceFolders.has(child) && await this.receives(child)) return true;
      }
      return false;
    }
    protected async read(relative: string): Promise<Entry | null> {
      if (await arrives(relative)) return await readEntry(path.join(sourceDir, relative), false);
      const local = await localEntry(relative);
      if (local && await this.stays(relative) && (await arrivingObstacles(relative)).length === 0) return local;
      return sourceFolders.has(relative) && await this.receives(relative) ? { kind: "dir", file: path.join(targetDir, relative), isLocal: true, size: 0, version: "" } : null;
    }
    protected async children(directory: string) { return new Set([...await childrenInSource(directory), ...await localChildren(directory)]); }
    protected async spellings(relative: string) {
      if (isCaseSensitive) return [relative];
      if (clashes.has(idOf(relative))) return null;
      const known = spellingsOf(relative);
      const arriving: string[] = [];
      for (const spelling of known) if (await arrives(spelling)) arriving.push(spelling);
      return [...new Set([...arriving, ...known.includes(relative) ? [relative] : [], ...known])];
    }
  }

  const uncheckedFolders = new Set<string>();
  const collectInputs = async (view: WorkspaceView): Promise<Inputs> => {
    const inputs: Inputs = new Map();
    const named = async (directory: string, name: string): Promise<string[]> => {
      const found: string[] = [];
      for (const candidate of folders.get(idOf(directory)) ?? []) if (isNamed(candidate, name) && await view.entry(candidate)) found.push(candidate);
      return found;
    };
    const readPointer = async (entry: Entry | null, prefix = ""): Promise<{ target: string | null; isPointer: boolean; id: string }> => {
      if (entry?.kind === "symlink") return { target: await fs.readlink(entry.file), isPointer: true, id: "" };
      if (entry?.kind !== "file") return { target: null, isPointer: true, id: entry?.kind ?? "" };
      if (entry.size > MAX_NEW_SETTINGS_BYTES) return { target: null, isPointer: true, id: entry.version };
      const text = await fs.readFile(entry.file, "utf8");
      return { target: text.slice(prefix.length).replace(/[\r\n]+$/, ""), isPointer: text.startsWith(prefix), id: "" };
    };
    const describePointer = async (relative: string, directory: string, { target, id }: { target: string | null; id: string }): Promise<{ place: Place | null; input: Input }> => {
      const place = target === null ? null : await view.locate(directory, target);
      return { place, input: { paths: [relative], same: null, effects: async () => place?.inside != null ? [] : [`pointer ${place?.outside ?? `unreadable ${id}`}`] } };
    };

    const files = new Map<string, Promise<{ place: Place; entry: Entry | null; text: SettingsText | null }>>();
    const openSettings = (directory: string, name: string) => {
      const id = JSON.stringify([directory, name]);
      let result = files.get(id);
      if (!result) files.set(id, result = (async () => {
        const place = await view.locate(directory, name);
        const entry = place.inside === null ? null : await view.entry(place.inside);
        return { place, entry, text: entry?.kind === "file" ? await reader.text(entry) : null };
      })());
      return result;
    };
    const addSettings = async (found: Input[], owner: string, roots: Array<{ directory: string; name: string }>) => {
      const pending = roots.map((file) => ({ ...file, depth: 0 }));
      const seen = new Set(roots.map(({ directory, name }) => JSON.stringify([directory, name])));
      const followed = new Set<string>();
      const contents: string[] = [];
      let includes = 0;
      let isUnchecked = false;
      for (const { directory, name, depth } of pending) {
        await pause();
        const { place, entry, text } = await openSettings(directory, name);
        if (place.inside !== null && !entry) continue;
        const content = text?.hash ?? entry?.version ?? place.outside;
        if (depth === 0) contents.push(content);
        found.push({
          paths: [at(directory, name), ...place.inside === null ? [] : [place.inside]],
          same: text && !text.hasInclude && !text.hasWorktree ? `settings ${entry!.file} ${text.hash}` : null,
          settings: entry ?? undefined,
          effects: once(async () => {
            const settings = text && await reader.settings(entry!, text);
            if (!settings) return [`settings ${content}`];
            const effects = [...settings.effects];
            for (const folder of new Set([owner, directory])) {
              for (const worktree of settings.worktrees) {
                const { inside, outside } = await view.locate(folder, worktree);
                if (inside === null) effects.push(`setting core.worktree=${outside}`);
              }
            }
            return effects;
          }),
        });
        if (place.inside === null || entry?.kind !== "file" || depth >= MAX_INCLUDES || text && !text.hasInclude || followed.has(idOf(place.inside))) continue;
        followed.add(idOf(place.inside));
        const settings = text && await reader.settings(entry, text);
        if (!settings && entry.isLocal) isUnchecked = true;
        for (const include of settings?.includes ?? []) {
          const next = { directory: parentOf(place.inside), name: include, depth: depth + 1 };
          const id = JSON.stringify([next.directory, next.name]);
          if (seen.has(id)) continue;
          seen.add(id);
          if ((includes += 1) <= MAX_INCLUDE_ENTRIES) pending.push(next);
        }
      }
      if (includes > MAX_INCLUDE_ENTRIES) {
        isUnchecked = true;
        found.push({ paths: roots.map(({ directory, name }) => at(directory, name)), same: null, effects: async () => [`settings with many includes ${contents.join(" ")}`] });
      }
      if (isUnchecked && view instanceof BeforeView) for (const { directory } of roots) uncheckedFolders.add(directory);
    };

    const hookFolders = new Map<string, Promise<Input[]>>();
    const readHooks = async (hooks: string): Promise<Input[]> => {
      const folder = await view.locate(parentOf(hooks), baseName(hooks));
      if (folder.inside === null) return [{ paths: [hooks], same: null, effects: async () => [`hooks ${folder.outside}`] }];
      const inside = folder.inside;
      const found: Array<{ name: string; input: Input }> = [];
      const names = (await view.entry(inside))?.kind === "dir" ? await view.list(inside) : [];
      await inParallel(names, async (name) => {
        const hook = at(inside, name);
        if (name.toLowerCase().endsWith(".sample") || !await view.entry(hook)) return;
        const place = await view.locate(inside, name);
        const entry = place.inside === null ? null : await view.entry(place.inside);
        found.push({ name, input: {
          paths: [...inside === hooks ? [] : [hooks], hook, ...place.inside === null ? [] : [place.inside]],
          same: entry && `hook ${name} ${entry.file} ${entry.version}`,
          effects: once(async () => [`hook ${name} ${place.outside || (entry?.kind === "file" ? await contentHash(entry) : entry?.kind)}`]),
        } });
      });
      if (found.length <= MAX_HOOKS) return found.map((hook) => hook.input);
      const content = createHash("sha256");
      for (const { name, input: { same } } of found.sort((left, right) => left.name < right.name ? -1 : 1)) content.update(JSON.stringify([name, same]));
      const id = `hooks ${content.digest("hex")}`;
      return [{ paths: [hooks, inside], same: id, effects: async () => [id] }];
    };
    const addHooks = async (found: Input[], hooks: string) => {
      let result = hookFolders.get(hooks);
      if (!result) hookFolders.set(hooks, result = readHooks(hooks));
      found.push(...await result);
    };

    await inParallel(folders, async ([id, candidates]) => {
      const directories = new Set<string>();
      for (const candidate of candidates) if (await view.entry(candidate)) directories.add(parentOf(candidate));
      const [directory] = directories;
      if (directory === undefined) return;
      for (const pointer of await named(directory, ".git")) {
        const entry = await view.entry(pointer);
        if (!entry || entry.kind === "dir") continue;
        const content = await readPointer(entry, entry.kind === "file" ? "gitdir: " : "");
        if (content.isPointer) inputs.set(idOf(pointer), [...inputs.get(idOf(pointer)) ?? [], (await describePointer(pointer, directory, content)).input]);
      }
      let opens = false;
      for (const head of await named(directory, "HEAD")) opens ||= await isRepositoryHead((await view.entry(head))!);
      if (!opens) return;
      const found: Input[] = [];
      let common: string | null = directory;
      for (const pointer of await named(directory, "commondir")) {
        const file = await view.locate(parentOf(pointer), baseName(pointer));
        const entry = file.inside === null ? null : await view.entry(file.inside);
        const { place, input: described } = await describePointer(pointer, directory, entry?.kind === "file" ? await readPointer(entry) : { target: null, id: file.outside || (entry?.kind ?? "") });
        found.push(described);
        common = place?.inside ?? null;
      }
      if (common !== null && ((await named(common, "objects")).length === 0 || (await named(common, "refs")).length === 0)) return;
      const roots: Array<{ directory: string; name: string }> = [];
      for (const folder of new Set([directory, common ?? directory])) {
        for (const name of SETTINGS_FILES) for (const file of await named(folder, name)) roots.push({ directory: parentOf(file), name: baseName(file) });
        for (const hooks of await named(folder, "hooks")) await addHooks(found, hooks);
      }
      await addSettings(found, directory, roots);
      inputs.set(id, found);
    });
    return inputs;
  };

  const before = new BeforeView(root);
  const inputsBefore = await collectInputs(before);
  const findNewEffects = async (inputsAfter: Inputs): Promise<Set<Input>> => {
    const found = new Set<Input>();
    await inParallel(inputsAfter, async ([owner, inputs]) => {
      const earlier = inputsBefore.get(owner) ?? [];
      const unchanged = new Set(earlier.map(({ same }) => same).filter((same) => same !== null));
      let known: Set<string> | undefined;
      for (const candidate of inputs) {
        if (candidate.same !== null && unchanged.has(candidate.same) || found.has(candidate)) continue;
        await pause();
        const effects = await candidate.effects();
        if (effects.length === 0) continue;
        known ??= new Set((await Promise.all(earlier.map((item) => item.effects()))).flat());
        if (effects.some((effect) => !known!.has(effect))) found.add(candidate);
      }
    });
    return found;
  };
  const readAfter = () => collectInputs(new AfterView(root));

  for (const names of folders.values()) {
    for (const relative of names) {
      if (await arrives(relative) && (await isOutOfReach(relative) || (await readEntry(path.join(sourceDir, relative), false))?.kind === "other")) withhold(relative);
    }
  }
  let unchecked = false;
  if (uncheckedFolders.size > 0) {
    const changed = new Set<string>();
    const isInside = (relative: string) => [relative, ...ancestorsOf(relative)].find((folder) => uncheckedFolders.has(folder)) ?? (uncheckedFolders.has("") && repositoryNames.has(idOf(relative.split("/")[0]!)) ? relative.split("/")[0]! : null);
    for (const [relative] of source) {
      const folder = isInside(relative);
      if (folder !== null && !changed.has(folder) && await arrives(relative)) changed.add(folder);
    }
    for (const [relative] of input.local) {
      const folder = isInside(relative);
      if (folder !== null && !changed.has(folder) && isRemoved(relative) && (await arrivingObstacles(relative)).length === 0) changed.add(folder);
    }
    for (const folder of changed) withhold(folder);
    unchecked = changed.size > 0;
  }

  const inputsAfter = await readAfter();
  for (const { paths, settings } of await findNewEffects(inputsAfter)) {
    for (const relative of paths) {
      if (!await arrives(relative)) continue;
      withhold(relative);
      const text = settings && !await localEntry(relative) ? await reader.text(settings) : null;
      const ordinary = text && await readRepositorySettingsFile(settings!.file);
      if (ordinary) ordinarySettings.set(relative, formatRepositorySettings(ordinary.filter((setting) => setting.key !== "core.worktree" && isPlainRepositorySetting(setting))));
    }
  }
  for (const [owner, inputs] of inputsBefore) {
    if (!inputsAfter.has(owner)) continue;
    for (const relative of new Set(inputs.flatMap(({ paths }) => paths))) {
      const isSettingOrHook = SETTINGS_FILES.some((name) => isNamed(relative, name)) || isNamed(parentOf(relative), "hooks");
      if (isSettingOrHook && isRemoved(relative) && (await arrivingObstacles(relative)).length === 0) kept.add(relative);
    }
  }

  let allGitChanges = false;
  if ((await findNewEffects(await readAfter())).size > 0) {
    allGitChanges = true;
    ordinarySettings.clear();
    const protect = async (relative: string) => {
      for (const spelling of spellingsOf(relative)) if (await arrives(spelling)) withhold(spelling);
      if (!await localEntry(relative)) return;
      if (isRemoved(relative)) kept.add(relative);
      for (const obstacle of await arrivingObstacles(relative)) withhold(obstacle);
    };
    for (const relative of [...links, ...before.touched]) await protect(relative);
    for (const names of folders.values()) for (const relative of names) await protect(relative);
    for (const directory of before.listed) for (const name of new Set([...await childrenInSource(directory), ...await localChildren(directory)])) await protect(at(directory, name));
    if ((await findNewEffects(await readAfter())).size > 0) return null;
  }
  return {
    withheld, kept, ordinarySettings, overLimit: reader.overLimit, unchecked, allGitChanges,
    staysLocal: (relative) => kept.has(relative) || isWithheld(relative),
  };
}

export function opensRepository(relative: string, kind: string): boolean {
  return kind === "symlink" || kind !== "dir" && ["head", "commondir", ".git"].includes(baseName(relative).toLowerCase());
}

export async function writeOrdinarySettings(plan: RestoredRepositoryPlan, directory: string): Promise<void> {
  for (const [relative, text] of plan.ordinarySettings) {
    await fs.writeFile(path.join(directory, relative), text, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
}

function list(entries: ReadonlySet<string>, staysLocal: (relative: string) => boolean = () => false): string {
  return [...entries].filter((relative) => !parentOf(relative) || !staysLocal(parentOf(relative))).sort().map((relative) => JSON.stringify(relative)).join(", ");
}

export function describeRestoredRepositories(plan: RestoredRepositoryPlan): string | null {
  const sentences: string[] = [];
  const isLeftOut = (relative: string) => !plan.kept.has(relative) && plan.staysLocal(relative);
  if (plan.withheld.size > 0) {
    sentences.push(plan.allGitChanges
      ? `Paperclip could not check the Git changes of this run as a whole, so it left out all of them, and all changed links: ${list(plan.withheld, isLeftOut)}. It copied all other files.`
      : `Paperclip did not copy back some Git settings, hooks or links that it does not recognize: ${list(plan.withheld, isLeftOut)}. It kept the ordinary settings and copied all other files.`);
  }
  if (plan.kept.size > 0) sentences.push(`The run deleted some Git data, but the local files stay: ${list(plan.kept)}.`);
  if (plan.overLimit) sentences.push("There were too many Git settings files to check, so Paperclip left out the others.");
  if (plan.unchecked) sentences.push("A local Git settings file is too large to check, so Paperclip left out all changes in its Git folder.");
  return sentences.length > 0 ? `[paperclip] ${sentences.join(" ")}\n` : null;
}
