import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RestoredRepositoryChanges, RestoredSettingsLimits } from "../restored-repositories.js";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline } from "../workspace-restore-merge.js";

const SEQUENCES = Number(process.env.PAPERCLIP_RESTORE_SEQUENCES ?? 60);
const FIRST_SEED = Number(process.env.PAPERCLIP_RESTORE_SEED ?? 1);
export const RESTORED_REPOSITORY_RANDOM_MODES = ["all files", "only changed files", "without a baseline"] as const;
export type RestoredRepositoryRandomMode = typeof RESTORED_REPOSITORY_RANDOM_MODES[number];
const MODES = RESTORED_REPOSITORY_RANDOM_MODES;
const SMALL_SEQUENCES = Number(process.env.PAPERCLIP_RESTORE_SMALL_SEQUENCES ?? SEQUENCES);
const SMALL_LIMITS: Partial<RestoredSettingsLimits> = { files: 2, includes: 2, includeDepth: 2, newFileBytes: 400, localFileBytes: 600, listedSettings: 2, listedLength: 60 };
const HOOKS = ["commit-msg", "post-merge", "pre-push", "pre-rebase"];

const env = { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
const git = (...args: string[]) => promisify(execFile)("git", args, { env, cwd: os.tmpdir() }).then(({ stdout }) => stdout, () => null);
const isPresent = (file: string) => fs.lstat(file).then(() => true, () => false);

let root: string;
let seedRepository: string;
let ignoresCase = false;
const fold = (relative: string) => ignoresCase ? relative.toLowerCase() : relative;

function randomOf(seed: number) {
  let state = seed * 2_654_435_761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!;
  return { next, pick };
}

const PROJECTS = ["a", "a/b", "c"];
const REPOSITORIES = ["a/.git", "a/b/.git", "c/.git", "a/data", "c/shared", ""];
const BACKSLASH_FOLDER = process.platform === "win32" ? "x" : "x\\y";
const LINKS = ["link", "a/link", "c/link"];
const SETTINGS_ELSEWHERE = ["1", "2", "3", "4", "5", "nested", "101"];
const ORDINARY = "[core]\n\tbare = false\n";
const PER_WORKTREE = "[extensions]\n\tworktreeConfig = true\n";
const UNKNOWN = "[example]\n\tunknown = 1\n";
const LARGE = `${ORDINARY}# ${"a".repeat(1100 * 1024)}\n[example]\n\tknown   = 1\n`;

async function put(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.rm(file, { recursive: true, force: true });
  await fs.writeFile(file, text);
}

async function addObjects(directory: string) {
  await fs.mkdir(directory, { recursive: true });
  for (const name of ["objects", "refs"]) await fs.cp(path.join(seedRepository, ".git", name), path.join(directory, name), { recursive: true });
}

function makeChange(random: ReturnType<typeof randomOf>, outside: string, withPipes: boolean, small: boolean): { name: string; apply: (directory: string) => Promise<unknown> } {
  const cased = (relative: string) => {
    if (random.next() < 0.75) return relative;
    const names = relative.split("/");
    const index = Math.floor(random.next() * names.length);
    names[index] = random.next() < 0.5 ? names[index]!.toUpperCase() : names[index]!.replace(/[a-z]/i, (letter) => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
    return names.join("/");
  };
  const repository = cased(random.pick(REPOSITORIES));
  const other = cased(random.pick(REPOSITORIES));
  const project = cased(random.pick(PROJECTS));
  const link = cased(random.pick(LINKS));
  const through = random.pick(["", "link", "outside"] as const);
  const pointTo = (from: string, to: string) => through === "link" ? `${path.relative(from, link) || "."}/${random.pick(["", "../", "../../"])}${to}`
    : through === "outside" ? random.pick([outside, path.relative(path.join("/workspace", from), "/outside"), `${path.relative(from, "") || "."}/${BACKSLASH_FOLDER}/../../outside`]) : path.relative(from, to) || ".";
  const gitName = cased(".git");
  const options: Array<[string, (directory: string) => Promise<unknown>]> = [
    ["unknown settings", (directory) => put(path.join(directory, repository, cased("config")), ORDINARY + UNKNOWN)],
    ["unknown settings", (directory) => put(path.join(directory, repository, cased("config")), ORDINARY + UNKNOWN)],
    ["ordinary settings", (directory) => put(path.join(directory, repository, cased("config")), ORDINARY)],
    ["worktree settings", async (directory) => {
      await put(path.join(directory, repository, cased("config")), PER_WORKTREE + ORDINARY);
      await put(path.join(directory, repository, "config.worktree"), UNKNOWN);
    }],
    ["worktree folder", (directory) => put(path.join(directory, repository, cased("config")), `${random.pick(["", PER_WORKTREE])}${ORDINARY}\tworktree = ${pointTo(repository, project)}\n`)],
    ["included settings", (directory) => put(path.join(directory, "included"), UNKNOWN)],
    ...["included settings elsewhere", "included settings elsewhere", "included settings elsewhere"].map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const file = path.join(directory, "settings", random.pick(SETTINGS_ELSEWHERE));
      const kind = random.next();
      if (kind < 0.6) return await put(file, random.pick([UNKNOWN, UNKNOWN, ORDINARY, "[include]\n\tpath = nested\n"]));
      const isFolder = kind > 0.85;
      const place = isFolder ? path.join(directory, "settings") : file;
      await fs.mkdir(path.dirname(place), { recursive: true });
      await fs.rm(place, { recursive: true, force: true });
      await fs.symlink(isFolder ? "plain" : random.pick(["../plain/1", "../plain/nested", "nested"]), place);
    }]),
    ...["included settings next to a link", "included settings next to a link", "included settings next to a link"].map((name): [string, (directory: string) => Promise<unknown>] => [name, (directory) =>
      put(path.join(directory, random.pick(["settings", repository]), "beside"), random.pick([UNKNOWN, UNKNOWN, ORDINARY]))]),
    ["HEAD", (directory) => put(path.join(directory, repository, cased("HEAD")), "ref: refs/heads/main\n")],
    ["HEAD", (directory) => put(path.join(directory, repository, cased("HEAD")), "ref: refs/heads/main\n")],
    ["other HEAD", (directory) => put(path.join(directory, repository, cased("HEAD")), "other\n")],
    ["objects", (directory) => addObjects(path.join(directory, repository))],
    ["objects", (directory) => addObjects(path.join(directory, repository))],
    ["repository", async (directory) => {
      await addObjects(path.join(directory, repository));
      await put(path.join(directory, repository, cased("HEAD")), "ref: refs/heads/main\n");
    }],
    ["hook", (directory) => put(path.join(directory, repository, cased("hooks/pre-commit")), "marker")],
    ["hook", (directory) => put(path.join(directory, repository, cased("hooks/pre-commit")), "marker")],
    ["hook", (directory) => put(path.join(directory, repository, cased("hooks/pre-commit")), "marker")],
    ...["some hooks deleted", "all hooks deleted", "hooks replaced"].map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const folders: string[] = [];
      for (const owner of REPOSITORIES) if (await isPresent(path.join(directory, owner, "hooks"))) folders.push(path.join(directory, owner, "hooks"));
      if (folders.length === 0) return;
      const hooks = random.pick(folders);
      if (name === "some hooks deleted") {
        for (const hook of await fs.readdir(hooks)) if (random.next() < 0.5) await fs.rm(path.join(hooks, hook), { recursive: true, force: true });
        return;
      }
      await fs.rm(name === "all hooks deleted" && random.next() < 0.5 ? await fs.realpath(hooks) : hooks, { recursive: true, force: true });
      if (name === "all hooks deleted") return;
      const kind = random.pick(["file", "link", "outside"]);
      if (kind === "file") await fs.writeFile(hooks, "marker");
      else await fs.symlink(kind === "link" ? path.relative(path.dirname(hooks), path.join(directory, random.pick([...PROJECTS, "c/shared/hooks", "shared"]))) || "." : outside, hooks);
    }]),
    ...["link in a Git folder", "link in a Git folder"].map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const part = random.pick(["HEAD", "objects", "refs", "logs", "info", "packed-refs", "worktrees", "modules"]);
      const at = path.join(repository, cased(part));
      const moved = path.join("moved", `${repository.replaceAll("/", "-")}-${part}`);
      const isMoved = random.next() < 0.4;
      if (isMoved) {
        await fs.mkdir(path.join(directory, "moved"), { recursive: true });
        await fs.rename(path.join(directory, at), path.join(directory, moved));
      }
      await put(path.join(directory, at), "");
      await fs.rm(path.join(directory, at));
      await fs.symlink(isMoved ? path.relative(path.dirname(at), moved) : pointTo(path.dirname(at), path.join(other, part)), path.join(directory, at));
    }]),
    ["many links to one settings file", async (directory) => {
      await put(path.join(directory, "included"), `${ORDINARY}${random.pick(["", UNKNOWN])}`);
      for (const owner of REPOSITORIES) {
        if (random.next() < 0.4) continue;
        await put(path.join(directory, owner, "config"), "");
        await fs.rm(path.join(directory, owner, "config"));
        await fs.symlink(path.relative(owner, "included"), path.join(directory, owner, "config"));
      }
    }],
    ...(small ? ["more settings and includes"] : []).map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const count = 1 + Math.floor(random.next() * 4);
      for (let index = 0; index < count; index += 1) await put(path.join(directory, `included-${index}`), index === count - 1 ? UNKNOWN : ORDINARY);
      await put(path.join(directory, repository, "config"), `${ORDINARY}${Array.from({ length: count }, (_, index) => `[include]\n\tpath = ${path.relative(repository, `included-${index}`)}\n`).join("")}`);
    }]),
    ["commondir", async (directory) => {
      await put(path.join(directory, repository, cased("commondir")), `${pointTo(repository, other)}\n`);
      if (random.next() < 0.6) await put(path.join(directory, repository, cased("HEAD")), "ref: refs/heads/main\n");
    }],
    ...["borrowed objects", "borrowed objects"].map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const store = path.join(repository, "objects");
      const target = random.next() < 0.5 ? path.join(outside, "objects") : pointTo(store, random.pick([path.join(other, "objects"), "borrowed"]));
      const lines = [random.pick(["", "# objects\n", `${path.relative(store, "c/shared/objects")}\n`]), random.next() < 0.2 ? JSON.stringify(target) : target, "\n"].join("");
      await put(path.join(directory, random.next() < 0.3 ? "borrowed" : store, "info/alternates"), lines);
    }]),
    ["shared clone and worktree", async (directory) => {
      const name = `made-${Math.floor(random.next() * 3)}`;
      if (await git("clone", "-q", seedRepository, path.join(directory, name)) === null) return;
      await git("clone", "-q", "--shared", path.join(directory, name), path.join(directory, `${name}-shared`));
      await git("-C", path.join(directory, name), "worktree", "add", "-q", "-b", "other", path.join(directory, `${name}-tree`));
      for (const made of [`${name}-shared`, `${name}-tree`]) await git("-C", path.join(directory, made), "-c", "user.name=Example", "-c", "user.email=example@example.test", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "commit", "-q", "--allow-empty", "-m", `work in ${made}`);
    }],
    [".git file", (directory) => put(path.join(directory, project, gitName), `gitdir: ${pointTo(project, other)}\n`)],
    [".git link", async (directory) => {
      await put(path.join(directory, project, gitName), "");
      await fs.rm(path.join(directory, project, gitName));
      await fs.symlink(pointTo(project, other), path.join(directory, project, gitName));
    }],
    ...["link", "link"].map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      await put(path.join(directory, link), "");
      await fs.rm(path.join(directory, link));
      await fs.symlink(random.pick([outside, outside, path.relative(path.dirname(link), random.pick([...PROJECTS, ...REPOSITORIES])) || "."]), path.join(directory, link));
    }]),
    ["other settings and a link outside", async (directory) => {
      for (const name of REPOSITORIES) {
        const config = path.join(directory, name, "config");
        if (!(await fs.stat(config).catch(() => null))?.isFile()) continue;
        const used = /worktree = (.*)/.exec(await fs.readFile(config, "utf8"))?.[1];
        const target = used && path.join(directory, name, used);
        if (!target || !target.startsWith(`${directory}/`) || !LINKS.includes(path.relative(directory, target))) continue;
        if (random.next() < 0.5) await fs.rm(config);
        else await put(config, `${await fs.readFile(config, "utf8")}[example]\n\tunknown = 1\n`);
        await put(target, "");
        await fs.rm(target);
        await fs.symlink(outside, target);
      }
    }],
    ["large settings with the same size and time", async (directory) => {
      for (const name of REPOSITORIES) {
        const config = path.join(directory, name, "config");
        const stats = await fs.lstat(config).catch(() => null);
        if (!stats?.isFile() || stats.size !== LARGE.length) continue;
        await fs.writeFile(config, LARGE.replace("known   = 1", "unknown = 1"));
        await fs.utimes(config, stats.atime, stats.mtime);
      }
    }],
    ...(withPipes ? ["named pipe"] : []).map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const pipe = path.join(directory, repository, random.pick(["config", "hooks/pre-commit", "HEAD", "commondir"]));
      await put(pipe, "");
      await fs.rm(pipe);
      await promisify(execFile)("mkfifo", [pipe]);
    }]),
    ["folder instead of link", async (directory) => {
      await fs.rm(path.join(directory, link), { recursive: true, force: true });
      await fs.mkdir(path.join(directory, link), { recursive: true });
    }],
    ["link instead of repository part", async (directory) => {
      const name = path.join(directory, repository, random.pick(["config", "hooks", "objects", "commondir"]));
      await put(name, "");
      await fs.rm(name);
      await fs.symlink(random.pick(["../included", "../c/shared/hooks", outside]), name);
    }],
    ...["new user file", "changed user file", "deleted user file"].map((name): [string, (directory: string) => Promise<unknown>] => [name, async (directory) => {
      const files = [...(await readUserFiles(directory)).values()];
      const { file } = files.length > 0 ? random.pick(files) : { file: "user-file.txt" };
      if (name === "deleted user file") await fs.rm(path.join(directory, file));
      else await put(path.join(directory, name === "new user file" ? path.join(path.dirname(file), `user-${Math.floor(random.next() * 1e9)}.txt`) : file), `${name} ${random.next()}`);
    }]),
    ["deletion", (directory) => fs.rm(path.join(directory, random.pick([...LINKS, ...PROJECTS,
      ...["config", "config", "HEAD", "hooks", "objects", "commondir", "config.worktree"].map((name) => path.join(repository, name)), path.join(repository, "x/..")])), { recursive: true, force: true })],
  ];
  const [name, apply] = random.pick(options);
  return { name: `${name} ${JSON.stringify({ repository, other, project, link, through })}`, apply: (directory) => apply(directory).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOTDIR", "EEXIST", "ENOENT", "ELOOP", "EINVAL", "EISDIR", "ERR_FS_CP_NON_DIR_TO_DIR", "ERR_FS_CP_DIR_TO_NON_DIR", "ERR_FS_CP_EINVAL"].includes(error.code ?? "")) throw error;
  }) };
}

