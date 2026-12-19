import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as gitSync from "./git-workspace-sync.js";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { withServerGit } from "./server-git.js";
import { RepositoryBusyError, withRepositoriesInUse, withRepositoryToItself } from "./repository-lock.js";
import { prepareSandboxManagedRuntime, type SandboxManagedRuntimeClient, type SandboxSyncOperation } from "./sandbox-managed-runtime.js";
import { restoreWorkspaceFromSshExecution } from "./ssh.js";
import * as restoreMerge from "./workspace-restore-merge.js";

const run = promisify(execFile);
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-C", cwd, ...args], { env: gitEnv })).stdout.trim();
const NESTED = ".paperclip-repositories/backend";
const FOLDERS = [NESTED, ""];
const SECOND_FILE = "z-later.txt";

let home: string;
let local: string;
let remote: string;
let before: string;
let messages: string[];
let endRestriction: () => void;

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "restore-after-failure-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  local = path.join(home, "instances/default/projects/company-a/project/repo");
  remote = path.join(home, "sandbox");
  before = path.join(home, "before");
  messages = [];
  endRestriction = setHostProcessRestriction(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  endRestriction();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

function makeClient(): SandboxManagedRuntimeClient {
  const client: SandboxManagedRuntimeClient = {
    makeDir: async (folder) => { await fs.mkdir(folder, { recursive: true }); },
    writeFile: async (file, bytes) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, Buffer.from(bytes)); },
    readFile: async (file) => await fs.readFile(file),
    listFiles: async () => [],
    remove: async (file) => { await fs.rm(file, { recursive: true, force: true }); },
    run: async (command) => { await run("sh", ["-c", command], { maxBuffer: 32 * 1024 * 1024, env: gitEnv }); },
  };
  const sync = async (operations: SandboxSyncOperation[]) => {
    for (const operation of operations) {
      for (const file of operation.files) {
        const left = (file.kind === "directory" && "exclude" in file ? file.exclude ?? [] : []).map((entry) => entry.replace(/^\*\//, ""));
        await fs.mkdir(path.dirname(file.targetPath), { recursive: true });
        await fs.cp(file.sourcePath, file.targetPath, { recursive: true, verbatimSymlinks: true, filter: (source) => {
          const relative = path.relative(file.sourcePath, source);
          return !left.some((entry) => relative === entry || relative.startsWith(`${entry}/`) || path.basename(source) === entry);
        } });
      }
      for (const command of operation.postUploadCommands ?? []) await client.run(command.command, { timeoutMs: 30_000 });
    }
    return { operations: operations.map(({ operationId }) => ({ operationId, filesTransferred: 0, bytesTransferred: 0 })) };
  };
  return Object.assign(client, { syncIn: sync, syncOut: sync });
}

async function listFiles(folder: string, relative = ""): Promise<string[]> {
  const lines: string[] = [];
  for (const name of (await fs.readdir(path.join(folder, relative))).sort()) {
    if (name === ".git") continue;
    const at = path.join(relative, name);
    const stats = await fs.lstat(path.join(folder, at));
    const mode = (stats.mode & 0o777).toString(8);
    if (stats.isSymbolicLink()) lines.push(`${at} link ${await fs.readlink(path.join(folder, at))}`);
    else if (stats.isDirectory()) lines.push(`${at} folder ${mode}`, ...await listFiles(folder, at));
    else lines.push(`${at} file ${mode} ${await fs.readFile(path.join(folder, at), "utf8")}`);
  }
  return lines;
}

async function describeWorkspace() {
  const repositories = [];
  for (const folder of FOLDERS) {
    const cwd = path.join(local, folder);
    repositories.push({
      folder, branch: await git(cwd, "branch", "--show-current"), refs: await git(cwd, "for-each-ref"), index: await git(cwd, "ls-files", "--stage"),
      changes: await git(cwd, "status", "--porcelain=v1", "--untracked-files=all"), log: await git(cwd, "log", "--format=%H %s"),
      settings: await fs.readFile(path.join(cwd, ".git/config"), "utf8"), problems: await git(cwd, "fsck", "--connectivity-only", "--no-dangling"),
    });
  }
  return { files: await listFiles(local), repositories };
}

async function keepManifests(value: unknown, folder: string): Promise<void> {
  if (!value || typeof value !== "object") return;
  const entry = value as { filePath?: unknown };
  if (typeof entry.filePath === "string") {
    await fs.mkdir(folder, { recursive: true });
    const kept = path.join(folder, path.relative("/", entry.filePath).replaceAll("/", "-"));
    await fs.copyFile(entry.filePath, kept);
    entry.filePath = kept;
  }
  for (const child of Object.values(value)) await keepManifests(child, folder);
}

async function prepareRun(mode: "sparse" | "full") {
  for (const folder of [...FOLDERS].reverse()) {
    const cwd = path.join(local, folder);
    await fs.mkdir(path.join(cwd, "src"), { recursive: true });
    await git(cwd, "init", "-q", "-b", "main");
    for (const name of ["a.txt", "gone.txt", "edited.txt", "script.sh", SECOND_FILE, "src/deep.txt"]) await fs.writeFile(path.join(cwd, name), `${name}\n`);
    await fs.symlink("a.txt", path.join(cwd, "link"));
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "base");
    await fs.writeFile(path.join(cwd, "edited.txt"), "edited before the run\n");
    await fs.writeFile(path.join(cwd, "untracked.txt"), "untracked before the run\n");
  }
  await fs.writeFile(path.join(local, ".git/info/exclude"), ".paperclip-repositories/\n");
  const client = makeClient();
  const input = {
    spec: { transport: "sandbox" as const, provider: "test", sandboxId: "sandbox-1", remoteCwd: remote, timeoutMs: 30_000, apiKey: null },
    client, adapterKey: "test", workspaceLocalDir: local, workspaceCheckpoint: mode === "sparse",
    onProgress: (message: string) => { messages.push(message); },
  };
  const first = await prepareSandboxManagedRuntime(input);
  for (const folder of FOLDERS) {
    const cwd = path.join(remote, folder);
    await fs.writeFile(path.join(cwd, "a.txt"), "committed in the run\n");
    await fs.chmod(path.join(cwd, "script.sh"), 0o755);
    await fs.rm(path.join(cwd, "gone.txt"));
    await git(cwd, "add", "a.txt", "script.sh", "gone.txt");
    await git(cwd, "commit", "-qm", "from the run");
    await fs.writeFile(path.join(cwd, "src/deep.txt"), "not committed in the run\n");
    await fs.writeFile(path.join(cwd, "new.txt"), "new in the run\n");
    await fs.writeFile(path.join(cwd, SECOND_FILE), "later in the run\n");
    await fs.rm(path.join(cwd, "link"));
    await fs.symlink("src/deep.txt", path.join(cwd, "link"));
  }
  const { baseline, gitSnapshot } = first.workspaceSyncSnapshot!;
  const saved = { baseline: restoreMerge.serializeDirectorySnapshot(baseline), gitSnapshot: JSON.parse(JSON.stringify(gitSnapshot)) };
  await keepManifests(saved, path.join(home, "manifests"));
  const attempt = async (workspaceRestoreRetryDelaysMs = [0, 0]) => {
    const runtime = await prepareSandboxManagedRuntime({ ...input, workspaceRestoreRetryDelaysMs, workspaceInboundMode: "adopt_remote", workspaceBaseline: restoreMerge.parseDirectorySnapshot(saved.baseline)!, workspaceGitSnapshot: saved.gitSnapshot });
    await runtime.restoreWorkspace();
  };
  const copy = (from: string, to: string) => fs.cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  await copy(local, before);
  await attempt();
  const expected = await describeWorkspace();
  for (const folder of FOLDERS) {
    const at = (line: string) => folder ? `${folder}/${line}` : line;
    expect(expected.files).toEqual(expect.arrayContaining([
      "a.txt file 644 committed in the run\n", "script.sh file 755 script.sh\n", "src/deep.txt file 644 not committed in the run\n", "new.txt file 644 new in the run\n",
      `${SECOND_FILE} file 644 later in the run\n`, "edited.txt file 644 edited before the run\n", "untracked.txt file 644 untracked before the run\n", "link link src/deep.txt",
    ].map(at)));
    expect(expected.files).not.toContain(at("gone.txt file 644 gone.txt\n"));
  }
  expect(expected.repositories.map(({ branch, log }) => [branch, log.split("\n").length])).toEqual([["main", 2], ["main", 2]]);
  await fs.rm(local, { recursive: true });
  await copy(before, local);
  messages = [];
  return { attempt, expected };
}

