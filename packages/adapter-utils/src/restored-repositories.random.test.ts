import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline } from "./workspace-restore-merge.js";

const SEQUENCES = Number(process.env.PAPERCLIP_RESTORE_SEQUENCES ?? 60);
const FIRST_SEED = Number(process.env.PAPERCLIP_RESTORE_SEED ?? 1);
const MODES = ["all files", "only changed files", "without a baseline"] as const;

const env = { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
const git = (...args: string[]) => promisify(execFile)("git", args, { env, cwd: os.tmpdir() }).then(({ stdout }) => stdout, () => null);
const isPresent = (file: string) => fs.lstat(file).then(() => true, () => false);

let root: string;
let seedRepository: string;
let ignoresCase = false;
const fold = (relative: string) => ignoresCase ? relative.toLowerCase() : relative;
beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "restored-sequences-")));
  ignoresCase = await isPresent(path.join(path.dirname(root), path.basename(root).toUpperCase()));
  seedRepository = path.join(root, "seed");
  await git("init", "-q", seedRepository);
  await git("-C", seedRepository, "-c", "user.name=Example", "-c", "user.email=example@example.test", "commit", "-q", "--allow-empty", "-m", "first");
});
afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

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
const LINKS = ["link", "a/link", "c/link"];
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

function makeChange(random: ReturnType<typeof randomOf>, outside: string, withPipes: boolean): { name: string; apply: (directory: string) => Promise<unknown> } {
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
    : through === "outside" ? random.pick([outside, path.relative(path.join("/workspace", from), "/outside")]) : path.relative(from, to) || ".";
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
    ["commondir", async (directory) => {
      await put(path.join(directory, repository, cased("commondir")), `${pointTo(repository, other)}\n`);
      if (random.next() < 0.6) await put(path.join(directory, repository, cased("HEAD")), "ref: refs/heads/main\n");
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
  for (const project of PROJECTS) await fs.mkdir(path.join(local, project), { recursive: true });
  for (const repository of REPOSITORIES.filter(() => random.next() < 0.35)) {
    await addObjects(path.join(local, repository));
    if (random.next() < 0.7) await put(path.join(local, repository, "HEAD"), "ref: refs/heads/main\n");
    const link = random.pick(LINKS);
    if (random.next() < 0.5) await fs.mkdir(path.join(local, link), { recursive: true });
    await put(path.join(local, repository, "config"), random.pick([ORDINARY, LARGE, `${ORDINARY}[example]\n\tknown = 1\n`, `${ORDINARY}\tworktree = ${path.relative(repository, link)}\n`, `${PER_WORKTREE}${ORDINARY}\tworktree = ../link\n`,
      `${ORDINARY}[include]\n\tpath = ${path.relative(repository, "included")}\n`]));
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

type Restored = { baseline: UserFiles | null; before: UserFiles; source: UserFiles; after: UserFiles; sourceKinds: Iterable<[string, { kind: string }]>; message: string; first: boolean };

function findLostFiles({ baseline, before, source, after, sourceKinds, message, first }: Restored): string[] {
  const named = (sentence: RegExp) => new Set([...(sentence.exec(message)?.[0] ?? "").matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([text]) => fold(JSON.parse(text) as string)));
  const leftOut = named(/(did not copy back|left out all of them).*?(?=It copied all other files|It kept the ordinary settings|$)/s);
  const stayed = named(/The run deleted some Git data.*$/s);
  const kinds = new Map([...sourceKinds].map(([relative, { kind }]) => [fold(relative), kind]));
  const parts = (relative: string) => relative.split("/").map((_name, index, names) => names.slice(0, index + 1).join("/"));
  const found: string[] = [];
  for (const id of new Set([...before.keys(), ...source.keys()])) {
    const [base, local, run, result] = [baseline, before, source, after].map((files) => files?.get(id)?.text);
    const isLeftOut = parts(id).some((part) => leftOut.has(part));
    const deleted = local !== undefined && run === undefined && (!baseline || base === local);
    const changed = run !== undefined && (!baseline || run !== base);
    if (result !== undefined) {
      if (result !== local && result !== run) found.push(`changed user file ${id}`);
      else if (result !== run && (changed || deleted) && !isLeftOut && !parts(id).some((part) => stayed.has(part))) found.push(`not in the log: ${id}`);
      else if (!changed && local !== undefined && result !== local) found.push(`overwritten user file ${id}`);
    } else if (local !== undefined) {
      const isReplaced = parts(id).slice(0, -1).some((part) => (kinds.get(part) ?? "dir") !== "dir");
      if (run !== undefined || isLeftOut || !deleted && !isReplaced) found.push(`lost user file ${id}`);
    } else if (changed && !isLeftOut && first) found.push(`lost new user file ${id}`);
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

async function runSequence(seed: number, mode: typeof MODES[number]) {
  const history: string[] = [];
  try {
    return await restoreRepeatedly(seed, mode, history);
  } catch (error) {
    throw new Error(`Seed ${seed}, ${mode}: ${(error as Error).message}\n${history.join("\n")}`);
  }
}

async function restoreRepeatedly(seed: number, mode: typeof MODES[number], history: string[]) {
  const random = randomOf(seed);
  const work = path.join(root, `${mode.replaceAll(" ", "-")}-${seed}`);
  const [local, outside] = [path.join(work, "workspace"), path.join(work, "outside")];
  await fs.mkdir(local, { recursive: true });
  await addObjects(outside);
  await put(path.join(outside, "HEAD"), "ref: refs/heads/main\n");
  await put(path.join(outside, "config"), ORDINARY + UNKNOWN);
  await put(path.join(outside, "hooks/pre-commit"), "marker");
  await prepareLocal(random, local);
  await addUserFiles(local, "start");
  const steps = 2 + Math.floor(random.next() * 3);
  let allGitChanges = 0, conflicts = 0, ended = false;
  let logged = "";
  const onRepositoryFilesLeftOut = (message: string) => { logged = message; if (message.includes("all of them")) allGitChanges += 1; };
  for (let step = 0; step < steps && !ended; step += 1) {
    const runs = mode !== "without a baseline" && random.next() < 0.3 ? 2 : 1;
    const baseline = await captureDirectorySnapshot(local, { exclude: [] });
    const baselineFiles = mode === "without a baseline" ? null : await readUserFiles(local);
    const sources: string[] = [];
    for (let run = 0; run < runs; run += 1) {
      const incoming = path.join(work, `incoming-${step}-${run}`);
      await copy(local, incoming);
      for (let count = 1 + Math.floor(random.next() * 4); count > 0; count -= 1) {
        const change = makeChange(random, outside, mode === "without a baseline");
        history.push(`${step}.${run} ${change.name}`);
        await change.apply(incoming);
      }
      await fs.mkdir(incoming, { recursive: true });
      await fs.writeFile(path.join(incoming, `notes-${step}-${run}.txt`), "notes");
      sources.push(incoming);
    }
    for (const [run, incoming] of sources.entries()) {
      logged = "";
      const before = await readUserFiles(local);
      const sourceFiles = await readUserFiles(incoming);
      const sourceKinds = (await captureDirectorySnapshot(incoming, { exclude: [] })).entries;
      if (mode === "without a baseline") {
        const waiting = new Promise<never>((_resolve, reject) => { setTimeout(reject, 20_000, new Error("the restore waits for a named pipe")).unref(); });
        await Promise.race([mergeDirectoryWithBaseline({ baseline: await captureDirectorySnapshot(local), sourceDir: incoming, targetDir: local, checkRepositories: true, onRepositoryFilesLeftOut }), waiting]);
      } else {
        const source = await captureDirectorySnapshot(incoming, { exclude: [] });
        if (mode === "only changed files") {
          const changed = [...source.entries].filter(([name, entry]) => JSON.stringify(entry) !== JSON.stringify(baseline.entries.get(name))).map(([name]) => name);
          for (const [name, entry] of [...source.entries].reverse()) {
            if (changed.includes(name) || entry.kind === "dir" && changed.some((other) => other.startsWith(`${name}/`))) continue;
            await fs.rm(path.join(incoming, name), { recursive: true, force: true });
          }
        }
        const unchecked = path.join(work, "unchecked");
        if (run > 0) await copy(local, unchecked);
        const merge = { baseline, sourceDir: incoming, ...mode === "only changed files" ? { snapshots: { source } } : {} };
        await mergeDirectoryWithBaseline({ ...merge, targetDir: local, checkRepositories: true, onRepositoryFilesLeftOut }).catch(async (error: NodeJS.ErrnoException) => {
          const failure = run > 0 && await mergeDirectoryWithBaseline({ ...merge, targetDir: unchecked, checkRepositories: false }).then(() => null, (other: NodeJS.ErrnoException) => other);
          const isBlockedFolder = [error, failure].every((each) => each && ["EEXIST", "ENOTDIR"].includes(each.code ?? ""));
          if (!failure || !error.code || failure.code !== error.code && !isBlockedFolder) throw error;
          conflicts += 1;
          ended = true;
        });
        await fs.rm(unchecked, { recursive: true, force: true });
      }
      const found = await findMarkers(local);
      if (!ended && !await isPresent(path.join(local, `notes-${step}-${run}.txt`))) found.push("a missing ordinary file");
      if (!ended) found.push(...findLostFiles({ baseline: baselineFiles, before, source: sourceFiles, after: await readUserFiles(local), sourceKinds, message: logged, first: run === 0 }));
      if (found.length > 0) throw new Error(`restore ${step}.${run}: ${found.join("; ")}`);
      if (ended) break;
    }
  }
  await fs.rm(work, { recursive: true, force: true });
  return { allGitChanges, conflicts };
}

describe("random sequences of restores", () => {
  it.each(MODES)(`never put an unknown setting or hook into effect according to Git, and lose no user file (%s, ${SEQUENCES} sequences)`, async (mode) => {
    const failures: string[] = [];
    let allGitChanges = 0, conflicts = 0;
    const waiting = Array.from({ length: SEQUENCES }, (_, index) => FIRST_SEED + index);
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let seed = waiting.pop(); seed !== undefined; seed = waiting.pop()) {
        await runSequence(seed, mode).then((result) => { allGitChanges += result.allGitChanges; conflicts += result.conflicts; }, (error: Error) => { failures.push(error.message); });
      }
    }));
    if (process.env.PAPERCLIP_RESTORE_REPORT) await fs.appendFile(process.env.PAPERCLIP_RESTORE_REPORT, `${mode}: ${SEQUENCES} sequences from seed ${FIRST_SEED}, ${failures.length} failed, on a disk that ${ignoresCase ? "ignores" : "tells apart"} upper and lower case, ${allGitChanges} left out all Git changes, ${conflicts} ended in an expected error\n${failures.map((text) => `${text}\n`).join("")}`);
    expect(failures.slice(0, 3)).toEqual([]);
  }, 60_000 + SEQUENCES * 3_000);
});