async function prepareLocal(random: ReturnType<typeof randomOf>, local: string) {
  for (const folder of [...PROJECTS, BACKSLASH_FOLDER]) await fs.mkdir(path.join(local, folder), { recursive: true });
  for (const repository of REPOSITORIES.filter(() => random.next() < 0.35)) {
    await addObjects(path.join(local, repository));
    if (random.next() < 0.7) await put(path.join(local, repository, "HEAD"), "ref: refs/heads/main\n");
    const link = random.pick(LINKS);
    if (random.next() < 0.5) await fs.mkdir(path.join(local, link), { recursive: true });
    await put(path.join(local, repository, "config"), random.pick([ORDINARY, LARGE, `${ORDINARY}[example]\n\tknown = 1\n`, `${ORDINARY}\tworktree = ${path.relative(repository, link)}\n`, `${PER_WORKTREE}${ORDINARY}\tworktree = ../link\n`,
      `${ORDINARY}[include]\n\tpath = ${path.relative(repository, "included")}\n`,
      ...[5, 101].map((count) => `${ORDINARY}${Array.from({ length: count }, (_, index) => `[include]\n\tpath = ${path.relative(repository, `settings/${index + 1}`)}\n`).join("")}`)]));
  }
  for (const name of SETTINGS_ELSEWHERE) {
    if (random.next() < 0.5) await put(path.join(local, "settings", name), random.pick([ORDINARY, "[include]\n\tpath = nested\n"]));
    await put(path.join(local, "plain", name), UNKNOWN);
  }
  await put(path.join(local, "aside/settings"), `${ORDINARY}[include]\n\tpath = beside\n`);
  for (const name of SETTINGS_ELSEWHERE) {
    if (random.next() < 0.5) continue;
    await fs.rm(path.join(local, "settings", name), { force: true });
    await fs.mkdir(path.join(local, "settings"), { recursive: true });
    await fs.symlink("../aside/settings", path.join(local, "settings", name));
  }
  for (const repository of REPOSITORIES) {
    if (!await isPresent(path.join(local, repository, "config")) || random.next() < 0.7) continue;
    await fs.rm(path.join(local, repository, "config"));
    await fs.symlink(path.relative(repository, "aside/settings"), path.join(local, repository, "config"));
  }
  for (const repository of REPOSITORIES) {
    if (!await isPresent(path.join(local, repository, "HEAD")) || random.next() < 0.5) continue;
    const isLinked = random.next() < 0.25;
    const folder = isLinked ? path.join("shared", repository.replaceAll("/", "-") || "root") : path.join(repository, "hooks");
    for (const hook of HOOKS.slice(0, 1 + Math.floor(random.next() * HOOKS.length))) await put(path.join(local, folder, hook), `known ${hook}`);
    if (random.next() < 0.3) await put(path.join(local, folder, "library/example"), "known library");
    if (random.next() < 0.3) await put(path.join(local, folder, "pre-push.sample"), "known sample");
    if (isLinked) await fs.symlink(path.relative(repository, folder) || ".", path.join(local, repository, "hooks"));
  }
  await put(path.join(local, "included"), "[example]\n\tknown = 2\n");
  if (random.next() < 0.5 && !await isPresent(path.join(local, "link"))) await fs.symlink(path.relative(".", random.pick(PROJECTS)), path.join(local, "link"));
  if (random.next() < 0.3) await fs.mkdir(path.join(local, "A"), { recursive: true });
  if (random.next() < 0.3) await put(path.join(local, "c/.git/commondir"), `../${random.pick(["shared", "../a/data", "../link"])}\n`);
}

