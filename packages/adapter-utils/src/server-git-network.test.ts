import { execFile, execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { RECORD_LIMITS } from "./repository-records.js";
import { LEFT_SHALLOW_LOCK_MS, withServerGitNetwork } from "./server-git-network.js";

const run = promisify(execFile);
const TOKEN = "made-up-token";
const AUTHORIZATION = `Basic ${Buffer.from(`x:${TOKEN}`).toString("base64")}`;
const plainEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: "0" };
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", "-C", cwd, ...args], { env: plainEnv, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
const auth = { args: ["-c", "credential.helper=", "-c", "credential.helper=!f() { echo username=x; echo \"password=$MADE_UP\"; }; f"], env: { ...plainEnv, MADE_UP: TOKEN } };
const backend = path.join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");

let home: string;
let origin: string;
let repository: string;
let servers: http.Server[];
let sent: number;
let url: string;
let endRestriction: () => void;

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const serveGit: http.RequestListener = (request, response) => {
  if (request.headers.authorization !== AUTHORIZATION) {
    response.writeHead(401, { "WWW-Authenticate": "Basic realm=x" }).end();
    return;
  }
  const { pathname, search } = new URL(request.url!, "http://x");
  const child = spawn(backend, [], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: home, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: pathname, QUERY_STRING: search.slice(1), REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "", HTTP_CONTENT_ENCODING: String(request.headers["content-encoding"] ?? ""), GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""), REMOTE_USER: "x", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull } });
  request.pipe(child.stdin);
  let head: Buffer | null = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    sent += chunk.length;
    if (!head) return void response.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    const headers = head.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ") as [string, string]);
    const status = headers.find(([name]) => name === "Status");
    response.writeHead(status ? Number.parseInt(status[1], 10) : 200, Object.fromEntries(headers.filter(([name]) => name !== "Status")));
    response.write(head.subarray(end + 4));
    head = null;
  });
  child.stdout.on("end", () => response.end());
};

async function commit(folder: string, name: string) {
  await fs.writeFile(path.join(folder, name), `${name}\n${"x".repeat(200)}${Math.random()}`);
  await git(folder, "add", ".");
  await git(folder, "commit", "-qm", name);
}
async function prepare(format = "sha1", cloneArgs: string[] = []) {
  origin = path.join(home, "origin");
  await fs.mkdir(origin);
  await git(origin, "init", "-q", "-b", "main", `--object-format=${format}`);
  for (let index = 0; index < 30; index += 1) await commit(origin, `file-${index}`);
  await git(origin, "branch", "old");
  await git(origin, "tag", "v1");
  url = `${await listen(serveGit)}/origin/.git`;
  repository = path.join(home, "instances/default/projects/company-a/project/repo");
  await fs.mkdir(path.dirname(repository), { recursive: true });
  await run("git", [...auth.args, "clone", "-q", ...cloneArgs, url, repository], { env: auth.env });
}
const fetchArgs = ["fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*"];
const fetchAs = (args = fetchArgs, cwd = repository) => withServerGitNetwork({ args: [...auth.args, ...args], cwd, env: auth.env }, (prepared, env) => run("git", prepared, { cwd, env }));
const refsOf = (folder: string) => git(folder, "for-each-ref", "--format=%(refname) %(objectname) %(symref)");
const separateFolders = () => fs.readdir(path.join(home, "instances/default/repository-fetches"));

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-network-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  servers = [];
  sent = 0;
  endRestriction = setHostProcessRestriction(() => true);
});
afterEach(async () => {
  endRestriction();
  vi.unstubAllEnvs();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.rm(home, { recursive: true, force: true });
});

