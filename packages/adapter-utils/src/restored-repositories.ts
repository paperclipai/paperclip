import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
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
  allGitChanges: boolean;
};

export const RESTORED_SETTINGS_LIMITS = { files: 1_000, timeMs: 30_000 };

const SETTINGS_FILES = new Set(["config", "config.worktree"]);
const REPOSITORY_NAMES = new Set([".git", "head", "objects", "refs", "commondir", "hooks", ...SETTINGS_FILES]);
const MAX_LINKS = 40;
const MAX_INCLUDES = 10;
const MAX_ATTEMPTS = 3;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_TARGET_LENGTH = 4096;
const MAX_TARGET_PARTS = 256;
const PARALLEL = 8;

type Kind = "file" | "dir" | "symlink" | "other";
type Entry = { kind: Kind; file: string };
type Place = { inside: string | null; outside: string };
type Input = { paths: string[]; same: string | null; settings?: Entry; effects: () => Promise<string[]> };
type Inputs = Map<string, Input[]>;

const at = (directory: string, name: string) => directory ? `${directory}/${name}` : name;
const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
const baseName = (relative: string) => relative.slice(relative.lastIndexOf("/") + 1);
const isNamed = (relative: string, name: string) => baseName(relative).toLowerCase() === name;
const ancestorsOf = (relative: string) => relative.split("/").slice(0, -1).map((_name, index, names) => names.slice(0, index + 1).join("/"));

async function readEntry(file: string): Promise<Entry | null> {
  const stats = await fs.lstat(file).catch(() => null);
  return stats && { file, kind: stats.isFile() ? "file" : stats.isDirectory() ? "dir" : stats.isSymbolicLink() ? "symlink" : "other" };
}

async function contentHash(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return `${((await fs.stat(file)).mode & 0o111) !== 0}:${hash.digest("hex")}`;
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

async function readText(entry: Entry | null): Promise<string | null> {
  if (entry?.kind !== "file" || (await fs.stat(entry.file)).size > MAX_TEXT_BYTES) return null;
  return await fs.readFile(entry.file, "utf8");
}

async function inParallel<T>(values: Iterable<T>, work: (value: T) => Promise<void>): Promise<void> {
  const waiting = [...values];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let value = waiting.pop(); value !== undefined; value = waiting.pop()) await work(value);
  }));
}

abstract class WorkspaceView {
  readonly touched = new Set<string>();
  readonly listed = new Set<string>();
  constructor(private readonly root: string, private readonly folders: ReadonlyMap<string, ReadonlySet<string>>, private readonly spelling: ReadonlyMap<string, string>) {}

  protected abstract read(relative: string): Promise<Entry | null>;
  protected abstract children(directory: string): Promise<Iterable<string>>;

  async entry(relative: string): Promise<Entry | null> {
    this.touched.add(relative);
    return await this.read(relative);
  }

  async list(directory: string): Promise<Iterable<string>> {
    this.listed.add(directory);
    return await this.children(directory);
  }

  async named(directory: string, name: string): Promise<string[]> {
    const found: string[] = [];
    for (const candidate of this.folders.get(directory) ?? []) {
      if (isNamed(candidate, name) && await this.entry(at(directory, candidate))) found.push(at(directory, candidate));
    }
    return found;
  }