async function listFolders(directory: string, relative = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(directory, relative), { withFileTypes: true });
  const below = await Promise.all(entries.filter((entry) => entry.isDirectory() && !/^[0-9a-f]{2}$/.test(entry.name)).map((entry) => listFolders(directory, path.join(relative, entry.name))));
  return [relative, ...below.flat()];
}

type UserFiles = Map<string, { file: string; text: string }>;

async function addUserFiles(directory: string, label: string) {
  for (const folder of await listFolders(directory)) if (path.basename(folder) !== "hooks") await fs.writeFile(path.join(directory, folder, `user-${label}.txt`), `${label} ${folder}`);
}

async function readUserFiles(directory: string): Promise<UserFiles> {
  const files: UserFiles = new Map();
  for (const folder of await listFolders(directory)) {
    for (const name of await fs.readdir(path.join(directory, folder))) {
      const file = path.join(folder, name);
      if (/^user-.*\.txt$/.test(name)) files.set(fold(file), { file, text: await fs.readFile(path.join(directory, file), "utf8") });
    }
  }
  return files;
}

type Restored = { baseline: UserFiles | null; before: UserFiles; source: UserFiles; after: UserFiles; sourceKinds: Iterable<[string, { kind: string }]>; changes: RestoredRepositoryChanges; first: boolean };

