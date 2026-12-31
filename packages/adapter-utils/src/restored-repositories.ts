import { createHash, randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { pathSegments } from "./folder-files.js";
import { formatRepositorySettings, hasOnlyPlainSettings, isPlainRepositorySetting, mayBeSettingsFile, readRepositoryIncludes, readRepositorySettingsFile } from "./repository-settings.js";

type Entries = {
  has(relative: string): boolean;
  [Symbol.iterator](): Iterator<[string, { kind: string }]>;
};

export type RestoredRepositoryPlan = {
  withheld: ReadonlySet<string>;
  kept: ReadonlySet<string>;
  unreported: ReadonlySet<string>;
  ordinarySettings: ReadonlyMap<string, string>;
  rewritten: ReadonlyMap<string, string>;
  shortened: ReadonlySet<string>;
  overLimit: boolean;
  unchecked: boolean;
  hasUnknownIncludes: boolean;
  allGitChanges: boolean;
  links: ReadonlySet<string>;
  staysLocal: (relative: string) => boolean;
  decidesGit: (relative: string) => boolean;
  isInsideRepository: (relative: string) => boolean;
};

export type RestoredRepositoryChanges = { leftOut: string[]; stays: string[] };

export type RestoredSettingsLimits = {
  files: number; bytes: number; timeMs: number; includes: number; includeDepth: number;
  newFileBytes: number; localFileBytes: number; listedSettings: number; listedLength: number; otherFilesTimeMs: number;
};
export const RESTORED_SETTINGS_LIMITS: RestoredSettingsLimits = {
  files: 1_000, bytes: 64 * 1024 * 1024, timeMs: 30_000, includes: 10_000, includeDepth: 10,
  newFileBytes: 1024 * 1024, localFileBytes: 16 * 1024 * 1024, listedSettings: 200, listedLength: 64 * 1024, otherFilesTimeMs: 30_000,
};

const SETTINGS_FILES = ["config", "config.worktree"];
const REPOSITORY_NAMES = [".git", "HEAD", "objects", "refs", "commondir", "hooks", ...SETTINGS_FILES];
const HOOK_NAMES = new Set(["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-commit",
  "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update", "reference-transaction", "push-to-checkout",
  "pre-auto-gc", "post-rewrite", "sendemail-validate", "fsmonitor-watchman", "post-index-change", "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit"]);
const MAX_LINKS = 40;
const MAX_ATTEMPTS = 3;
const MAX_ROUNDS = 3;
const MAX_TARGET_LENGTH = 4096;
const MAX_TARGET_PARTS = 256;
const MAX_POINTER_BYTES = MAX_TARGET_LENGTH + 64;
const MAX_STORES = 32;
const MAX_STORE_LINES = 256;
const MAX_STORES_BYTES = 64 * 1024;
const PARALLEL = 8;
const MAX_NAMED = 100;
const MAX_NAMED_BYTES = 7_000;
const MAX_NAME_LENGTH = 400;

type Kind = "file" | "dir" | "symlink" | "other";
type Entry = { kind: Kind; file: string; isLocal: boolean; size: number; version: string };
type Place = { inside: string | null; outside: string; links: string[] };
type Input = { paths: string[]; links?: string[]; same: string | null; settings?: Entry; line?: { file: string; text: string }; effects: () => Promise<string[]> };
type Inputs = { byOwner: Map<string, Input[]>; repositories: Set<string>; gitFolders: Set<string>; gitPaths: Set<string>; hasUnknownIncludes: boolean };
type SettingsText = { hash: string; hasInclude: boolean; hasWorktree: boolean };
type Settings = { effects: string[]; worktrees: string[]; includes: string[]; ordinary: string | null };

const at = (directory: string, name: string) => directory ? `${directory}/${name}` : name;
const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
const baseName = (relative: string) => relative.slice(relative.lastIndexOf("/") + 1);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function once<T>(work: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => result ??= work();
}

const isSample = (name: string) => name.toLowerCase().endsWith(".sample");
const holds = (folder: string, relative: string) => folder === "" || relative.startsWith(`${folder}/`);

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

async function isRepositoryHead(entry: Entry): Promise<boolean> {
  if (entry.kind === "symlink") return (await fs.readlink(entry.file)).startsWith("refs/");
  if (entry.kind !== "file") return false;
  const handle = await fs.open(entry.file).catch(() => null);
  if (!handle) return true;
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
  const isWritten = await fs.writeFile(path.join(directory, probe), "", { flag: "wx" }).then(() => true, (error: NodeJS.ErrnoException) => {
    if (["EACCES", "EPERM", "EROFS"].includes(error.code ?? "")) return false;
    throw error;
  });
  if (!isWritten) return false;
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
  private ordinaryFiles = 0;
  private ordinaryBytes = 0;
  private readonly texts = new Map<string, Promise<SettingsText | null>>();
  private readonly parsed = new Map<string, Promise<Settings | null>>();
  private readonly included = new Map<string, Promise<string[] | null>>();
  constructor(private readonly limits: RestoredSettingsLimits) {}

  text(entry: Entry): Promise<SettingsText | null> {
    const id = JSON.stringify([entry.file, entry.version]);
    let result = this.texts.get(id);
    if (!result) this.texts.set(id, result = this.allows(entry) ? this.read(entry) : Promise.resolve(null));
    return result;
  }

  settings(entry: Entry, { hash }: SettingsText): Promise<Settings | null> {
    const id = `${entry.isLocal} ${hash}`;
    let result = this.parsed.get(id);
    if (!result) this.parsed.set(id, result = this.parse(entry));
    return result;
  }

  async ordinary(entry: Entry): Promise<string | null> {
    const text = await this.text(entry);
    const ordinary = text && (await this.settings(entry, text))?.ordinary;
    if (typeof ordinary !== "string") return null;
    if (this.ordinaryFiles >= this.limits.files || this.ordinaryBytes + ordinary.length > this.limits.bytes) {
      this.overLimit = true;
      return null;
    }
    this.ordinaryFiles += 1;
    this.ordinaryBytes += ordinary.length;
    return ordinary;
  }

  async includes(entry: Entry): Promise<string[] | null> {
    const id = JSON.stringify([entry.file, entry.version]);
    let result = this.included.get(id);
    if (!result) this.included.set(id, result = this.remaining() <= 0 ? Promise.resolve(null) : readRepositoryIncludes(entry.file, Math.min(10_000, this.remaining())));
    return (await result)?.filter((value) => !value.startsWith("~")) ?? null;
  }

  remaining() {
    return this.started + this.limits.timeMs - Date.now();
  }

  private allows(entry: Entry): boolean {
    if (entry.isLocal) return entry.size <= this.limits.localFileBytes;
    if (entry.size > this.limits.newFileBytes) return false;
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
    const settings = await readRepositorySettingsFile(entry.file, Math.min(10_000, this.remaining()), this.limits.localFileBytes);
    if (!settings || !await isUnchanged(entry)) return null;
    const worktrees = new Set<string>();
    const effects = new Set<string>();
    let length = 0;
    for (const setting of settings) {
      if (setting.key === "core.worktree") worktrees.add(setting.value);
      else if (!isPlainRepositorySetting(setting)) effects.add(`setting ${setting.key}=${setting.value}`);
    }
    for (const value of [...effects, ...worktrees]) length += value.length;
    const isLong = effects.size + worktrees.size > this.limits.listedSettings || length > this.limits.listedLength;
    const includes = new Set<string>();
    for (const { key, value } of settings) {
      if (/^include(if\..*)?\.path$/.test(key) && !value.startsWith("~") && includes.size <= this.limits.includes) includes.add(value);
    }
    const ordinary = entry.isLocal ? null : formatRepositorySettings(settings.filter((setting) => setting.key !== "core.worktree" && isPlainRepositorySetting(setting)));
    return { ordinary, effects: isLong ? [`settings ${(await this.text(entry))!.hash}`] : [...effects], worktrees: isLong ? [] : [...worktrees], includes: [...includes] };
  }
}

abstract class WorkspaceView {
  readonly touched = new Set<string>();
  readonly listed = new Set<string>();
  private readonly entries = new Map<string, Promise<Entry | null>>();
  private readonly followed = new Map<string, Place>();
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

  async locate(directory: string, target: string, chain: readonly string[] = []): Promise<Place> {
    const links: string[] = [];
    let position = directory ? directory.split("/") : [];
    let missing = false;
    let parts = 0;
    let pending: string[] = [];
    const tooLong = { inside: null, outside: `${directory} ${sha256(target)} is too long`, links };
    const add = (text: string): boolean => {
      if (text.length > MAX_TARGET_LENGTH) return false;
      const names = pathSegments(text.slice(path.isAbsolute(text) ? path.parse(text).root.length : 0));
      parts += names.length;
      pending.push(...names.reverse());
      return parts <= MAX_TARGET_PARTS;
    };
    const isAbove = (folder: string) => this.root === folder || this.root.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
    const returnFrom = (start: string): Place | null => {
      const outside = { inside: null, outside: `${path.resolve(start, ...[...pending].reverse())} ${missing}`, links };
      for (let current = start; current !== this.root;) {
        const name = pending.pop();
        if (name === undefined) return outside;
        current = path.join(current, name);
        if (!isAbove(current)) return outside;
      }
      position = [];
      return null;
    };
    const follow = (text: string): Place | null => {
      if (!add(text)) return tooLong;
      return path.isAbsolute(text) ? returnFrom(path.parse(text).root) : null;
    };
    let stop = follow(target);
    while (!stop && pending.length > 0) {
      const name = pending.pop()!;
      if (name === "..") {
        if (position.length > 0) position.pop();
        else stop = returnFrom(path.dirname(this.root));
        continue;
      }
      const found = await this.find([...position, name].join("/"));
      if (!found) return { inside: null, outside: `${[...position, name].join("/")} has two spellings`, links };
      if (found.entry?.kind !== "symlink") {
        position = found.relative.split("/");
        missing ||= !found.entry;
        continue;
      }
      const place = await this.follow(found.relative, found.entry, chain);
      links.push(...place.links);
      if (links.length > MAX_LINKS) return { inside: null, outside: "too many links", links: links.slice(0, MAX_LINKS) };
      if (place.inside === null) return { ...place, links };
      position = place.inside ? place.inside.split("/") : [];
    }
    return stop ?? { inside: position.join("/"), outside: "", links };
  }

  private async follow(relative: string, entry: Entry, chain: readonly string[]): Promise<Place> {
    if (chain.includes(relative) || chain.length >= MAX_LINKS) return { inside: null, outside: "too many links", links: [relative] };
    let place = this.followed.get(relative);
    if (!place) {
      await pause();
      place = await this.locate(parentOf(relative), await fs.readlink(entry.file), [...chain, relative]);
      place = { ...place, links: [relative, ...place.links] };
      this.followed.set(relative, place);
    }
    return place;
  }
}

type PlanInput = {
  sourceDir: string;
  targetDir: string;
  source: Entries;
  local: Entries;
  isChanged: (relative: string) => boolean | Promise<boolean>;
  isRemoved: (relative: string) => boolean;
  limits?: Partial<RestoredSettingsLimits>;
  runDir?: string;
  publishedDir?: string;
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
  const limits = { ...RESTORED_SETTINGS_LIMITS, ...input.limits };
  const reader = new SettingsReader(limits);
  const withheld = new Set<string>();
  const withheldIds = new Set<string>();
  const kept = new Set<string>();
  const unreported = new Set<string>();
  const ordinarySettings = new Map<string, string>();
  const rewritten = new Map<string, string>();
  const dropped = new Map<string, Set<string>>();
  const runDir = input.runDir && path.posix.isAbsolute(input.runDir) ? input.runDir.replace(/\/+$/, "") : null;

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
  const collectInputs = async (view: WorkspaceView, earlier: Iterable<string> = []): Promise<Inputs> => {
    const gitFolders = new Set<string>();
    const gitPaths = new Set<string>();
    let hasUnknownIncludes = false;
    const inputs = new Map<string, Input[]>();
    const repositories = new Set<string>();
    const named = async (directory: string, name: string): Promise<string[]> => {
      const found: string[] = [];
      for (const candidate of folders.get(idOf(directory)) ?? []) if (isNamed(candidate, name) && await view.entry(candidate)) found.push(candidate);
      return found;
    };
    const readPointer = async (entry: Entry | null, prefix = ""): Promise<{ target: string | null; isPointer: boolean; id: string }> => {
      if (entry?.kind === "symlink") return { target: await fs.readlink(entry.file), isPointer: true, id: "" };
      if (entry?.kind !== "file") return { target: null, isPointer: true, id: entry?.kind ?? "" };
      if (entry.size > MAX_POINTER_BYTES) return { target: null, isPointer: true, id: entry.version };
      const text = await fs.readFile(entry.file, "utf8");
      return { target: text.slice(prefix.length).replace(/[\r\n]+$/, ""), isPointer: text.startsWith(prefix), id: "" };
    };
    const inWorkspace = (target: string, entry: Entry | null) => runDir && entry?.kind === "file" && !entry.isLocal && (target === runDir || target.startsWith(`${runDir}/`)) ? `${root}${target.slice(runDir.length)}` : null;
    const pathFrom = (directory: string, inside: string) => path.posix.relative(`/${directory}`, `/${inside}`) || ".";
    const describePointer = async (relative: string, directory: string, { target, id }: { target: string | null; id: string }, entry: Entry | null, prefix = ""): Promise<{ place: Place | null; input: Input }> => {
      const translated = target === null ? null : inWorkspace(target, entry);
      const place = target === null ? null : await view.locate(directory, translated ?? target);
      if (translated !== null && place?.inside != null) rewritten.set(relative, `${prefix}${pathFrom(directory, place.inside)}\n`);
      return { place, input: { paths: [relative], links: place?.links, same: null, effects: async () => place?.inside != null ? [] : [`pointer ${place?.outside ?? `unreadable ${id}`}`] } };
    };

    const addObjectStores = async (found: Input[], directory: string) => {
      const first = await view.locate(directory, "objects");
      const stores = new Set(first.inside === null ? [] : [first.inside]);
      for (const store of stores) {
        gitFolders.add(store);
        const file = await view.locate(store, "info/alternates");
        const entry = file.inside === null ? null : await view.entry(file.inside);
        if (file.inside !== null && (!entry || entry.kind === "dir")) continue;
        const paths = [at(store, "info/alternates"), file.inside ?? at(store, "info")];
        const text = entry?.kind === "file" && entry.size <= MAX_STORES_BYTES ? await fs.readFile(entry.file, "utf8").catch(() => null) : null;
        const lines = text?.split("\n") ?? [];
        if (!file.inside || !entry || text === null || lines.length > MAX_STORE_LINES) {
          found.push({ paths, links: file.links, same: null, effects: async () => [`objects ${file.outside || entry?.version}`] });
          continue;
        }
        const name = file.inside;
        const result: string[] = [];
        for (const line of lines) {
          if (!line || line.startsWith("#")) {
            result.push(line);
            continue;
          }
          if (!entry.isLocal && dropped.get(name)?.has(line)) continue;
          const translated = file.links.length === 0 ? inWorkspace(line, entry) : null;
          const place = line.startsWith('"') ? { inside: null, outside: line, links: [] } : await view.locate(store, translated ?? line);
          if (place.inside !== null && (stores.has(place.inside) || stores.size < MAX_STORES)) {
            stores.add(place.inside);
            result.push(translated === null ? line : pathFrom(store, place.inside));
            continue;
          }
          result.push(line);
          found.push({ paths, links: [...file.links, ...place.links], same: null, line: entry.isLocal ? undefined : { file: name, text: line }, effects: async () => [`objects ${place.outside || place.inside}`] });
        }
        if (!entry.isLocal && result.join("\n") !== text) rewritten.set(name, result.join("\n"));
      }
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
      const pending = roots.map((file) => ({ ...file, depth: 0, passed: [] as string[] }));
      const seen = new Set(roots.map(({ directory, name }) => JSON.stringify([directory, name])));
      const followed = new Set<string>();
      const contents: string[] = [];
      let includes = 0;
      let isUnchecked = false;
      for (const { directory, name, depth, passed: earlier } of pending) {
        await pause();
        const { place, entry, text } = await openSettings(directory, name);
        if (place.inside !== null && !entry) continue;
        const content = text?.hash ?? entry?.version ?? place.outside;
        if (depth === 0) contents.push(content);
        const links = [...earlier, ...place.links];
        found.push({
          paths: [at(directory, name), ...place.inside === null ? [] : [place.inside]],
          links,
          same: text && !text.hasInclude && !text.hasWorktree ? `settings ${entry!.file} ${text.hash}` : null,
          settings: entry ?? undefined,
          effects: once(async () => {
            const settings = text && await reader.settings(entry!, text);
            if (!settings) return [`settings ${content}`];
            const effects = [...settings.effects];
            for (const folder of new Set([owner, directory])) {
              for (const worktree of settings.worktrees) {
                const { inside, outside, links: passed } = await view.locate(folder, worktree);
                if (inside !== null) continue;
                effects.push(`setting core.worktree=${outside}`);
                links.push(...passed);
              }
            }
            return effects;
          }),
        });
        if (place.inside === null || entry?.kind !== "file" || text && !text.hasInclude) continue;
        const folder = await view.locate(directory, path.posix.dirname(name));
        const step = JSON.stringify([folder.inside ?? [directory, path.posix.dirname(name)], idOf(place.inside)]);
        if (followed.has(step)) continue;
        if (depth >= limits.includeDepth) {
          hasUnknownIncludes = true;
          continue;
        }
        followed.add(step);
        const settings = text && await reader.settings(entry, text);
        if (!settings && entry.isLocal) isUnchecked = true;
        const following = settings?.includes ?? (entry.isLocal ? await reader.includes(entry) : []);
        if (!following || reader.remaining() <= 0) hasUnknownIncludes = true;
        for (const include of following ?? []) {
          if (includes > limits.includes) break;
          const next = { depth: depth + 1, passed: [...new Set([...earlier, ...folder.links])],
            ...folder.inside !== null || path.isAbsolute(include) ? { directory: folder.inside ?? directory, name: include }
              : { directory, name: `${path.posix.dirname(name)}/${include}` } };
          const id = JSON.stringify([next.directory, next.name]);
          if (seen.has(id)) continue;
          seen.add(id);
          if ((includes += 1) <= limits.includes) pending.push(next);
        }
      }
      if (includes > limits.includes) {
        isUnchecked = true;
        hasUnknownIncludes = true;
        found.push({ paths: roots.map(({ directory, name }) => at(directory, name)), same: null, effects: async () => [`settings with many includes ${contents.join(" ")}`] });
      }
      if (isUnchecked && view instanceof BeforeView) for (const { directory } of roots) uncheckedFolders.add(directory);
    };

    const hookFolders = new Map<string, Promise<Input[]>>();
    const readHooks = async (hooks: string): Promise<Input[]> => {
      const place = await view.locate(parentOf(hooks), baseName(hooks));
      if (place.inside === null) return [{ paths: [hooks], links: place.links, same: null, effects: async () => [`hooks ${place.outside}`] }];
      const { inside } = place;
      if ((await view.entry(inside))?.kind !== "dir") return [];
      const found: Input[] = [];
      let isUsed = false;
      let isLocal = true;
      await inParallel(await view.list(inside), async (name) => {
        const hook = at(inside, name);
        if (isSample(name) || holds(inside, hooks) && !HOOK_NAMES.has(name.toLowerCase())) return;
        const entry = await view.entry(hook);
        if (!entry || entry.kind === "dir") return;
        isUsed = true;
        isLocal &&= entry.isLocal;
        if (entry.kind !== "symlink") return;
        const target = await view.locate(inside, name);
        const program = target.inside === null ? null : await view.entry(target.inside);
        if (program?.kind === "dir") return;
        found.push({ paths: [hook, ...target.inside === null ? [] : [target.inside]], links: target.links, same: null, effects: async () => [`hook ${name} ${target.outside || `${target.inside} ${program?.version}`}`] });
      });
      if (isUsed) found.push({ paths: [hooks], links: place.links, same: null, effects: async () => [`hooks ${inside} ${isLocal}`] });
      return found;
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
        if (content.isPointer) inputs.set(idOf(pointer), [...inputs.get(idOf(pointer)) ?? [], (await describePointer(pointer, directory, content, entry, "gitdir: ")).input]);
      }
      let opens = false;
      for (const head of await named(directory, "HEAD")) opens ||= await isRepositoryHead((await view.entry(head))!);
      if (!opens) return;
      const found: Input[] = [];
      let common: string | null = directory;
      for (const pointer of await named(directory, "commondir")) {
        const file = await view.locate(parentOf(pointer), baseName(pointer));
        const entry = file.inside === null ? null : await view.entry(file.inside);
        const { place, input: described } = await describePointer(pointer, directory, entry?.kind === "file" ? await readPointer(entry) : { target: null, id: file.outside || (entry?.kind ?? "") }, file.links.length === 0 ? entry : null);
        found.push(described);
        common = place?.inside ?? null;
      }
      const back = common === directory ? null : await view.find(at(directory, "gitdir"));
      if (back?.entry) {
        const { relative, entry } = back;
        const target = entry.kind === "file" ? inWorkspace((await readPointer(entry)).target ?? "", entry) : null;
        const place = target === null ? null : await view.locate(directory, target);
        if (place?.inside) rewritten.set(relative, `${path.join(input.publishedDir ?? root, place.inside)}\n`);
      }
      for (const folder of [directory, common]) if (folder !== null) gitFolders.add(folder);
      for (const { paths, links: passed = [] } of found) for (const relative of [...paths, ...passed]) gitPaths.add(relative);
      if (common !== null && ((await named(common, "objects")).length === 0 || (await named(common, "refs")).length === 0)) return;
      const roots: Array<{ directory: string; name: string }> = [];
      for (const folder of new Set([directory, common ?? directory])) {
        repositories.add(folder);
        for (const name of SETTINGS_FILES) for (const file of await named(folder, name)) roots.push({ directory: parentOf(file), name: baseName(file) });
        for (const hooks of await named(folder, "hooks")) await addHooks(found, hooks);
      }
      await addObjectStores(found, common ?? directory);
      await addSettings(found, directory, roots);
      inputs.set(id, found);
    });

    const repositoryIds = new Set([...repositories, ...earlier].map(idOf));
    await inParallel(links, async (relative) => {
      if (![...ancestorsOf(relative), ""].some((folder) => repositoryIds.has(idOf(folder))) || (await view.entry(relative))?.kind !== "symlink") return;
      const place = await view.locate(parentOf(relative), baseName(relative));
      if (place.inside === null) inputs.set(`link ${idOf(relative)}`, [{ paths: [relative], links: place.links, same: null, effects: async () => [`link ${place.outside}`] }]);
    });
    return { byOwner: inputs, repositories, gitFolders, gitPaths, hasUnknownIncludes };
  };

  const before = new BeforeView(root);
  const inputsBefore = await collectInputs(before);
  const findNewEffects = async (inputsAfter: Inputs): Promise<Set<Input>> => {
    const found = new Set<Input>();
    await inParallel(inputsAfter.byOwner, async ([owner, inputs]) => {
      const earlier = inputsBefore.byOwner.get(owner) ?? [];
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
  let inputsLatest = inputsBefore;
  const readAfter = async () => {
    rewritten.clear();
    return inputsLatest = await collectInputs(new AfterView(root), inputsBefore.repositories);
  };

  const isPlainSample = async (folder: string, name: string) => isSample(name) && (await readEntry(path.join(sourceDir, folder, name), false))?.kind === "file";
  const findDifference = async (folder: string, isTop = true): Promise<"arrives" | "removed" | null> => {
    if (!sourceFolders.has(folder) && await arrives(folder)) return "arrives";
    const isFolder = (await localEntry(folder))?.kind === "dir";
    if (!isFolder && isRemoved(folder)) return "removed";
    let difference: "removed" | null = null;
    for (const name of new Set([...await childrenInSource(folder), ...isFolder ? await localChildren(folder) : []])) {
      if (isTop && isSample(name)) continue;
      await pause();
      const below = await findDifference(at(folder, name), false);
      if (below === "arrives") return below;
      difference ??= below;
    }
    return difference;
  };
  const holdLocally = async (relative: string) => {
    if (isWithheld(relative)) return;
    const obstacles = await arrivingObstacles(relative);
    const difference = await findDifference(relative);
    for (const obstacle of obstacles) withhold(obstacle);
    if (isWithheld(relative)) return;
    withhold(relative);
    if (difference === "removed") kept.add(relative);
    else if (!difference) unreported.add(relative);
  };
  const keepHooksAsTheyAre = async (repositories: Iterable<string>): Promise<void> => {
    for (const repository of repositories) {
      for (const hooks of [...folders.get(idOf(repository)) ?? []].filter((candidate) => isNamed(candidate, "hooks"))) {
        const local = await localEntry(hooks);
        if (!local) {
          if (isWithheld(hooks)) continue;
          const names = await childrenInSource(hooks);
          let hasOnlySamples = sourceFolders.has(hooks);
          for (const name of names) hasOnlySamples &&= await isPlainSample(hooks, name);
          if (!hasOnlySamples && (await arrives(hooks) || names.length > 0)) withhold(hooks);
          continue;
        }
        const place = local.kind === "symlink" ? await before.locate(repository, baseName(hooks)) : null;
        await holdLocally(hooks);
        if (!place || place.inside === null) continue;
        if (!holds(place.inside, hooks)) await holdLocally(place.inside);
        else for (const name of HOOK_NAMES) if (await localEntry(at(place.inside, name)) || source.has(at(place.inside, name))) await holdLocally(at(place.inside, name));
      }
    }
  };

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

  let inputsAfter = await readAfter();
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const count = withheld.size;
    let isShortened = false;
    const latest = new Set<string>();
    await keepHooksAsTheyAre(inputsAfter.repositories);
    for (const { paths, links: passed = [], settings, line } of await findNewEffects(inputsAfter)) {
      if (line && await arrives(line.file)) {
        dropped.set(line.file, (dropped.get(line.file) ?? new Set()).add(line.text));
        isShortened = true;
        continue;
      }
      const arriving: string[] = [];
      for (const relative of paths) if (await arrives(relative)) arriving.push(relative);
      if (arriving.length === 0 && !paths.some((relative) => [relative, ...ancestorsOf(relative)].some((name) => latest.has(name)))) for (const relative of passed) if (await arrives(relative)) arriving.push(relative);
      for (const relative of arriving) {
        withhold(relative);
        latest.add(relative);
        const ordinary = settings && !await localEntry(relative) ? await reader.ordinary(settings) : null;
        if (ordinary !== null) ordinarySettings.set(relative, ordinary);
      }
    }
    if (withheld.size === count && !isShortened) break;
    inputsAfter = await readAfter();
  }
  const hasUnknownIncludes = inputsBefore.hasUnknownIncludes || inputsAfter.hasUnknownIncludes;
  if (hasUnknownIncludes) {
    const deadline = Date.now() + limits.otherFilesTimeMs;
    const checked = new Map<string, Promise<boolean>>();
    const isPlainFile = (file: string) => {
      let result = checked.get(file);
      if (!result) checked.set(file, result = (async () => !await mayBeSettingsFile(file, limits.localFileBytes) || await hasOnlyPlainSettings(file, Math.min(10_000, deadline - Date.now()), limits.newFileBytes))());
      return result;
    };
    const after = new AfterView(root);
    const alreadyChecked = new Set([...inputsAfter.byOwner.values()].flat().flatMap(({ paths, settings }) => settings ? paths : []));
    const unknown: string[] = [];
    await inParallel(source, async ([relative, { kind }]) => {
      if (kind !== "file" && kind !== "symlink" || alreadyChecked.has(relative) || !await arrives(relative)) return;
      let file: string | null = path.join(sourceDir, relative);
      if (kind === "symlink") {
        const { inside } = await after.locate(parentOf(relative), baseName(relative));
        const target = inside === null ? null : await after.entry(inside);
        if (inside !== null && !target) return;
        file = target?.kind === "file" ? target.file : null;
      }
      if (file === null || !await isPlainFile(file)) unknown.push(relative);
    });
    for (const relative of unknown) withhold(relative);
  }
  for (const [owner, inputs] of inputsBefore.byOwner) {
    if (!inputsAfter.byOwner.has(owner)) continue;
    for (const relative of new Set(inputs.flatMap(({ paths }) => paths))) {
      if (SETTINGS_FILES.some((name) => isNamed(relative, name)) && isRemoved(relative) && (await arrivingObstacles(relative)).length === 0) kept.add(relative);
    }
  }

  let allGitChanges = false;
  if ((await findNewEffects(await readAfter())).size > 0) {
    allGitChanges = true;
    ordinarySettings.clear();
    const repositoryIds = new Set([...inputsBefore.repositories].map(idOf));
    const protect = async (relative: string) => {
      for (const spelling of spellingsOf(relative)) if (await arrives(spelling)) withhold(spelling);
      const local = await localEntry(relative);
      if (!local) return;
      if (isRemoved(relative)) {
        kept.add(relative);
        if (local.kind === "dir" && (repositoryIds.has(idOf(relative)) || repositoryIds.has(idOf(parentOf(relative))) && repositoryNames.has(idOf(baseName(relative))))) withhold(relative);
      }
      for (const obstacle of await arrivingObstacles(relative)) withhold(obstacle);
    };
    for (const relative of [...links, ...before.touched]) await protect(relative);
    for (const names of folders.values()) for (const relative of names) await protect(relative);
    for (const directory of before.listed) {
      const hasRepository = [...repositoryIds].some((repository) => repository === idOf(directory) || holds(idOf(directory), repository));
      for (const name of new Set([...await childrenInSource(directory), ...await localChildren(directory)])) if (!hasRepository || HOOK_NAMES.has(name.toLowerCase())) await protect(at(directory, name));
    }
    if ((await findNewEffects(await readAfter())).size > 0) return null;
  }
  return {
    withheld, kept, unreported, ordinarySettings, rewritten, shortened: new Set(dropped.keys()), overLimit: reader.overLimit, unchecked, hasUnknownIncludes, allGitChanges, links,
    staysLocal: (relative) => kept.has(relative) || isWithheld(relative),
    isInsideRepository: (relative) => {
      const id = idOf(relative);
      return id.split("/").slice(0, -1).includes(".git")
        || [inputsBefore, inputsLatest].some(({ gitFolders }) => [...gitFolders].some((folder) => folder ? holds(idOf(folder), id) : repositoryNames.has(id.split("/")[0]!)));
    },
    decidesGit: (relative) => {
      const id = idOf(relative);
      const names = id.split("/");
      const isOrHolds = (name: string) => idOf(name) === id || holds(id, idOf(name));
      return hasUnknownIncludes || names.includes(".git")
        || [inputsBefore, inputsLatest].some(({ byOwner, gitFolders, gitPaths }) => [...gitPaths].some(isOrHolds)
          || [...gitFolders].some((folder) => folder ? isOrHolds(folder) || holds(idOf(folder), id) : repositoryNames.has(names[0]!))
          || [...byOwner.values()].flat().some(({ paths, links: passed = [] }) => paths.some(isOrHolds) || passed.some(isOrHolds)));
    },
  };
}

export function opensRepository(relative: string, kind: string): boolean {
  return kind !== "dir" && ["head", "commondir", ".git"].includes(baseName(relative).toLowerCase());
}

export function completesRepository(relative: string, localKind: string | undefined): boolean {
  const name = baseName(relative).toLowerCase();
  return name === ".git" || name === "commondir" || name === "head" && localKind !== "file";
}

export async function writeOrdinarySettings(plan: RestoredRepositoryPlan, directory: string, write: (relative: string, work: () => Promise<void>) => Promise<void>): Promise<void> {
  for (const [relative, text] of plan.ordinarySettings) {
    await write(relative, () => fs.writeFile(path.join(directory, relative), text, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    }));
  }
}