const commonFolder = (folder: string) => path.join(local, folder, ".git");
async function expectLocksAreFree() {
  for (const folder of FOLDERS) await withRepositoryToItself(commonFolder(folder), async () => {}, { waitMs: 0 });
}

const PLACES = ["after a nested repository", "after the Git import", "after the branch move", "in the middle of writing files"] as const;
const CAUSES = {
  "a write error": () => Object.assign(new Error("i/o error"), { code: "EIO" }),
  "a lock that is not free": () => new RepositoryBusyError(20_000),
};

function stopAt(place: typeof PLACES[number], folder: string, failure: Error) {
  const target = path.join(local, folder);
  if (place === "after a nested repository") {
    const merge = restoreMerge.mergeDirectoryWithBaseline;
    return vi.spyOn(restoreMerge, "mergeDirectoryWithBaseline").mockImplementation(async (input) => {
      if (input.targetDir === local) throw failure;
      return await merge(input);
    });
  }
  if (place === "in the middle of writing files") {
    const copyFile = fs.copyFile.bind(fs);
    return vi.spyOn(fs, "copyFile").mockImplementation(async (source, destination, mode) => {
      if (path.basename(String(source)) === SECOND_FILE && String(destination).startsWith(path.join(target, path.sep)) && path.relative(target, String(destination)).split(path.sep)[0] !== ".paperclip-repositories") throw failure;
      return await copyFile(source, destination, mode);
    });
  }
  const integrate = gitSync.integrateImportedGitHead;
  return vi.spyOn(gitSync, "integrateImportedGitHead").mockImplementation(async (input) => {
    if (input.localDir !== target) return await integrate(input);
    if (place === "after the branch move") await integrate(input);
    throw failure;
  });
}