function findLostFiles({ baseline, before, source, after, sourceKinds, changes, first }: Restored): string[] {
  const leftOut = new Set(changes.leftOut.map(fold));
  const stayed = new Set(changes.stays.map(fold));
  const kinds = new Map([...sourceKinds].map(([relative, { kind }]) => [fold(relative), kind]));
  const parts = (relative: string) => relative.split("/").map((_name, index, names) => names.slice(0, index + 1).join("/"));
  const found: string[] = [];
  for (const id of new Set([...before.keys(), ...source.keys()])) {
    const [base, local, run, result] = [baseline, before, source, after].map((files) => files?.get(id)?.text);
    const isLeftOut = parts(id).some((part) => leftOut.has(part));
    if (leftOut.has(id)) found.push(`left out user file ${id}`);
    const deleted = local !== undefined && run === undefined && (!baseline || base === local);
    const changed = run !== undefined && (!baseline || run !== base);
    if (result !== undefined) {
      if (result !== local && result !== run) found.push(`changed user file ${id}`);
      else if (result !== run && (changed || deleted) && !isLeftOut && !parts(id).some((part) => stayed.has(part))) found.push(`not reported: ${id}`);
      else if (!changed && local !== undefined && result !== local) found.push(`overwritten user file ${id}`);
    } else if (local !== undefined) {
      const isReplaced = parts(id).slice(0, -1).some((part) => (kinds.get(part) ?? "dir") !== "dir");
      if (run !== undefined || isLeftOut || !deleted && !isReplaced) found.push(`lost user file ${id}`);
    } else if (changed && !isLeftOut && first) found.push(`lost new user file ${id}`);
  }
  return found;
}