function isPlainLink(plan: RestoredRepositoryPlan, relative: string): boolean {
  return plan.links.has(relative) && baseName(parentOf(relative)).toLowerCase() !== "hooks"
    && !REPOSITORY_NAMES.some((name) => name.toLowerCase() === baseName(relative).toLowerCase());
}

export function listRestoredRepositoryChanges(plan: RestoredRepositoryPlan): RestoredRepositoryChanges {
  const isLeftOut = (relative: string) => !plan.kept.has(relative) && plan.staysLocal(relative);
  const inOrder = (entries: string[]) => {
    const plainLinks = new Set(entries.filter((relative) => isPlainLink(plan, relative)));
    return [...entries.filter((relative) => !plainLinks.has(relative)).sort(), ...[...plainLinks].sort()];
  };
  return {
    leftOut: inOrder([...new Set([...plan.withheld, ...plan.shortened])].filter((relative) => !plan.kept.has(relative) && !plan.unreported.has(relative) && (!parentOf(relative) || !isLeftOut(parentOf(relative))))),
    stays: inOrder([...plan.kept].filter((relative) => ![...ancestorsOf(relative)].some((folder) => plan.withheld.has(folder)))),
  };
}

function shorten(relative: string): string {
  if (relative.length <= MAX_NAME_LENGTH) return relative;
  return `${relative.slice(0, MAX_NAME_LENGTH / 2)}...${relative.slice(-MAX_NAME_LENGTH / 2)}`;
}