  async locate(directory: string, target: string): Promise<Place> {
    if (target.length > MAX_TARGET_LENGTH || target.split(/[\\/]+/).length > MAX_TARGET_PARTS) return { inside: null, outside: `${directory} ${target} is too long` };
    let position = directory ? directory.split("/") : [];
    let missing = false;
    const pending = [target];
    const leave = (next: string): string | null => {
      const absolute = path.resolve(this.root, ...position, next, ...[...pending].reverse());
      const relative = path.relative(this.root, absolute);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return absolute;
      position = [];
      pending.length = 0;
      pending.push(relative);
      return null;
    };
    for (let links = 0; pending.length > 0;) {
      const next = pending.pop()!;
      if (path.isAbsolute(next)) {
        const outside = leave(next);
        if (outside !== null) return { inside: null, outside: `${outside} ${missing}` };
        continue;
      }
      const [name, ...rest] = next.split(/[\\/]+/);
      if (rest.length > 0) pending.push(rest.join("/"));
      if (!name || name === ".") continue;
      if (name === "..") {
        if (position.length > 0) position.pop();
        else {
          const outside = leave("..");
          if (outside !== null) return { inside: null, outside: `${outside} ${missing}` };
        }
        continue;
      }
      const relative = [...position, name].join("/");
      const entry = await this.entry(this.spelling.get(relative.toLowerCase()) ?? relative);
      if (entry?.kind !== "symlink") {
        position.push(name);
        missing ||= !entry;
      } else if ((links += 1) > MAX_LINKS) return { inside: null, outside: `${relative} loops` };
      else pending.push(await fs.readlink(entry.file));
    }
    const inside = position.join("/");
    return { inside: this.spelling.get(inside.toLowerCase()) ?? inside, outside: "" };
  }
}

type PlanInput = {
  sourceDir: string;
  targetDir: string;
  source: Entries;
  local: Entries;
  isChanged: (relative: string) => boolean | Promise<boolean>;
  isRemoved: (relative: string) => boolean;
  limits?: { files: number; timeMs: number };
};

export async function planRestoredRepositories(input: PlanInput): Promise<RestoredRepositoryPlan> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const plan = await planOnce(input);
    if (plan) return plan;
  }
  throw Object.assign(new Error("Paperclip could not restore the workspace, because it could not confirm that the Git data stays as it was."), { code: "WORKSPACE_RESTORE_INVALID_GIT_METADATA" });
}