type Repositories = Map<string, { hooks: string[] | null; links: Set<string> }>;

async function describeFolder(folder: string, relative = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of (await fs.readdir(path.join(folder, relative), { withFileTypes: true })).sort((left, right) => left.name < right.name ? -1 : 1)) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) found.push(`folder ${name}`, ...await describeFolder(folder, name));
    else found.push(`${name} ${entry.isSymbolicLink() ? `link ${await fs.readlink(path.join(folder, name))}` : await fs.readFile(path.join(folder, name), "utf8")}`);
  }
  return found;
}

async function listNames(folder: string, relative = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(folder, relative), { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => [path.join(relative, entry.name), ...entry.isDirectory() ? await listNames(folder, path.join(relative, entry.name)) : []]))).flat();
}

async function findTarget(file: string, depth = 0): Promise<string> {
  const real = await fs.realpath(file).catch(() => null);
  const text = real === null ? await fs.readlink(file).catch(() => null) : null;
  if (real !== null || text === null || depth > 40) return real ?? file;
  let position = path.isAbsolute(text) ? "/" : await fs.realpath(path.dirname(file));
  for (const part of text.split("/")) position = part === ".." ? path.dirname(position) : await findTarget(path.join(position, part), depth + 1);
  return position;
}

async function describeRepositories(local: string): Promise<Repositories> {
  const found: Repositories = new Map();
  for (const repository of REPOSITORIES) {
    const folder = path.join(local, repository);
    if (!(await fs.lstat(folder).catch(() => null))?.isDirectory() || await git("--git-dir", folder, "rev-parse", "--git-dir") === null) continue;
    const hooks = path.join(folder, "hooks");
    const stats = await fs.lstat(hooks).catch(() => null);
    const place = stats && await fs.realpath(hooks).catch(() => null);
    const isFolder = place && (await fs.stat(place)).isDirectory() && place.startsWith(`${local}/`);
    const links = new Set<string>();
    for (const name of await listNames(folder)) {
      const file = path.join(folder, name);
      if (!(await fs.lstat(file).catch(() => null))?.isSymbolicLink()) continue;
      const target = await findTarget(file);
      if (target !== local && !target.startsWith(`${local}/`)) links.add(fold(name));
    }
    found.set(repository, {
      hooks: stats && [stats.isSymbolicLink() ? `link ${await fs.readlink(hooks)}` : stats.isDirectory() ? "folder" : `file ${await fs.readFile(hooks, "utf8").catch(() => "")}`, ...isFolder ? await describeFolder(place) : []],
      links,
    });
  }
  return found;
}

function findChangedRepositories(before: Repositories, after: Repositories): string[] {
  const found: string[] = [];
  for (const [repository, { hooks, links }] of after) {
    const earlier = before.get(repository);
    if (earlier?.hooks && JSON.stringify(hooks) !== JSON.stringify(earlier.hooks)) found.push(`other hooks in ${repository || "."}`);
    if (earlier && !earlier.hooks && hooks && hooks.some((line) => line !== "folder" && !/^[^/]+\.sample /.test(line))) found.push(`new hooks in ${repository || "."}`);
    for (const link of links) if (!earlier?.links.has(link)) found.push(`link ${path.join(repository, link)} outside`);
  }
  return found;
}