export function nameSome(entries: readonly string[]): string {
  const named: string[] = [];
  let bytes = 0;
  for (const relative of entries.slice(0, MAX_NAMED)) {
    const text = JSON.stringify(shorten(relative));
    bytes += Buffer.byteLength(text) + 2;
    if (bytes > MAX_NAMED_BYTES) break;
    named.push(text);
  }
  const more = entries.length - named.length;
  return `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export function describeRestoredRepositories(plan: RestoredRepositoryPlan, changes: RestoredRepositoryChanges): string | null {
  const sentences: string[] = [];
  if (changes.leftOut.length > 0) {
    sentences.push(plan.allGitChanges
      ? `Paperclip could not check the Git changes of this run as a whole, so it left out all of them, and all changed links: ${nameSome(changes.leftOut)}. It copied all other files.`
      : `Paperclip did not copy back some Git settings, hooks or links that it does not recognize: ${nameSome(changes.leftOut)}. It kept the ordinary settings and copied all other files.`);
  }
  if (changes.stays.length > 0) sentences.push(`The run deleted some Git data, but the local files stay: ${nameSome(changes.stays)}.`);
  if (plan.overLimit) sentences.push("There were too many Git settings files to check, so Paperclip left out the others.");
  if (plan.unchecked) sentences.push("A local Git settings file is too large to check, so Paperclip left out all changes in its Git folder.");
  if (plan.hasUnknownIncludes) sentences.push("Paperclip could not follow all include entries of the Git settings in the workspace, so it also left out changed files that Git can read as settings, if it does not recognize a setting in them.");
  return sentences.length > 0 ? `[paperclip] ${sentences.join(" ")}\n` : null;
}