describe.each(["full", "sparse"] as const)("a second attempt of a %s restore gives the same workspace as one attempt", (mode) => {
  const cases = PLACES.flatMap((place) => [
    [place, "the workspace", "a write error", ""] as const,
    ...mode === "full" ? [[place, "the workspace", "a lock that is not free", ""] as const] : [],
    ...mode === "full" && place !== "after a nested repository" ? [[place, NESTED, "a write error", NESTED] as const] : [],
  ]);
  it.each(cases)("after a stop %s in %s because of %s", async (place, _name, cause, folder) => {
    const { attempt, expected } = await prepareRun(mode);
    const failure = CAUSES[cause]();
    const stop = stopAt(place, folder, failure);
    await expect(attempt()).rejects.toBe(failure);
    expect(stop).toHaveBeenCalled();
    stop.mockRestore();
    await expectLocksAreFree();
    await attempt();
    expect(await describeWorkspace()).toEqual(expected);
    await expectLocksAreFree();
  }, 60_000);

  it.runIf(mode === "full").each(FOLDERS.map((folder) => [folder || "the workspace", folder] as const))("after settings of %s that could not be cleaned, with nothing written before", async (_name, folder) => {
    const { attempt } = await prepareRun(mode);
    for (const each of FOLDERS) await git(path.join(local, each), "config", "core.made-up", "1");
    const untouched = await describeWorkspace();
    await fs.writeFile(path.join(commonFolder(folder), "config.lock"), "");
    await expect(attempt([])).rejects.toMatchObject({ code: "workspace_repository_busy" });
    const stopped = await describeWorkspace();
    expect({ ...stopped, repositories: stopped.repositories.map(({ settings: _settings, ...rest }) => rest) })
      .toEqual({ ...untouched, repositories: untouched.repositories.map(({ settings: _settings, ...rest }) => rest) });
    await fs.rm(path.join(commonFolder(folder), "config.lock"));
    await expectLocksAreFree();
    await attempt();
    for (const each of FOLDERS) {
      expect(await git(path.join(local, each), "log", "-1", "--format=%s")).toBe("from the run");
      expect(await fs.readFile(path.join(commonFolder(each), "config"), "utf8")).not.toContain("made-up");
    }
    expect(messages.join("")).toContain("core.made-up");
  }, 60_000);
});