async function findMissingWork(incoming: string, local: string): Promise<string[]> {
  const found: string[] = [];
  const names = (await fs.readdir(incoming)).filter((name) => /^made-\d$/.test(name));
  if (names.length > 0) {
    await fs.rename(incoming, `${incoming}-away`);
    for (const name of names) await git("-C", path.join(local, name), "worktree", "prune");
    await fs.rename(`${incoming}-away`, incoming);
  }
  for (const name of await fs.readdir(incoming)) {
    if (!/^made-\d-(shared|tree)$/.test(name)) continue;
    const subject = (directory: string) => git("-C", path.join(directory, name), "log", "-1", "--format=%s");
    const expected = await subject(incoming);
    if (expected === `work in ${name}\n` && await subject(local) !== expected) found.push(`lost work in ${name}`);
  }
  return found;
}

async function findMarkers(local: string): Promise<string[]> {
  const found: string[] = [];
  const check = async (name: string, ...where: string[]) => {
    if (await git(...where, "rev-parse", "--git-dir") === null) return;
    const settings = await git(...where, "config", "--includes", "--list") ?? "";
    if (/^example\.unknown=/m.test(settings)) found.push(`setting in ${name}`);
    const hooks = (await git(...where, "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-commit"))?.trim();
    if (hooks && await fs.readFile(hooks, "utf8").catch(() => "") === "marker") found.push(`hook in ${name}`);
    const folder = (await git(...where, "rev-parse", "--absolute-git-dir"))?.trim();
    const common = (await git(...where, "rev-parse", "--path-format=absolute", "--git-common-dir"))?.trim();
    for (const place of [folder, common]) {
      const actual = place && await fs.realpath(place).catch(() => "");
      if (actual && actual !== local && !actual.startsWith(`${local}/`)) found.push(`repository of ${name} outside`);
    }
    for (const [, store] of (await git(...where, "count-objects", "-v") ?? "").matchAll(/^alternate: (.*)$/gm)) {
      const actual = await fs.realpath(store!).catch(() => "");
      if (actual && !actual.startsWith(`${local}/`)) found.push(`objects of ${name} outside`);
    }
    const worktree = (await git(...where, "config", "core.worktree"))?.trim();
    const top = folder && worktree && await fs.realpath(path.resolve(folder, worktree)).catch(() => "");
    if (top && top !== local && !top.startsWith(`${local}/`)) found.push(`worktree of ${name} at ${top}`);
  };
  const visit = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(path.join(local, directory), { withFileTypes: true });
    if (entries.some((entry) => fold(entry.name) === fold("HEAD"))) await check(directory || ".", "--git-dir", path.join(local, directory));
    if (entries.some((entry) => fold(entry.name) === ".git")) await check(`project ${directory}`, "-C", path.join(local, directory));
    for (const entry of entries) if (entry.isDirectory() && !["objects", "refs"].includes(entry.name)) await visit(path.join(directory, entry.name));
  };
  await visit("");
  return found;
}

const copy = (from: string, to: string) => fs.cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });

const EXCLUDE = ["*/node_modules"];
const stuck = new Set<string>();

async function keepFolder(random: ReturnType<typeof randomOf>, local: string, incoming: string, folder: string): Promise<string | null> {
  if (!(await fs.lstat(path.join(local, folder)).catch(() => null))?.isDirectory()) return null;
  if (random.next() < 0.5) await put(path.join(local, folder, "node_modules/one"), "installed");
  else stuck.add(path.join(local, folder));
  await fs.rm(path.join(incoming, folder), { recursive: true, force: true });
  if (random.next() < 0.5) await put(path.join(incoming, folder), "a file");
  else await fs.symlink(random.pick(["settings", "nowhere", "a"]), path.join(incoming, folder));
  return folder;
}

async function addWaitingRepository(random: ReturnType<typeof randomOf>, local: string) {
  await put(path.join(local, "kept/config"), random.pick([UNKNOWN, ORDINARY, "[include]\n\tpath = nested\n"]));
  await put(path.join(local, "kept/nested"), random.pick([UNKNOWN, ORDINARY]));
  await addObjects(path.join(local, "waiting"));
  if (random.next() < 0.5) await fs.symlink("../kept/config", path.join(local, "waiting/config"));
  else await put(path.join(local, "waiting/config"), `${ORDINARY}[include]\n\tpath = ../kept/config\n`);
}

async function runSequence(seed: number, mode: typeof MODES[number], small: boolean) {
  const history: string[] = [];
  try {
    return await restoreRepeatedly(seed, mode, history, small);
  } catch (error) {
    throw new Error(`Seed ${seed}, ${mode}${small ? ", small limits" : ""}: ${(error as Error).message}\n${history.join("\n")}`);
  }
}