async function planOnce(input: PlanInput): Promise<RestoredRepositoryPlan | null> {
  const { sourceDir, targetDir, source } = input;
  const limits = input.limits ?? RESTORED_SETTINGS_LIMITS;
  const withheld = new Set<string>();
  const kept = new Set<string>();
  const ordinarySettings = new Map<string, string>();

  const folders = new Map<string, Set<string>>();
  const spelling = new Map<string, string>();
  const links = new Set<string>();
  const sourceFolders = new Set<string>();
  const note = (relative: string, kind: string) => {
    if (kind === "symlink") links.add(relative);
    const named = REPOSITORY_NAMES.has(baseName(relative).toLowerCase());
    if (kind !== "file" || named) spelling.set(relative.toLowerCase(), spelling.get(relative.toLowerCase()) ?? relative);
    if (!named) return;
    const directory = parentOf(relative);
    if (directory) spelling.set(directory.toLowerCase(), spelling.get(directory.toLowerCase()) ?? directory);
    folders.set(directory, (folders.get(directory) ?? new Set()).add(baseName(relative)));
  };
  for (const [relative, { kind }] of source) {
    note(relative, kind);
    if (kind === "dir") sourceFolders.add(relative);
  }
  for (const [relative, { kind }] of input.local) note(relative, kind);
  const noteLocal = async (directory: string) => {
    for (const entry of await fs.readdir(path.join(targetDir, directory), { withFileTypes: true }).catch(() => [])) {
      if (REPOSITORY_NAMES.has(entry.name.toLowerCase())) note(at(directory, entry.name), entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "dir");
    }
  };
  await noteLocal("");
  await noteLocal(".git");
  for (const name of await fs.readdir(path.join(targetDir, ".git/worktrees")).catch(() => [])) await noteLocal(`.git/worktrees/${name}`);

  const changes = new Map<string, Promise<boolean>>();
  const arrives = async (relative: string): Promise<boolean> => {
    if (isWithheldEntry(relative, withheld)) return false;
    let changed = changes.get(relative);
    if (!changed) changes.set(relative, changed = Promise.resolve(source.has(relative) && input.isChanged(relative)));
    return await changed;
  };
  const isReplaced = async (relative: string) => {
    for (const ancestor of ancestorsOf(relative)) if (!sourceFolders.has(ancestor) && await arrives(ancestor)) return true;
    return false;
  };
  const blockedFolders = new Map<string, Promise<boolean>>();
  const isBlocked = (relative: string): Promise<boolean> => {
    const directory = parentOf(relative);
    if (!directory) return Promise.resolve(false);
    let result = blockedFolders.get(directory);
    if (!result) blockedFolders.set(directory, result = (async () => await isBlocked(directory) || (await readEntry(path.join(targetDir, directory)) ?? { kind: "dir" }).kind !== "dir")());
    return result;
  };
  const isOutOfReach = async (relative: string) => {
    for (const ancestor of ancestorsOf(relative)) if (await arrives(ancestor)) return false;
    return await isBlocked(relative);
  };
  const localEntry = async (relative: string) => await isBlocked(relative) ? null : await readEntry(path.join(targetDir, relative));
  const removals = new Map<string, boolean>();
  const isRemoved = (relative: string): boolean => {
    let removed = removals.get(relative);
    if (removed === undefined) removals.set(relative, removed = input.isRemoved(relative));
    return removed;
  };
  const stays = async (relative: string): Promise<boolean> => {
    if (!isRemoved(relative) || kept.has(relative)) return true;
    if ((await localEntry(relative))?.kind !== "dir") return false;
    for (const name of await fs.readdir(path.join(targetDir, relative))) if (await stays(at(relative, name))) return true;
    return false;
  };
  let sourceChildren: Map<string, string[]> | undefined;
  const childrenInSource = (directory: string) => {
    if (!sourceChildren) {
      sourceChildren = new Map();
      for (const [relative] of source) {
        const siblings = sourceChildren.get(parentOf(relative));
        if (siblings) siblings.push(baseName(relative));
        else sourceChildren.set(parentOf(relative), [baseName(relative)]);
      }
    }
    return sourceChildren.get(directory) ?? [];
  };
  const receives = async (directory: string): Promise<boolean> => {
    for (const name of childrenInSource(directory)) {
      const child = at(directory, name);
      if (await arrives(child) || sourceFolders.has(child) && await receives(child)) return true;
    }
    return false;
  };
  const localChildren = async (directory: string) => await isBlocked(at(directory, "x")) ? [] : await fs.readdir(path.join(targetDir, directory)).catch(() => []);

  const root = await fs.realpath(targetDir).catch(() => path.resolve(targetDir));
  class BeforeView extends WorkspaceView {
    protected read(relative: string) { return localEntry(relative); }
    protected children(directory: string) { return localChildren(directory); }
  }
  class AfterView extends WorkspaceView {
    protected async read(relative: string): Promise<Entry | null> {
      if (await arrives(relative)) return await readEntry(path.join(sourceDir, relative));
      const local = await localEntry(relative);
      if (local && await stays(relative) && !await isReplaced(relative)) return local;
      return sourceFolders.has(relative) && await receives(relative) ? { kind: "dir", file: path.join(targetDir, relative) } : null;
    }
    protected async children(directory: string) { return new Set([...childrenInSource(directory), ...await localChildren(directory)]); }
  }

  const started = Date.now();
  let overLimit = false;
  const settingsFiles = new Map<string, Promise<RepositorySetting[] | null>>();
  const settingsTexts = new Map<string, Promise<RepositorySetting[] | null>>();
  const readSettings = (entry: Entry | null, text: string | null): Promise<RepositorySetting[] | null> => {
    if (entry?.kind !== "file" || text === null) return Promise.resolve(null);
    let result = settingsFiles.get(entry.file);
    if (result) return result;
    const remaining = started + limits.timeMs - Date.now();
    if (settingsFiles.size < limits.files && remaining > 0) settingsTexts.set(text, result = settingsTexts.get(text) ?? readRepositorySettingsFile(entry.file, Math.min(10_000, remaining)));
    else {
      overLimit = true;
      result = Promise.resolve(null);
    }
    settingsFiles.set(entry.file, result);
    return result;
  };

  const collectInputs = async (view: WorkspaceView): Promise<Inputs> => {
    const inputs: Inputs = new Map();
    const describePointer = async (relative: string, directory: string, target: string | null): Promise<{ place: Place | null; input: Input }> => {
      const place = target === null ? null : await view.locate(directory, target);
      return { place, input: { paths: [relative], same: null, effects: async () => place?.inside != null ? [] : [`pointer ${place?.outside ?? "unreadable"}`] } };
    };
    const addSettings = async (found: Input[], owner: string, folder: string, file: string): Promise<void> => {
      const pending = [{ directory: folder, name: file, depth: 0 }];
      const seen = new Set<string>();
      for (const item of pending) {
        const id = JSON.stringify([item.directory, item.name]);
        if (seen.has(id)) continue;
        seen.add(id);
        for (const include of await addSettingsFile(found, owner, item.directory, item.name)) {
          if (item.depth < MAX_INCLUDES) pending.push({ ...include, depth: item.depth + 1 });
        }
      }
    };
    const addSettingsFile = async (found: Input[], owner: string, directory: string, name: string): Promise<Array<{ directory: string; name: string }>> => {
      const place = await view.locate(directory, name);
      const entry = place.inside === null ? null : await view.entry(place.inside);
      if (place.inside !== null && !entry) return [];
      const text = await readText(entry);
      const settingsAt = place.inside === null ? "" : parentOf(place.inside);
      found.push({
        paths: [at(directory, name), ...place.inside === null ? [] : [place.inside]],
        same: text !== null && !/include|worktree/i.test(text) ? `settings ${entry!.file}` : null,
        settings: entry ?? undefined,
        effects: async () => {
          const settings = await readSettings(entry, text);
          if (!settings) return [`settings ${place.outside || (entry?.kind === "file" ? await contentHash(entry.file) : "unreadable")}`];
          const effects: string[] = [];
          for (const setting of settings) {
            if (setting.key !== "core.worktree") {
              if (!isPlainRepositorySetting(setting)) effects.push(`setting ${setting.key}=${setting.value}`);
              continue;
            }
            for (const folder of new Set([owner, directory])) {
              const worktree = await view.locate(folder, setting.value);
              if (worktree.inside === null) effects.push(`setting core.worktree=${worktree.outside}`);
            }
          }
          return effects;
        },
      });
      if (text === null || !/include/i.test(text)) return [];
      return (await readSettings(entry, text) ?? [])
        .filter(({ key, value }) => /^include(if\..*)?\.path$/.test(key) && !value.startsWith("~"))
        .map(({ value }) => ({ directory: settingsAt, name: value }));
    };
    const addHooks = async (found: Input[], hooks: string) => {
      const folder = await view.locate(parentOf(hooks), baseName(hooks));
      if (folder.inside === null) found.push({ paths: [hooks], same: null, effects: async () => [`hooks ${folder.outside}`] });
      else for (const name of (await view.entry(folder.inside))?.kind === "dir" ? await view.list(folder.inside) : []) {
        if (name.toLowerCase().endsWith(".sample")) continue;
        const hook = at(folder.inside, name);
        if (!await view.entry(hook)) continue;
        const place = await view.locate(folder.inside, name);
        const entry = place.inside === null ? null : await view.entry(place.inside);
        found.push({
          paths: [...folder.inside === hooks ? [] : [hooks], hook, ...place.inside === null ? [] : [place.inside]],
          same: entry && `hook ${name} ${entry.file}`,
          effects: async () => [`hook ${name} ${place.outside || (entry?.kind === "file" ? await contentHash(entry.file) : entry?.kind)}`],
        });
      }
    };
    await inParallel(folders.keys(), async (directory) => {
      for (const pointer of await view.named(directory, ".git")) {
        const entry = await view.entry(pointer);
        if (!entry || entry.kind === "dir") continue;
        const text = entry.kind === "symlink" ? await fs.readlink(entry.file) : await readText(entry);
        if (entry.kind === "file" && text !== null && !text.startsWith("gitdir: ")) continue;
        inputs.set(pointer, [(await describePointer(pointer, directory, text && text.replace(/^gitdir: /, "").replace(/[\r\n]+$/, ""))).input]);
      }
      const heads = await view.named(directory, "head");
      let opens = false;
      for (const head of heads) opens ||= await isRepositoryHead((await view.entry(head))!);
      if (!opens) return;
      const found: Input[] = [];
      let common: string | null = directory;
      for (const pointer of await view.named(directory, "commondir")) {
        const file = await view.locate(directory, baseName(pointer));
        const text = file.inside === null ? null : await readText(await view.entry(file.inside));
        const { place, input: described } = await describePointer(pointer, directory, text && text.replace(/[\r\n]+$/, ""));
        found.push(described);
        common = place?.inside ?? null;
      }
      if (common !== null && ((await view.named(common, "objects")).length === 0 || (await view.named(common, "refs")).length === 0)) return;
      for (const folder of new Set([directory, common ?? directory])) {
        for (const name of SETTINGS_FILES) for (const file of await view.named(folder, name)) await addSettings(found, directory, folder, baseName(file));
        for (const hooks of await view.named(folder, "hooks")) await addHooks(found, hooks);
      }
      inputs.set(directory, found);
    });
    return inputs;
  };

  const before = new BeforeView(root, folders, spelling);
  const inputsBefore = await collectInputs(before);
  const findNewEffects = async (inputsAfter: Inputs): Promise<Input[]> => {
    const found: Input[] = [];
    await inParallel(inputsAfter, async ([owner, inputs]) => {
      const earlier = inputsBefore.get(owner) ?? [];
      const unchanged = new Set(earlier.map(({ same }) => same).filter((same) => same !== null));
      let known: Set<string> | undefined;
      for (const candidate of inputs) {
        if (candidate.same !== null && unchanged.has(candidate.same)) continue;
        const effects = await candidate.effects();
        if (effects.length === 0) continue;
        known ??= new Set((await Promise.all(earlier.map((item) => item.effects()))).flat());
        if (effects.some((effect) => !known!.has(effect))) found.push(candidate);
      }
    });
    return found;
  };
  const readAfter = () => collectInputs(new AfterView(root, folders, spelling));

  for (const [directory, names] of folders) {
    for (const name of names) {
      const relative = at(directory, name);
      if (await arrives(relative) && (await isOutOfReach(relative) || (await readEntry(path.join(sourceDir, relative)))?.kind === "other")) withheld.add(relative);
    }
  }
  const inputsAfter = await readAfter();
  for (const { paths, settings } of await findNewEffects(inputsAfter)) {
    for (const relative of paths) {
      if (!await arrives(relative)) continue;
      withheld.add(relative);
      const ordinary = settings && !await localEntry(relative) ? await readSettings(settings, await readText(settings)) : null;
      if (ordinary) ordinarySettings.set(relative, formatRepositorySettings(ordinary.filter((setting) => setting.key !== "core.worktree" && isPlainRepositorySetting(setting))));
    }
  }
  for (const [owner, inputs] of inputsBefore) {
    if (!inputsAfter.has(owner)) continue;
    for (const relative of inputs.flatMap(({ paths }) => paths)) {
      const isSettingOrHook = SETTINGS_FILES.has(baseName(relative).toLowerCase()) || isNamed(parentOf(relative), "hooks");
      if (isSettingOrHook && isRemoved(relative) && !await isReplaced(relative)) kept.add(relative);
    }
  }

  let allGitChanges = false;
  if ((await findNewEffects(await readAfter())).length > 0) {
    allGitChanges = true;
    ordinarySettings.clear();
    const protect = async (relative: string) => {
      if (await arrives(relative)) withheld.add(relative);
      if (!await localEntry(relative)) return;
      if (isRemoved(relative)) kept.add(relative);
      for (const ancestor of ancestorsOf(relative)) if (!sourceFolders.has(ancestor) && await arrives(ancestor)) withheld.add(ancestor);
    };
    for (const relative of [...links, ...before.touched]) await protect(relative);
    for (const [directory, names] of folders) for (const name of names) await protect(at(directory, name));
    for (const directory of before.listed) for (const name of new Set([...childrenInSource(directory), ...await localChildren(directory)])) await protect(at(directory, name));
    if ((await findNewEffects(await readAfter())).length > 0) return null;
  }
  return { withheld, kept, ordinarySettings, overLimit, allGitChanges };
}