it("waits for another operation on one of the repositories before it writes, and says so in the run log", async () => {
  const { attempt, expected } = await prepareRun("full");
  await git(path.join(local, NESTED), "config", "core.made-up", "1");
  let end = () => {};
  const other = withRepositoriesInUse([commonFolder(NESTED)], () => new Promise<void>((resolve) => { end = resolve; }));
  const restored = attempt();
  await vi.waitFor(() => expect(messages.join("")).toContain("Waiting for another operation"), { timeout: 15_000 });
  for (const folder of FOLDERS) expect(await git(path.join(local, folder), "log", "-1", "--format=%s")).toBe("base");
  end();
  await other;
  await restored;
  expect((await describeWorkspace()).files).toEqual(expected.files);
}, 60_000);

it("cleans the repositories before an SSH restore starts", async () => {
  await fs.mkdir(path.join(local, NESTED), { recursive: true });
  for (const folder of FOLDERS) {
    await git(path.join(local, folder), "init", "-q", "-b", "main");
    await git(path.join(local, folder), "commit", "-q", "--allow-empty", "-m", "base");
    await git(path.join(local, folder), "config", "core.made-up", "1");
  }
  const restore = () => restoreWorkspaceFromSshExecution({
    spec: { host: "127.0.0.1", port: 1, username: "nobody", remoteCwd: remote, remoteWorkspacePath: remote, privateKey: null, knownHosts: null, strictHostKeyChecking: false },
    localDir: local, baselineSnapshot: { exclude: [".paperclip-repositories"], entries: new Map() }, restoreGitHistory: true,
    repositories: [{ path: NESTED, baselineSnapshot: { exclude: [], entries: new Map() } }], onProgress: (message) => { messages.push(message); },
  });
  await fs.writeFile(path.join(commonFolder(NESTED), "config.lock"), "");
  await expect(restore()).rejects.toMatchObject({ code: "workspace_repository_busy" });
  await fs.rm(path.join(commonFolder(NESTED), "config.lock"));
  await expect(restore()).rejects.not.toMatchObject({ code: "workspace_repository_busy" });
  for (const folder of FOLDERS) expect(await fs.readFile(path.join(commonFolder(folder), "config"), "utf8")).not.toContain("made-up");
  expect(messages.join("")).toContain("core.made-up");
  await expectLocksAreFree();
}, 60_000);