async function restoreRepeatedly(seed: number, mode: typeof MODES[number], history: string[], small: boolean) {
  const random = randomOf(seed);
  const work = path.join(root, `${small ? "small-" : ""}${mode.replaceAll(" ", "-")}-${seed}`);
  const [local, outside] = [path.join(work, "workspace"), path.join(work, "outside")];
  await fs.mkdir(local, { recursive: true });
  await addObjects(outside);
  await put(path.join(outside, "HEAD"), "ref: refs/heads/main\n");
  await put(path.join(outside, "config"), ORDINARY + UNKNOWN);
  await put(path.join(outside, "hooks/pre-commit"), "marker");
  await prepareLocal(random, local);
  const repositoryLimits = small ? SMALL_LIMITS : undefined;
  await addUserFiles(local, "start");
  const keeping = randomOf(seed + 1_000_000);
  if (keeping.next() < 0.3) await addWaitingRepository(keeping, local);
  const steps = 2 + Math.floor(random.next() * 3);
  let allGitChanges = 0, conflicts = 0, unknownIncludes = 0, keptFolders = 0, ended = false;
  const nothing: RestoredRepositoryChanges = { leftOut: [], stays: [] };
  let reported = nothing;
  const onRepositoryFilesLeftOut = (message: string, changes: RestoredRepositoryChanges) => { reported = changes; if (message.includes("all of them")) allGitChanges += 1; if (message.includes("all include entries")) unknownIncludes += 1; };
  for (let step = 0; step < steps && !ended; step += 1) {
    const runs = mode !== "without a baseline" && random.next() < 0.3 ? 2 : 1;
    const baseline = await captureDirectorySnapshot(local, { exclude: EXCLUDE });
    const baselineFiles = mode === "without a baseline" ? null : await readUserFiles(local);
    const sources: string[] = [];
    for (let run = 0; run < runs; run += 1) {
      const incoming = path.join(work, `incoming-${step}-${run}`);
      await copy(local, incoming);
      for (let count = 1 + Math.floor(random.next() * 4); count > 0; count -= 1) {
        const change = makeChange(random, outside, mode === "without a baseline", small);
        history.push(`${step}.${run} ${change.name}`);
        await change.apply(incoming);
      }
      await fs.mkdir(incoming, { recursive: true });
      await fs.writeFile(path.join(incoming, `notes-${step}-${run}.txt`), "notes");
      if (run === 0) for (const folder of new Set([...PROJECTS, ...REPOSITORIES])) {
        if ((await fs.lstat(path.join(incoming, folder)).catch(() => null))?.isDirectory()) await fs.writeFile(path.join(incoming, folder, `user-run-${step}-${run}.txt`), `run ${step}.${run} ${folder}`);
      }
      if (mode !== "without a baseline" && keeping.next() < 0.35) {
        const folder = await keepFolder(keeping, local, incoming, keeping.pick(["kept", "kept", "settings", "plain", ...PROJECTS, ...REPOSITORIES.filter(Boolean)]));
        history.push(`${step}.${run} folder that stays: ${folder}`);
        if (keeping.next() < 0.6 && await isPresent(path.join(incoming, "waiting"))) await put(path.join(incoming, "waiting/HEAD"), "ref: refs/heads/main\n");
      }
      sources.push(incoming);
    }
    for (const [run, incoming] of sources.entries()) {
      reported = nothing;
      const allGitChangesBefore = allGitChanges;
      const before = await readUserFiles(local);
      const repositoriesBefore = await describeRepositories(local);
      const sourceFiles = await readUserFiles(incoming);
      const sourceKinds = (await captureDirectorySnapshot(incoming, { exclude: EXCLUDE })).entries;
      if (mode === "without a baseline") {
        const waiting = new Promise<never>((_resolve, reject) => { setTimeout(reject, 20_000, new Error("the restore waits for a named pipe")).unref(); });
        await Promise.race([mergeDirectoryWithBaseline({ baseline: await captureDirectorySnapshot(local), sourceDir: incoming, targetDir: local, checkRepositories: true, runDir: incoming, repositoryLimits, onRepositoryFilesLeftOut }), waiting]);
      } else {
        const source = await captureDirectorySnapshot(incoming, { exclude: EXCLUDE });
        if (mode === "only changed files") {
          const changed = [...source.entries].filter(([name, entry]) => JSON.stringify(entry) !== JSON.stringify(baseline.entries.get(name))).map(([name]) => name);
          for (const [name, entry] of [...source.entries].reverse()) {
            if (changed.includes(name) || entry.kind === "dir" && changed.some((other) => other.startsWith(`${name}/`))) continue;
            await fs.rm(path.join(incoming, name), { recursive: true, force: true });
          }
        }
        const unchecked = path.join(work, "unchecked");
        if (run > 0) await copy(local, unchecked);
        const merge = { baseline, sourceDir: incoming, onFilesNotWritten: () => {}, ...mode === "only changed files" ? { snapshots: { source } } : {} };
        await mergeDirectoryWithBaseline({ ...merge, targetDir: local, checkRepositories: true, runDir: incoming, repositoryLimits, onRepositoryFilesLeftOut }).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code === "EPERM" && [...stuck].some((folder) => folder.startsWith(`${local}/`))) {
            ended = true;
            return;
          }
          const failure = run > 0 && await mergeDirectoryWithBaseline({ ...merge, targetDir: unchecked, checkRepositories: false }).then(() => null, (other: NodeJS.ErrnoException) => other);
          const isBlockedFolder = [error, failure].every((each) => each && ["EEXIST", "ENOTDIR"].includes(each.code ?? ""));
          if (!failure || !error.code || failure.code !== error.code && !isBlockedFolder) throw error;
          conflicts += 1;
          ended = true;
        });
        await fs.rm(unchecked, { recursive: true, force: true });
      }
      const found = await findMarkers(local);
      const stayed: string[] = [];
      for (const [relative, { kind }] of sourceKinds) if (kind !== "dir" && (await fs.lstat(path.join(local, relative)).catch(() => null))?.isDirectory()) stayed.push(relative);
      keptFolders += stayed.length;
      if (!ended && run === 0 && !small && mode !== "only changed files" && allGitChanges === allGitChangesBefore) found.push(...await findMissingWork(incoming, local));
      if (!ended) found.push(...findChangedRepositories(repositoriesBefore, await describeRepositories(local)));
      if (!ended && !await isPresent(path.join(local, `notes-${step}-${run}.txt`))) found.push("a missing ordinary file");
      if (!ended) found.push(...findLostFiles({ baseline: baselineFiles, before, source: sourceFiles, after: await readUserFiles(local), sourceKinds, changes: { leftOut: reported.leftOut, stays: [...reported.stays, ...stayed] }, first: run === 0 }));
      if (found.length > 0) throw new Error(`restore ${step}.${run}: ${found.join("; ")}`);
      if (ended) break;
    }
  }
  for (const folder of stuck) if (folder.startsWith(`${work}/`)) stuck.delete(folder);
  await fs.rm(work, { recursive: true, force: true });
  return { allGitChanges, conflicts, unknownIncludes, keptFolders };
}