export function isWithheldEntry(relative: string, withheld: ReadonlySet<string>): boolean {
  if (withheld.size === 0) return false;
  for (let current = relative; current; current = parentOf(current)) {
    if (withheld.has(current)) return true;
  }
  return false;
}

async function listEntries(root: string, directory = "", entries = new Map<string, { kind: string }>()) {
  for (const entry of await fs.readdir(path.join(root, directory), { withFileTypes: true })) {
    const relative = at(directory, entry.name);
    entries.set(relative, { kind: entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "symlink" : entry.isFile() ? "file" : "other" });
    if (entry.isDirectory()) await listEntries(root, relative, entries);
  }
  return entries;
}

async function isSameEntry(left: string, right: string): Promise<boolean> {
  const [first, second] = [await readEntry(left), await readEntry(right)];
  if (!first || !second || first.kind !== second.kind || first.kind === "other") return false;
  if (first.kind === "symlink") return await fs.readlink(left) === await fs.readlink(right);
  return first.kind === "dir" || await contentHash(left) === await contentHash(right);
}

export async function applyRepositoryPlanToStaging(input: {
  stagingDir: string;
  localDir: string;
  isPreserved: (relative: string) => boolean;
}): Promise<RestoredRepositoryPlan> {
  const { stagingDir, localDir } = input;
  const source = await listEntries(stagingDir);
  const plan = await planRestoredRepositories({
    sourceDir: stagingDir, targetDir: localDir, source, local: await listEntries(localDir),
    isChanged: async (relative) => !await isSameEntry(path.join(stagingDir, relative), path.join(localDir, relative)),
    isRemoved: (relative) => !source.has(relative) && !input.isPreserved(relative),
  });
  for (const [relative, { kind }] of source) {
    if (kind === "other" && !isWithheldEntry(relative, plan.withheld)) throw new Error(`Paperclip could not restore the workspace, because ${JSON.stringify(relative)} is not a file, a folder or a link.`);
  }
  for (const relative of [...[...plan.withheld].sort(), ...[...plan.kept].sort()]) {
    const [staged, local] = [path.join(stagingDir, relative), path.join(localDir, relative)];
    const entry = await readEntry(local);
    if (plan.withheld.has(relative)) await fs.rm(staged, { recursive: true, force: true });
    if (!entry) continue;
    if (entry.kind === "dir") await fs.mkdir(staged, { recursive: true });
    else {
      await fs.mkdir(path.dirname(staged), { recursive: true });
      await fs.cp(local, staged, { preserveTimestamps: true, verbatimSymlinks: true });
    }
  }
  await writeOrdinarySettings(plan, stagingDir);
  return plan;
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

const MAX_LISTED = 5;

function list(entries: ReadonlySet<string>): string {
  const listed = [...entries].sort().slice(0, MAX_LISTED).map((relative) => JSON.stringify(relative)).join(", ");
  return entries.size > MAX_LISTED ? `${listed} and ${entries.size - MAX_LISTED} more` : listed;
}

export function describeRestoredRepositories(plan: RestoredRepositoryPlan): string | null {
  const sentences: string[] = [];
  if (plan.withheld.size > 0) {
    sentences.push(plan.allGitChanges
      ? `Paperclip could not check the Git changes of this run as a whole, so it left out all of them, and all changed links: ${list(plan.withheld)}. It copied all other files.`
      : `Paperclip did not copy back some Git settings, hooks or links that it does not recognize: ${list(plan.withheld)}. It kept the ordinary settings and copied all other files.`);
  }
  if (plan.kept.size > 0) sentences.push(`The run deleted some Git data, but the local files stay: ${list(plan.kept)}.`);
  if (plan.overLimit) sentences.push("There were too many Git settings files to check, so Paperclip left out the others.");
  return sentences.length > 0 ? `[paperclip] ${sentences.join(" ")}\n` : null;
}