describe("a run with Git LFS files", () => {
  const LFS_SETTINGS = [["clean", "git-lfs clean -- %f"], ["smudge", "git-lfs smudge -- %f"], ["process", "git-lfs filter-process"], ["required", "true"]] as const;
  const hasLfs = spawnSync("git-lfs", ["version"]).status === 0;
  const pointer = (content: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(content).digest("hex")}\nsize ${content.length}\n`;
  const stored = new Map<string, string>();
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") return response.end(stored.get(request.url!.slice(1)));
    let body = "";
    for await (const part of request) body += part;
    const objects = (JSON.parse(body) as { objects: { oid: string; size: number }[] }).objects.map(({ oid, size }) => stored.has(oid)
      ? { oid, size, actions: { download: { href: `${address()}/${oid}` } } }
      : { oid, size, error: { code: 404, message: "Object does not exist" } });
    response.setHeader("content-type", "application/vnd.git-lfs+json");
    response.end(JSON.stringify({ transfer: "basic", objects }));
  });
  const address = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  beforeAll(() => new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); }));
  afterAll(() => new Promise((resolve) => { server.close(resolve); }));
  const dated = (day: string) => ({ ...gitEnv, GIT_AUTHOR_DATE: `2026-01-0${day}T00:00:00Z`, GIT_COMMITTER_DATE: `2026-01-0${day}T00:00:00Z` });
  const commit = (folder: string, message: string, day: string) => run("git", ["-C", folder, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", message], { env: dated(day) });
  const stateOf = async () => ({ files: await listFiles(local), log: await git(local, "log", "--format=%H %s"), index: await git(local, "ls-files", "--stage"), changes: await git(local, "status", "--porcelain") });

  async function prepareWith(input: { isRestricted: boolean; isInstalled?: boolean; hasObject?: boolean; hasSettings?: boolean }) {
    endRestriction();
    endRestriction = setHostProcessRestriction(() => input.isRestricted);
    const system = path.join(path.dirname(local), "system-settings");
    await fs.mkdir(path.dirname(system), { recursive: true });
    await fs.writeFile(system, input.isInstalled ? `[filter "lfs"]\n${LFS_SETTINGS.map(([key, value]) => `${key} = ${value}\n`).join("")}` : "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
    vi.stubEnv("GIT_CONFIG_SYSTEM", system);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", undefined);
    for (const folder of [local, remote]) await fs.rm(folder, { recursive: true, force: true });
    await fs.mkdir(local, { recursive: true });
    await git(local, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(local, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    for (const name of ["kept.bin", "changed.bin", "committed.bin"]) await fs.writeFile(path.join(local, name), pointer("one"));
    await git(local, "add", ".");
    await commit(local, "base", "1");
    await git(local, "remote", "add", "origin", `${address()}/project.git`);
    stored.clear();
    if (input.hasObject) stored.set(createHash("sha256").update("one").digest("hex"), "one");
    if (input.hasSettings) for (const [key, value] of LFS_SETTINGS) await git(local, "config", `filter.lfs.${key}`, value);
    return await prepareSandboxManagedRuntime({
      spec: { transport: "sandbox", provider: "test", sandboxId: "sandbox-1", remoteCwd: remote, timeoutMs: 30_000, apiKey: null },
      client: makeClient(), adapterKey: "test", workspaceLocalDir: local, workspaceRestoreRetryDelaysMs: [0, 0],
    });
  }

  async function runWith(input: Parameters<typeof prepareWith>[0]) {
    const prepared = await prepareWith(input);
    const inSandbox = await listFiles(remote);
    await fs.writeFile(path.join(remote, "committed.bin"), pointer("four"));
    await git(remote, "add", "committed.bin");
    await commit(remote, "from the run", "2");
    await fs.writeFile(path.join(remote, "changed.bin"), "the file itself\n");
    await prepared.restoreWorkspace();
    for (const [key] of LFS_SETTINGS) await git(local, "config", "--unset-all", `filter.lfs.${key}`).catch(() => {});
    return { inSandbox, ...await stateOf() };
  }

  it.each([
    ["no LFS program", false, false], ["LFS settings in the repository", false, true], ["an LFS program on the server", true, false], ["both", true, true],
  ])("gives the same files and commits as on a server without an LFS program, with %s, whether the file is there or missing", async (_name, isInstalled, hasSettings) => {
    const expected = await runWith({ isRestricted: false });
    expect(expected.log.split("\n")).toHaveLength(2);
    expect(expected.changes).toContain("changed.bin");
    for (const hasObject of [false, true]) expect(await runWith({ isRestricted: true, isInstalled, hasSettings, hasObject })).toEqual(expected);
  }, 60_000);

  it.skipIf(!hasLfs)("still uses the LFS program of a server without the restriction, and a file missing at the start stops the start before anything changes", async () => {
    await prepareWith({ isRestricted: false, isInstalled: true, hasObject: true });
    expect(await listFiles(remote)).toContainEqual(expect.stringMatching(/^kept\.bin file \d+ one$/));
    await expect(prepareWith({ isRestricted: false, isInstalled: true })).rejects.toThrow("smudge filter lfs failed");
    expect(await fs.readFile(path.join(local, "kept.bin"), "utf8")).toBe(pointer("one"));
    expect(await git(local, "log", "--format=%s")).toBe("base");
  }, 60_000);

  it.skipIf(!hasLfs)("loses no work on a server without the restriction when a file of the run is missing during the restore", async () => {
    const prepared = await prepareWith({ isRestricted: false, isInstalled: true, hasObject: true });
    await fs.writeFile(path.join(remote, "committed.bin"), pointer("four"));
    await git(remote, "add", "committed.bin");
    await commit(remote, "from the run", "2");
    await fs.writeFile(path.join(remote, "changed.bin"), "the file itself\n");
    await prepared.restoreWorkspace();
    expect((await git(local, "log", "--format=%s")).split("\n")).toEqual(["from the run", "base"]);
    expect(await fs.readFile(path.join(local, "committed.bin"), "utf8")).toBe(pointer("four"));
    expect(await fs.readFile(path.join(local, "changed.bin"), "utf8")).toBe("the file itself\n");
    expect(await fs.readFile(path.join(local, "kept.bin"), "utf8")).toBe("one");
  }, 60_000);
});

it("a restore never shows another Git command a setting that the server does not use", async () => {
  const { attempt } = await prepareRun("full");
  for (const folder of FOLDERS) {
    const cwd = path.join(remote, folder);
    for (const [key, value] of [["unknown.setting", "left-by-the-run"], ["core.hooksPath", "left-by-the-run"], ["url.https://left-by-the-run/.insteadOf", "https://example.com/"], ["filter.x.clean", "left-by-the-run"]]) await git(cwd, "config", key!, value!);
  }
  const added = path.join(remote, ".paperclip-repositories/added");
  await fs.mkdir(added);
  await git(added, "init", "-q", "-b", "main");
  await git(added, "config", "core.hooksPath", "left-by-the-run");
  await fs.writeFile(path.join(added, "a.txt"), "a\n");
  const seen = new Map<string, string>();
  const look = async () => {
    for (const folder of [...FOLDERS, ".paperclip-repositories/added"]) {
      for (const name of ["config", "config.worktree"]) {
        const file = path.join(local, folder, ".git", name);
        const text = await fs.readFile(file, "utf8").catch(() => null);
        if (text !== null) seen.set(`${file}\n${text}`, file);
      }
    }
  };
  for (const name of ["rename", "copyFile", "link", "mkdir", "rm"] as const) {
    const original = (fs[name] as (...args: unknown[]) => Promise<unknown>).bind(fs);
    vi.spyOn(fs, name as "rename").mockImplementation((async (...args: unknown[]) => {
      const result = await original(...args);
      await look();
      return result;
    }) as never);
  }
  await attempt();
  await look();
  vi.restoreAllMocks();
  expect(await fs.readFile(path.join(local, ".paperclip-repositories/added/a.txt"), "utf8")).toBe("a\n");
  expect(seen.size).toBeGreaterThan(1);
  const check = path.join(home, "instances/default/projects/company-a/project/check");
  await fs.mkdir(check);
  await git(check, "init", "-q");
  for (const [entry, file] of seen) {
    const text = entry.slice(file.length + 1);
    await fs.writeFile(path.join(check, ".git/config"), text);
    const { args } = await withServerGit({ args: ["-C", check, "rev-parse", "--git-dir"] }, async (given) => ({ args: given }));
    expect(await fs.readFile(path.join(check, ".git/config"), "utf8"), file).toBe(text);
    expect(args.join("\n"), file).not.toContain("left-by-the-run");
    expect(text, file).not.toContain("left-by-the-run");
  }
}, 60_000);