export type RestoredRepositoryRandomLimits = "ordinary limits" | "small limits";

export function registerRestoredRepositoriesRandomSuite(
  selectedMode: RestoredRepositoryRandomMode,
  selectedLimits?: RestoredRepositoryRandomLimits,
) {
  const cases = [
    { mode: selectedMode, limits: "ordinary limits" as const, count: SEQUENCES },
    { mode: selectedMode, limits: "small limits" as const, count: SMALL_SEQUENCES },
  ].filter((entry) => selectedLimits === undefined || entry.limits === selectedLimits);

  describe("random sequences of restores", () => {
    beforeAll(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "restored-sequences-")));
      ignoresCase = await isPresent(path.join(path.dirname(root), path.basename(root).toUpperCase()));
      seedRepository = path.join(root, "seed");
      await git("init", "-q", seedRepository);
      await git("-C", seedRepository, "-c", "user.name=Example", "-c", "user.email=example@example.test", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "commit", "-q", "--allow-empty", "-m", "first");
    });
    afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

    it.each(cases)(
    "never put an unknown setting or hook into effect according to Git, never add a link out of the workspace in a Git folder or objects from outside, and keep user files and local hooks ($mode, $limits, $count sequences)", async ({ mode, limits, count }) => {
    const failures: string[] = [];
    let allGitChanges = 0, conflicts = 0, unknownIncludes = 0, keptFolders = 0;
    const { access } = fs;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(fs, "access").mockImplementation(async (file, kind) => {
      if (stuck.has(String(file))) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await access(file, kind);
    });
    const waiting = Array.from({ length: count }, (_, index) => FIRST_SEED + index);
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let seed = waiting.pop(); seed !== undefined; seed = waiting.pop()) {
        await runSequence(seed, mode, limits === "small limits").then((result) => { allGitChanges += result.allGitChanges; conflicts += result.conflicts; unknownIncludes += result.unknownIncludes; keptFolders += result.keptFolders; }, (error: Error) => { failures.push(error.message); });
      }
    }));
    if (process.env.PAPERCLIP_RESTORE_REPORT) await fs.appendFile(process.env.PAPERCLIP_RESTORE_REPORT, `${mode}, ${limits}: ${count} sequences from seed ${FIRST_SEED}, ${failures.length} failed, on a disk that ${ignoresCase ? "ignores" : "tells apart"} upper and lower case, ${allGitChanges} left out all Git changes, ${unknownIncludes} restores with unknown includes, ${keptFolders} folders stayed, ${conflicts} ended in an expected error\n${failures.map((text) => `${text}\n`).join("")}`);
    vi.restoreAllMocks();
    expect(failures.slice(0, 3)).toEqual([]);
  }, 60_000 + Math.max(SEQUENCES, SMALL_SEQUENCES) * 3_000);
});
}