describe("network commands of the server", { timeout: 60_000 }, () => {
  it("get the same arguments and environment as before without a restriction", async () => {
    await prepare();
    endRestriction();
    expect(await withServerGitNetwork({ args: fetchArgs, cwd: repository, env: auth.env }, async (...given) => given)).toEqual([fetchArgs, auth.env]);
  });

  it.each([["sha1", []], ["sha256", []], ["sha1", ["--depth=3"]], ["sha1", ["--filter=blob:none"]]] as const)("change the same refs, tags and shallow data as an ordinary fetch, and send no more (%s %j)", async (format, cloneArgs) => {
    await prepare(format, [...cloneArgs]);
    const control = path.join(home, "control");
    await fs.cp(repository, control, { recursive: true });
    await commit(origin, "new");
    await git(origin, "tag", "v2");
    await git(origin, "tag", "-a", "v3", "-m", "three");
    await git(origin, "branch", "added/one");
    await git(origin, "branch", "-D", "old");
    sent = 0;
    await run("git", [...auth.args, ...fetchArgs], { cwd: control, env: auth.env });
    const ordinary = sent;
    sent = 0;
    await fetchAs();
    expect(await refsOf(repository)).toBe(await refsOf(control));
    expect(await fs.readFile(path.join(repository, ".git/shallow"), "utf8").catch(() => "")).toBe(await fs.readFile(path.join(control, ".git/shallow"), "utf8").catch(() => ""));
    expect(sent).toBeLessThan(ordinary * 1.1 + 200);
    expect(await git(repository, "fsck", "--connectivity-only")).toBe(await git(control, "fsck", "--connectivity-only"));
    expect(await git(repository, "show", "origin/main:file-1")).toContain("file-1");
    expect(await separateFolders()).toEqual([]);
  });

  it.each([
    ["the main checkout", "true", true], ["a worktree", "true", true], ["the main checkout", "false", false],
    ...["-1", "+1", "01", "0x1", "1k"].map((value): [string, string, boolean] => ["a worktree", value, true]), ["a worktree", "00", false],
  ])("use the remote that only %s names, with extensions.worktreeConfig=%s", async (where, isOn, isUsed) => {
    await prepare();
    let folder = repository;
    if (where === "a worktree") {
      folder = path.join(path.dirname(repository), "task");
      await git(repository, "worktree", "add", "-q", "--detach", folder);
    }
    await git(repository, "config", "extensions.worktreeConfig", "true");
    await git(folder, "config", "--worktree", "remote.own.url", url);
    await git(repository, "config", "--", "extensions.worktreeConfig", isOn);
    await commit(origin, "later");
    const head = await git(origin, "rev-parse", "HEAD");
    if (isUsed) {
      await fetchAs(["fetch", "own", "+refs/heads/*:refs/remotes/own/*"], folder);
      expect(await git(repository, "rev-parse", "refs/remotes/own/main")).toBe(head);
    } else {
      await expect(fetchAs(["fetch", "own", "+refs/heads/*:refs/remotes/own/*"], folder)).rejects.toThrow("own");
    }
    await fetchAs(fetchArgs, folder);
    expect(await git(repository, "rev-parse", "refs/remotes/origin/main")).toBe(head);
  });

  it("replace a branch by a folder of branches with the same name", async () => {
    await prepare();
    await git(origin, "branch", "-D", "old");
    await git(origin, "branch", "old/one");
    await fetchAs();
    expect(await refsOf(repository)).toContain("refs/remotes/origin/old/one");
  });

  it("work from a worktree and change the refs of its repository", async () => {
    await prepare();
    const tree = path.join(path.dirname(repository), "tree");
    await git(repository, "worktree", "add", "-q", tree);
    await commit(origin, "new");
    await fetchAs(fetchArgs, tree);
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
  });

  it.each([
    ["http.proxy", (other: string) => other],
    ["http.<url>.proxy", (other: string) => other],
    ["remote.origin.proxy", (other: string) => other],
    ["url.<other>.insteadOf", () => url],
    ["http.sslVerify", () => "false"],
    ["http.extraHeader", () => "X-Other: one"],
    ["http.cookieFile", () => path.join(home, "cookies")],
    ["include.path", () => path.join(home, "more")],
  ])("send the sign-in data only to the address of the repository, whatever a run left in %s", async (name, value) => {
    await prepare();
    const seen: string[] = [];
    const other = await listen((request, response) => {
      seen.push(`${request.url} ${request.headers.authorization ?? ""}`);
      response.writeHead(401, { "WWW-Authenticate": "Basic realm=x" }).end();
    });
    const headers: string[] = [];
    servers[0]!.prependListener("request", (request: http.IncomingMessage) => { headers.push(JSON.stringify(request.headers)); });
    await fs.writeFile(path.join(home, "cookies"), "127.0.0.1\tFALSE\t/\tFALSE\t0\tother\tone\n");
    await fs.writeFile(path.join(home, "more"), `[http]\n\tproxy = ${other}\n`);
    await git(repository, "config", name.replace("<url>", url).replace("<other>", `${other}/`), value(other));
    await commit(origin, "new");
    await fetchAs();
    expect(seen).toEqual([]);
    expect(headers.join("")).not.toMatch(/x-other|cookie/);
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
  });

  it("do not start a program of the repository for a fetch", async () => {
    await prepare();
    const marker = path.join(home, "started");
    for (const key of ["core.fsmonitor", "credential.helper", "core.askPass", "core.gitProxy", "core.alternateRefsCommand", "gc.recentObjectsHook"]) await git(repository, "config", key, `!touch '${marker}'`);
    await fs.mkdir(path.join(repository, ".git/hooks"), { recursive: true });
    await fs.writeFile(path.join(repository, ".git/hooks/reference-transaction"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    await commit(origin, "new");
    await fetchAs();
    expect(await fs.access(marker).then(() => true, () => false)).toBe(false);
  });

  it("delete no object, also with settings that make Git clean up after each fetch", async () => {
    await prepare();
    const lost = await git(repository, "commit-tree", "HEAD^{tree}", "-m", "not reachable");
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    await fs.utimes(path.join(repository, ".git/objects", lost.slice(0, 2), lost.slice(2)), old, old);
    for (const [key, value] of [["gc.auto", "1"], ["gc.autoPackLimit", "1"], ["gc.pruneExpire", "now"], ["gc.autoDetach", "false"]]) await git(repository, "config", key!, value!);
    await commit(origin, "new");
    await fetchAs();
    expect(await git(repository, "cat-file", "-t", lost)).toBe("commit");
  });

  it("change the shallow data twice at the same time", async () => {
    await prepare("sha1", ["--depth=3"]);
    await Promise.all([fetchAs(["fetch", "--depth=6", "origin", "main"]), fetchAs(["fetch", "--depth=9", "origin", "main"])]);
    const count = Number(await git(repository, "rev-list", "--count", "origin/main"));
    expect(count).toBeGreaterThanOrEqual(6);
    await git(repository, "fsck", "--connectivity-only");
    expect(await fs.access(path.join(repository, ".git/shallow.lock")).then(() => true, () => false)).toBe(false);
  });

  it.each(["the deeper one first", "the deeper one last"])("keep what the other one found when two end at the same time with another depth and another commit: %s", async (order) => {
    await prepare("sha1", ["--depth=3"]);
    const start = await git(repository, "rev-parse", "origin/main");
    const releases: Array<() => void> = [];
    const fetchAndHold = async (depth: number) => {
      const args = ["fetch", `--depth=${depth}`, "origin", "+refs/heads/main:refs/remotes/origin/main"];
      let fetched = () => {};
      const isFetched = new Promise<void>((resolve) => { fetched = resolve; });
      const released = new Promise<void>((resolve) => { releases.push(resolve); });
      const done = withServerGitNetwork({ args: [...auth.args, ...args], cwd: repository, env: auth.env }, async (prepared, env) => {
        await run("git", prepared, { cwd: repository, env });
        fetched();
        await released;
      });
      await isFetched;
      return { done, found: await git(origin, "rev-parse", "main") };
    };
    const earlier = await fetchAndHold(order === "the deeper one first" ? 5 : 9);
    await commit(origin, "later");
    const later = await fetchAndHold(order === "the deeper one first" ? 9 : 5);
    expect(new Set([start, earlier.found, later.found]).size).toBe(2);
    await git(repository, "update-ref", "refs/remotes/origin/main", start);
    releases[1]!();
    await later.done;
    releases[0]!();
    await earlier.done;
    expect(await git(repository, "rev-parse", "origin/main")).toBe(later.found);
    await git(repository, "fsck", "--connectivity-only");
    expect(Number(await git(repository, "rev-list", "--count", "origin/main"))).toBeGreaterThanOrEqual(5);
  });

  it("keep the newer commit also when the fetch that found the older one ends first, and ask for another try when the two do not follow each other", async () => {
    await prepare();
    const hold = async (change: () => Promise<unknown>) => await withServerGitNetwork({ args: [...auth.args, ...fetchArgs], cwd: repository, env: auth.env }, async (prepared, env) => {
      await run("git", prepared, { cwd: repository, env });
      await change();
    });
    await commit(origin, "older");
    const older = await git(origin, "rev-parse", "main");
    await commit(origin, "newer");
    const newer = await git(origin, "rev-parse", "main");
    await hold(async () => { await git(repository, "fetch", "-q", origin, "main"); await git(repository, "update-ref", "refs/remotes/origin/main", older); });
    expect(await git(repository, "rev-parse", "origin/main")).toBe(newer);
    await commit(origin, "newest");
    await git(repository, "checkout", "-q", "--detach", older);
    await commit(repository, "another direction");
    const other = await git(repository, "rev-parse", "HEAD");
    await expect(hold(() => git(repository, "update-ref", "refs/remotes/origin/main", other))).rejects.toMatchObject({ code: "workspace_repository_busy" });
    expect(await git(repository, "rev-parse", "origin/main")).toBe(other);
  });

  it("leave a usable repository when they stop after the shallow data and before the branches, and the next one completes it", async () => {
    await prepare("sha1", ["--depth=3"]);
    await commit(origin, "later");
    const before = await git(repository, "rev-parse", "origin/main");
    const lock = path.join(repository, ".git/packed-refs.lock");
    const refLock = path.join(repository, ".git/refs/remotes/origin/main.lock");
    for (const file of [lock, refLock]) await fs.writeFile(file, "");
    await expect(fetchAs(["fetch", "--depth=9", "origin", "main:refs/remotes/origin/main"])).rejects.toThrow();
    expect(await git(repository, "rev-parse", "origin/main")).toBe(before);
    await git(repository, "fsck", "--connectivity-only");
    for (const file of [lock, refLock]) await fs.rm(file);
    await fetchAs(["fetch", "--depth=9", "origin", "main:refs/remotes/origin/main"]);
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
    await git(repository, "fsck", "--connectivity-only");
  });

  it("can be tried again while another process changes the shallow data, and go on after one that stopped, because no fetch may take longer than 10 minutes", async () => {
    await prepare("sha1", ["--depth=3"]);
    const lock = path.join(repository, ".git/shallow.lock");
    await fs.writeFile(lock, "");
    await expect(fetchAs(["fetch", "--depth=6", "origin", "main"])).rejects.toMatchObject({ code: "workspace_repository_busy" });
    const old = new Date(Date.now() - LEFT_SHALLOW_LOCK_MS - 1_000);
    await fs.utimes(lock, old, old);
    await fetchAs(["fetch", "--depth=6", "origin", "main"]);
    expect(Number(await git(repository, "rev-list", "--count", "origin/main"))).toBeGreaterThanOrEqual(6);
  });

  it.each(["shallow data", "references"])("also work, without reading all of it, when a run left very much %s", async (what) => {
    await prepare("sha1", ["--depth=3"]);
    const file = path.join(repository, ".git", what === "references" ? "packed-refs" : "shallow");
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, what === "references" ? text + Array.from({ length: 330_000 }, (_, index) => `${text.match(/^[0-9a-f]{40}/m)![0]} refs/zz/${"x".repeat(40)}${String(index).padStart(8, "0")}\n`).join("") : text.repeat(Math.ceil(9 * 1024 * 1024 / text.length)));
    await commit(origin, "later");
    const read = vi.spyOn(fs, "readFile");
    await fetchAs();
    expect(read.mock.calls.filter(([name]) => name === file)).toEqual([]);
    read.mockRestore();
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
  });

  it.each(["the main folder", "a worktree", "a worktree during a rebase", "a worktree during a bisect"])("change nothing when they would move the branch that is checked out in %s", async (place) => {
    await prepare("sha1", ["--depth=3"]);
    let folder = repository;
    let branch = "main";
    if (place !== "the main folder") {
      [folder, branch] = [path.join(home, "instances/default/projects/company-a/project/worktree"), "old"];
      await git(repository, "fetch", "-q", "--depth=3", origin, "old:old");
      await git(repository, "worktree", "add", "-q", folder, "old");
    }
    if (place.endsWith("rebase")) {
      await commit(folder, "mine");
      await git(folder, "rebase", "--exec", "false", "HEAD~1").catch(() => {});
      expect(await git(folder, "branch", "--show-current")).toBe("");
    }
    if (place.endsWith("bisect")) {
      await git(folder, "bisect", "start");
      await git(folder, "checkout", "-q", "--detach");
    }
    await git(origin, "checkout", "-q", branch);
    await commit(origin, "later");
    await git(repository, "config", "remote.origin.fetch", `+refs/heads/${branch}:refs/heads/${branch}`);
    const look = async () => [await refsOf(repository), await git(folder, "status", "--porcelain"), await git(folder, "rev-parse", "HEAD"), await fs.readFile(path.join(folder, "file-1"), "utf8"), await fs.readFile(path.join(repository, ".git/shallow"), "utf8")];
    const before = await look();
    await expect(fetchAs(["fetch", "--depth=1", "origin"])).rejects.toMatchObject({ code: 128, stderr: expect.stringContaining("refusing to fetch into branch") });
    expect(await look()).toEqual(before);
    await git(repository, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    await fetchAs(["fetch", "origin"]);
    expect(await git(repository, "rev-parse", `origin/${branch}`)).toBe(await git(origin, "rev-parse", branch));
  });

  it("move a local branch that is not checked out, and do not delete one that is", async () => {
    await prepare();
    await git(repository, "branch", "old", "origin/old");
    await git(origin, "checkout", "-q", "old");
    await commit(origin, "later");
    await fetchAs(["fetch", "origin", "+refs/heads/old:refs/heads/old"]);
    expect(await git(repository, "rev-parse", "old")).toBe(await git(origin, "rev-parse", "old"));
    const before = await refsOf(repository);
    await git(origin, "branch", "-D", "main");
    await expect(fetchAs(["fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*"])).rejects.toMatchObject({ code: 128 });
    expect(await refsOf(repository)).toBe(before);
  });

  it.each([["below", false], ["over", true]])("also work when the references in the form reftable are %s the limit, and over it they are not listed", async (_name, isOver) => {
    await prepare();
    await fs.rm(path.join(repository, ".git/logs"), { recursive: true });
    await git(repository, "refs", "migrate", "--ref-format=reftable");
    await commit(origin, "later");
    const usual = RECORD_LIMITS.reftableBytes;
    if (isOver) RECORD_LIMITS.reftableBytes = 100;
    const folders: Array<string | undefined> = [];
    await withServerGitNetwork({ args: [...auth.args, "-C", repository, "fetch", "origin"], env: auth.env }, (args, env) => {
      folders.push(env?.GIT_DIR);
      return run("git", args, { env });
    }).finally(() => { RECORD_LIMITS.reftableBytes = usual; });
    expect(folders).toEqual([isOver ? undefined : expect.any(String)]);
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
  });

  it.each([["for a short time", 500, true], ["for longer", 30_000, false]])("wait for a branch that a Git command of another program holds %s", async (_name, heldMs, isDone) => {
    await prepare();
    const before = await git(repository, "rev-parse", "refs/remotes/origin/main");
    await commit(origin, "next");
    const next = await git(origin, "rev-parse", "main");
    const holder = spawn("git", ["-C", repository, "update-ref", "--stdin"], { env: plainEnv, stdio: ["pipe", "pipe", "inherit"] });
    const ended = new Promise((resolve) => holder.once("exit", resolve));
    holder.stdin.write(`start\nupdate refs/remotes/origin/main ${before}\nprepare\n`);
    await new Promise<void>((resolve) => holder.stdout.on("data", (chunk: Buffer) => { if (chunk.includes("prepare: ok")) resolve(); }));
    const fetching = fetchAs().then(() => null, (error: { code?: string }) => error.code);
    const release = setTimeout(() => holder.stdin.end("abort\n"), heldMs);
    expect(await fetching).toBe(isDone ? null : "workspace_repository_busy");
    clearTimeout(release);
    holder.stdin.end("abort\n");
    await ended;
    if (!isDone) await fetchAs();
    expect(await git(repository, "rev-parse", "refs/remotes/origin/main")).toBe(next);
  }, 60_000);

  it("work twice at the same time, and while the same branch changes", async () => {
    await prepare();
    await commit(origin, "new");
    await Promise.all([fetchAs(), fetchAs(), fetchAs()]);
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
    await commit(origin, "newer");
    await withServerGitNetwork({ args: [...auth.args, ...fetchArgs], cwd: repository, env: auth.env }, async (prepared, env) => {
      await run("git", prepared, { cwd: repository, env });
      await git(repository, "update-ref", "refs/remotes/origin/main", "main~1");
    });
    expect(await git(repository, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
  });

  it("change nothing when the fetch fails, and remove what a stopped fetch left behind after a day", async () => {
    await prepare();
    const before = await refsOf(repository);
    await expect(fetchAs(["fetch", "origin", "+refs/heads/missing:refs/remotes/origin/missing"])).rejects.toThrow("missing");
    expect([await refsOf(repository), await separateFolders()]).toEqual([before, []]);
    const left = path.join(home, "instances/default/repository-fetches/fetch-left");
    await fs.mkdir(left);
    await fetchAs();
    expect(await separateFolders()).toEqual(["fetch-left"]);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(left, old, old);
    await fetchAs();
    expect(await separateFolders()).toEqual([]);
  });

  it("read the default branch without changing the repository, and set it when asked", async () => {
    await prepare();
    const before = await refsOf(repository);
    expect((await fetchAs(["ls-remote", "--symref", "origin", "HEAD"])).stdout).toContain("ref: refs/heads/main\tHEAD");
    expect(await refsOf(repository)).toBe(before);
    await git(origin, "checkout", "-q", "old");
    await fetchAs(["remote", "set-head", "origin", "--auto"]);
    expect(await git(repository, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/old");
  });
});
