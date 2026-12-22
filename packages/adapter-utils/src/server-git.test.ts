import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { withRepositoriesInUse, withRepositoryToItself } from "./repository-lock.js";
import { LEFT_SETTINGS_LOCK_MS, LINK_CHECK_LIMITS, findServerRepository, ifGitFails, setAgentCompanyLookup, tidyServerRepositories, withRepositoryNotices, withServerGit, withServerRepositoriesHeld } from "./server-git.js";
import { withServerGitNetwork } from "./server-git-network.js";

const run = promisify(execFile);
let home: string;
let company: string;
let repository: string;
let marker: string;
let messages: string[];
let endRestriction: () => void;

const plainEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-C", cwd, ...args], { env: plainEnv })).stdout.trim();
const server = (cwd: string, ...args: string[]) => withRepositoryNotices((message) => { messages.push(message); }, () => withServerGit({ args: ["-C", cwd, ...args] }, async (prepared, env) => (await run("git", prepared, { env })).stdout));
const has = (file: string) => fs.access(file).then(() => true, () => false);
const settingsOf = (cwd: string) => fs.readFile(path.join(cwd, ".git/config"), "utf8");
const program = () => `touch '${marker}'; cat`;

async function makeRepository(folder: string) {
  await fs.mkdir(folder, { recursive: true });
  await git(folder, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(folder, "a.txt"), "one\n");
  await git(folder, "add", ".");
  await git(folder, "commit", "-qm", "one");
}

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  company = path.join(home, "instances/default/projects/company-a");
  repository = path.join(company, "project/repo");
  marker = path.join(home, "started");
  messages = [];
  endRestriction = setHostProcessRestriction(() => true);
  await makeRepository(repository);
});
afterEach(async () => {
  endRestriction();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe("Git commands of the server without a restriction", () => {
  it("get the same arguments and environment as before, whatever the repository has", async () => {
    endRestriction();
    await git(repository, "config", "core.hooksPath", "hooks");
    await git(repository, "config", "unknown.setting", "1");
    const before = await settingsOf(repository);
    const env = { PATH: "x", GIT_SSH_COMMAND: "ssh -v" };
    const args = ["-C", repository, "status"];
    expect(await withServerGit({ args, env }, async (...given) => given)).toEqual([args, env]);
    expect(await withServerGit({ args }, async (...given) => given)).toEqual([args, undefined]);
    expect(await settingsOf(repository)).toBe(before);
  });
});

describe.each([
  ["of the server image", "paperclip", "default"], ["of the server image behind a link", "link", "default"], ["without an instance name", "paperclip", undefined], ["with another instance name", "paperclip", "vt-1-1"],
])("the folders %s", (_name, folder, instanceId) => {
  it("belong to Paperclip, so that its settings are cleaned and the command continues", async () => {
    await fs.mkdir(path.join(home, "paperclip"));
    await fs.symlink(path.join(home, "paperclip"), path.join(home, "link"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(home, folder));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", instanceId);
    const instance = path.join(home, folder, "instances", instanceId ?? "default");
    for (const place of ["projects/company-a/project-a/repo", "workspaces/agent-a", "projects/company-a/project-a/_default"]) {
      const cwd = path.join(instance, place);
      await makeRepository(cwd);
      await git(cwd, "config", "unknown.setting", "1");
      await server(cwd, "status");
      expect(await settingsOf(cwd)).not.toContain("unknown");
    }
    expect((await fs.readdir(instance)).sort()).toEqual(["locks", "projects", "saved-repository-settings", "workspaces"]);
  });
});

describe("Git commands of the server with a restriction", () => {
  it("do not change the settings of a repository inside Paperclip's folders through a folder outside", async () => {
    const outside = path.join(home, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, ".git"), `gitdir: ${repository}/.git\n`);
    await git(repository, "config", "unknown.setting", "1");
    await expect(server(outside, "status")).rejects.toMatchObject({ problem: "folder" });
    expect(await settingsOf(repository)).toContain("unknown");
  });

  it("write the settings although a stopped process left its lock file behind, which is old enough because Git writes settings within milliseconds", async () => {
    const lock = path.join(repository, ".git/config.lock");
    await fs.writeFile(lock, "");
    const old = new Date(Date.now() - LEFT_SETTINGS_LOCK_MS - 1_000);
    await fs.utimes(lock, old, old);
    await git(repository, "config", "--file", path.join(home, "other"), "a.b", "c");
    await fs.appendFile(path.join(repository, ".git/config"), "[unknown]\n\tsetting = 1\n");
    await server(repository, "status");
    expect(await settingsOf(repository)).not.toContain("unknown");
    expect((await fs.readdir(path.join(home, "instances/default/saved-repository-settings"))).filter((name) => name.startsWith("config.lock-"))).toHaveLength(1);
    expect((await fs.readdir(path.join(repository, ".git"))).filter((name) => name.includes(".lock"))).toEqual([]);
  });

  it.each([
    ["core.fsmonitor", ["status"]],
    ["filter.x.clean", ["add", "b.txt"]],
    ["filter.x.process", ["add", "b.txt"]],
    ["filter.lfs.clean", ["add", "b.txt"]],
    ["filter.x.smudge", ["checkout", "-f", "HEAD~1"]],
    ["diff.external", ["diff", "HEAD~1"]],
    ["diff.x.textconv", ["diff", "HEAD~1"]],
    ["diff.x.command", ["diff", "HEAD~1"]],
    ["core.sshCommand", ["ls-remote", "ssh://git@127.0.0.1:1/x"]],
    ["credential.helper", ["ls-remote", "http://127.0.0.1:1/x"]],
    ["core.askPass", ["ls-remote", "http://127.0.0.1:1/x"]],
    ["remote.origin.uploadpack", ["fetch", "origin"]],
    ["remote.origin.vcs", ["fetch", "origin"]],
    ["gpg.program", ["log", "--show-signature"]],
    ["core.pager", ["log"]],
    ["hook.x.command", ["checkout", "HEAD~1"]],
    ["hook.x=y.command", ["checkout", "HEAD~1"]],
  ])("do not start the program in %s", async (key, args) => {
    const other = path.join(home, "instances/default/projects/company-a/project/other");
    await makeRepository(other);
    await fs.writeFile(path.join(repository, ".gitattributes"), "*.txt filter=x diff=x merge=x\n");
    await fs.writeFile(path.join(repository, "a.txt"), "two\n");
    await git(repository, "add", ".");
    await git(repository, "commit", "-qm", "two");
    await git(repository, "remote", "add", "origin", other);
    if (key.startsWith("filter.lfs")) await fs.writeFile(path.join(repository, ".gitattributes"), "*.txt filter=lfs\n");
    await fs.writeFile(path.join(repository, "b.txt"), "new\n");
    await git(repository, "config", key, key.endsWith(".vcs") ? `ext::sh -c "touch '${marker}'"` : program());
    if (key.startsWith("hook.")) await git(repository, "config", key.replace(/command$/, "event"), "post-checkout");
    await server(repository, ...args).catch(() => {});
    expect(await has(marker)).toBe(false);
  });

  it.each(["sub", "a=b"])("do not start the update command of the submodule %s", async (name) => {
    const inner = path.join(company, "project/inner");
    await makeRepository(inner);
    await git(repository, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "--name", name, inner, "sub");
    await git(repository, "commit", "-qm", "sub");
    await git(path.join(repository, "sub"), "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "moved");
    await git(repository, "config", `submodule.${name}.update`, `!touch '${marker}'; :`);
    await server(repository, "submodule", "update").catch(() => {});
    expect(await has(marker)).toBe(false);
  });

  it.each(["credential.helper", "credential.http://127.0.0.1.helper"])("do not start the program in %s when a server asks for a password", async (key) => {
    const asked = createServer((_request, response) => { response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end(); });
    await new Promise<void>((resolve) => asked.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(asked.address() as { port: number }).port}`;
    await git(repository, "config", key.replace("127.0.0.1", address.slice("http://".length)), `!touch '${marker}'; :`);
    await run("git", ["-C", repository, "ls-remote", address], { env: { ...plainEnv, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" } }).catch(() => {});
    expect(await has(marker)).toBe(true);
    await fs.rm(marker);
    await expect(server(repository, "ls-remote", address)).rejects.toThrow(/terminal prompts disabled|Authentication failed|could not read Username/);
    expect(await has(marker)).toBe(false);
    await new Promise((resolve) => asked.close(resolve));
  });

  it.each(["arguments", "environment"])("keep the access that Paperclip gives in the %s, also when the repository has its own settings for it", async (where) => {
    const seen: Array<string | undefined> = [];
    const asked = createServer((request, response) => {
      seen.push(request.headers.authorization);
      response.writeHead(request.headers.authorization ? 404 : 401, { "www-authenticate": "Basic realm=x" }).end();
    });
    await new Promise<void>((resolve) => asked.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(asked.address() as { port: number }).port}`;
    const helper = "!printf 'username=made-up\\npassword=made-up\\n'";
    await git(repository, "config", "credential.helper", `!touch '${marker}'; :`);
    await git(repository, "config", `http.${address}.extraHeader`, "X-Other: 1");
    const given = [["credential.helper", ""], ["credential.helper", helper], ["core.abbrev", "12"]];
    const env = where === "arguments" ? plainEnv : { ...plainEnv, GIT_CONFIG_COUNT: String(given.length), ...Object.fromEntries(given.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])) };
    const args = [...where === "arguments" ? given.flatMap(([key, value]) => ["-c", `${key}=${value}`]) : [], "-C", repository, "ls-remote", address];
    await withServerGit({ args, env }, async (prepared, environment) => await run("git", prepared, { env: environment })).catch(() => {});
    expect(seen.at(-1)).toBe(`Basic ${Buffer.from("made-up:made-up").toString("base64")}`);
    expect(await has(marker)).toBe(false);
    await new Promise((resolve) => asked.close(resolve));
  });

  it("do not start a program that a remote address names", async () => {
    await git(repository, "remote", "add", "origin", `ext::sh -c touch% ${marker}`);
    await git(repository, "config", "protocol.ext.allow", "always");
    await expect(server(repository, "fetch", "origin")).rejects.toThrow("not allowed");
    expect(await has(marker)).toBe(false);
  });

  it.each(["a path", "a file address"])("do not read a folder on the server because the repository has %s as its remote address", async (kind) => {
    const other = path.join(home, "instances/default/projects/company-b/project/repo");
    await makeRepository(other);
    await git(other, "commit", "-q", "--allow-empty", "-m", "theirs");
    const theirs = await git(other, "rev-parse", "HEAD");
    const address = kind === "a path" ? other : `file://${other}`;
    await git(repository, "remote", "add", "origin", address);
    await git(repository, "config", "protocol.file.allow", "always");
    const network = (...args: string[]) => withServerGitNetwork({ args: ["-C", repository, ...args] }, (prepared, env) => run("git", prepared, { env }));
    await expect(server(repository, "fetch", "origin")).rejects.toThrow("'file' not allowed");
    await expect(network("fetch", "origin")).rejects.toThrow("'file' not allowed");
    await expect(network("ls-remote", "--symref", "origin", "HEAD")).rejects.toThrow("'file' not allowed");
    await expect(network("remote", "set-head", "origin", "--auto")).rejects.toThrow("'file' not allowed");
    await git(repository, "config", "extensions.partialClone", "origin");
    await git(repository, "config", "core.repositoryformatversion", "1");
    await git(repository, "config", "remote.origin.promisor", "true");
    await expect(server(repository, "cat-file", "-p", theirs)).rejects.toThrow();
    const bundle = path.join(home, "some.bundle");
    const own = await git(repository, "rev-parse", "HEAD");
    await git(other, "bundle", "create", "-q", bundle, "main");
    await server(repository, "fetch", "--no-tags", bundle, "main:refs/heads/from-bundle");
    expect(await server(repository, "rev-parse", "from-bundle")).toBe(`${theirs}\n`);
    await git(repository, "update-ref", "-d", "refs/heads/from-bundle");
    const copy = path.join(company, "project/copy");
    await server(repository, "clone", "-q", "--no-hardlinks", "--", repository, copy);
    expect(await git(copy, "rev-parse", "HEAD")).toBe(own);
  });

  it("give the access for the project's address to no other server that the repository names", async () => {
    const seen: string[] = [];
    const asked = createServer((request, response) => {
      seen.push(JSON.stringify(request.headers));
      response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end();
    });
    await new Promise<void>((resolve) => asked.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(asked.address() as { port: number }).port}`;
    await git(repository, "remote", "add", "origin", `${address}/repo.git`);
    const helper = "!printf 'username=made-up\\npassword=made-up-token\\n'";
    const args = ["-c", "credential.helper=", "-c", `credential.https://github.com.helper=${helper}`, "-C", repository, "fetch", "origin"];
    const env = { ...plainEnv, GIT_TERMINAL_PROMPT: "0", GH_TOKEN: "made-up-token" };
    await withServerGitNetwork({ args, env }, (prepared, environment) => run("git", prepared, { env: environment })).catch(() => {});
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join("")).not.toMatch(/authorization|made-up/);
    await new Promise((resolve) => asked.close(resolve));
  });

  it("do not clean up in the background after the command has ended", async () => {
    await git(repository, "config", "gc.auto", "1");
    await git(repository, "config", "gc.autoDetach", "true");
    const trace = path.join(home, "trace");
    await withServerGit({ args: ["-C", repository, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "two"], env: { ...plainEnv, GIT_TRACE: trace } }, (prepared, env) => run("git", prepared, { env }));
    expect(await fs.readFile(trace, "utf8")).not.toMatch(/ (gc|repack|prune|pack-objects) /);
  });

  it("do not run hooks, also not from a folder that the repository names", async () => {
    for (const folder of [path.join(repository, ".git/hooks"), path.join(repository, "hooks")]) {
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
    await server(repository, "checkout", "-b", "one");
    await git(repository, "config", "core.hooksPath", "hooks");
    await server(repository, "checkout", "-b", "two");
    expect(await has(marker)).toBe(false);
    expect(await settingsOf(repository)).toContain("hooksPath = hooks");
  });

  it("do not start a merge program of the repository, and merge as text", async () => {
    await fs.writeFile(path.join(repository, ".gitattributes"), "*.txt merge=x\n");
    await fs.writeFile(path.join(repository, "a.txt"), "1\n2\n3\n4\n5\n6\n7\n");
    await git(repository, "add", ".");
    await git(repository, "commit", "-qm", "base");
    await git(repository, "branch", "other");
    await fs.writeFile(path.join(repository, "a.txt"), "one\n2\n3\n4\n5\n6\n7\n");
    await git(repository, "commit", "-qam", "ours");
    await git(repository, "checkout", "-q", "other");
    await fs.writeFile(path.join(repository, "a.txt"), "1\n2\n3\n4\n5\n6\nseven\n");
    await git(repository, "commit", "-qam", "theirs");
    await git(repository, "config", "merge.x.driver", `touch '${marker}'`);
    const tree = (await server(repository, "merge-tree", "--write-tree", "main", "other")).trim();
    expect(await git(repository, "show", `${tree}:a.txt`)).toBe("one\n2\n3\n4\n5\n6\nseven");
    expect(await has(marker)).toBe(false);
  });

  it("remove a setting they do not know, keep the others, and name it without its middle part or value", async () => {
    await git(repository, "config", "user.name", "Somebody");
    await git(repository, "config", "remote.origin.url", "https://example.com/a.git");
    await git(repository, "config", "branch.main.remote", "origin");
    await git(repository, "config", "url.https://secret-part@example.org/.insteadOf", "https://example.com/");
    await git(repository, "config", "unknown.setting", "secret-value");
    const before = await settingsOf(repository);
    await server(repository, "status");
    const names = await git(repository, "config", "--local", "--list", "--name-only");
    expect(names.split("\n").filter((name) => !name.startsWith("core."))).toEqual(["user.name", "remote.origin.url", "branch.main.remote"]);
    expect(messages).toEqual(["[paperclip] Paperclip does not use these Git settings from the task's repository and removed them from its own copy: url.<…>.insteadof, unknown.setting.\n"]);
    const folder = path.join(home, "instances/default/saved-repository-settings");
    const saved = path.join(folder, createHash("sha256").update(path.join(repository, ".git/config")).digest("hex"));
    expect(await fs.readFile(saved, "utf8")).toBe(before);
    expect([(await fs.stat(folder)).mode & 0o777, (await fs.stat(saved)).mode & 0o777]).toEqual([0o700, 0o600]);
    await git(repository, "config", "unknown.other", "2");
    await server(repository, "status");
    expect([await fs.readFile(saved, "utf8"), (await fs.readdir(folder)).length, messages.length]).toEqual([before, 1, 2]);
  });

  it("leave the file as it is when an override is enough", async () => {
    await git(repository, "config", "http.proxy", "http://127.0.0.1:1");
    await git(repository, "config", "http.https://example.com/.sslVerify", "false");
    await git(repository, "config", "http.https://example.com/.extraHeader", "X: y");
    const before = await settingsOf(repository);
    const listed = await server(repository, "config", "--get-urlmatch", "http", "https://example.com/a");
    expect(listed.split("\n").filter(Boolean).sort()).toEqual(["http.extraheader ", "http.proxy ", "http.sslverify true"]);
    expect([await settingsOf(repository), messages]).toEqual([before, []]);
  });

  it("remove includes, and do not use what the included file sets", async () => {
    await fs.writeFile(path.join(repository, ".git/more"), `[core]\n\tfsmonitor = ${JSON.stringify(program())}\n[unknown]\n\tkey = 1\n`);
    await git(repository, "config", "include.path", "more");
    await git(repository, "config", "includeIf.gitdir:/.path", "more");
    await server(repository, "status");
    expect([await has(marker), await git(repository, "config", "--local", "--get-regexp", "^(include|unknown)").catch(() => "none")]).toEqual([false, "none"]);
  });

  it("use the settings of a worktree, its repository and checked-out submodules", async () => {
    const worktree = path.join(company, "project/tree");
    const inner = path.join(home, "inner");
    await makeRepository(inner);
    await git(repository, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
    await git(repository, "commit", "-qm", "sub");
    await git(repository, "worktree", "add", "-q", worktree);
    await git(path.join(repository, "sub"), "config", "core.fsmonitor", program());
    await git(path.join(repository, "sub"), "config", "unknown.setting", "1");
    await server(repository, "status");
    expect([await has(marker), messages.join("")]).toEqual([false, expect.stringContaining("unknown.setting")]);
    await git(repository, "config", "extensions.worktreeConfig", "true");
    await git(worktree, "config", "--worktree", "unknown.other", "1");
    await git(worktree, "config", "--worktree", "core.fsmonitor", program());
    await server(worktree, "status");
    expect([await has(marker), messages.at(-1)]).toEqual([false, expect.stringContaining("unknown.other")]);
    expect(await git(path.join(repository, "sub"), "rev-parse", "--show-toplevel")).toBe(path.join(repository, "sub"));
  });

  it("clean one repository once when two of its worktrees are used at the same time", async () => {
    const trees = ["one", "two", "three"].map((name) => path.join(company, "project", name));
    for (const tree of trees) await git(repository, "worktree", "add", "-q", tree);
    await git(repository, "config", "unknown.setting", "1");
    await Promise.all(trees.flatMap((tree) => [server(tree, "status"), server(tree, "rev-parse", "HEAD")]));
    expect(messages).toHaveLength(1);
    expect(await git(repository, "fsck")).toBe("");
  });

  it.each([
    ["another Git process holds its settings file", "workspace_repository_busy", async () => fs.writeFile(path.join(repository, ".git/config.lock"), "")],
    ["the folder for saved copies cannot be used", "workspace_repository_not_writable", async () => fs.writeFile(path.join(home, "instances/default/saved-repository-settings"), "a file")],
  ])("change nothing and can be tried again when %s", async (_name, code, block) => {
    await git(repository, "config", "unknown.setting", "1");
    const before = await settingsOf(repository);
    await fs.mkdir(path.join(home, "instances/default"), { recursive: true });
    await block();
    await expect(server(repository, "status")).rejects.toMatchObject({ code });
    expect(await settingsOf(repository)).toBe(before);
    await fs.rm(path.join(repository, ".git/config.lock"), { force: true });
    await fs.rm(path.join(home, "instances/default/saved-repository-settings"), { recursive: true, force: true });
    expect(await server(repository, "status", "--porcelain")).toBe("");
  }, 15_000);

  it("stop with a clear error when Git cannot read the settings", async () => {
    await fs.writeFile(path.join(repository, ".git/config"), "[core\nbroken");
    await expect(server(repository, "status")).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
  });

  it.each(["instances/default/projects/company-b/other", "elsewhere"])("do not follow a .git file to %s", async (place) => {
    const other = path.join(home, place);
    await makeRepository(other);
    const folder = path.join(company, "project/linked");
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, ".git"), `gitdir: ${other}/.git\n`);
    await expect(server(folder, "status")).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
  });

  it.each([
    ["core.repositoryformatversion", "7", "1"], ["extensions.objectformat", "made-up", "sha1"], ["extensions.refstorage", "made-up", "files"], ["extensions.madeupformat", "true", null],
  ])("say that the format is too new for %s = %s, also after another repository with a known value was used", async (key, value, known) => {
    await git(repository, "config", "core.repositoryformatversion", "1");
    if (known) await git(repository, "config", key, known);
    await server(repository, "status");
    await git(repository, "config", key, value);
    await expect(server(repository, "status")).rejects.toMatchObject({ problem: "format" });
  });

  const countPacks = async (folder: string) => (await fs.readdir(path.join(folder, ".git/objects/pack"))).filter((name) => name.endsWith(".pack")).length;
  const makePacks = async (folder: string) => {
    await git(folder, "config", "gc.auto", "0");
    for (let index = 0; index < 52; index += 1) {
      await fs.writeFile(path.join(folder, "many.txt"), `${index}\n`);
      await git(folder, "add", "many.txt");
      await git(folder, "commit", "-qm", String(index));
      await git(folder, "repack", "-dq");
    }
  };

  it("do not pack files for a restore inside another one while a repair has the repository to itself", async () => {
    await makePacks(repository);
    const before = await countPacks(repository);
    await withServerRepositoriesHeld([repository], () => withServerRepositoriesHeld([repository], async () => {}));
    const { commonFolder } = (await findServerRepository(repository))!;
    await withRepositoryToItself(commonFolder, async () => {
      const atStart = await countPacks(repository);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await countPacks(repository)).toBe(atStart);
      expect(await fs.readdir(path.join(repository, ".git"))).not.toContain("gc.pid");
    });
    await tidyServerRepositories([repository]);
    expect(before).toBeGreaterThan(50);
    expect(await countPacks(repository)).toBeLessThan(5);
  }, 60_000);

  it("pack many files in the background without losing a commit that no branch uses", async () => {
    const tree = await git(repository, "rev-parse", "HEAD^{tree}");
    const unused = await git(repository, "commit-tree", "-m", "unused", tree);
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    await fs.utimes(path.join(repository, ".git/objects", unused.slice(0, 2), unused.slice(2)), old, old);
    await makePacks(repository);
    const count = () => countPacks(repository);
    expect(await count()).toBeGreaterThan(50);
    await tidyServerRepositories([repository]);
    expect(await count()).toBeLessThan(5);
    expect(await git(repository, "cat-file", "-t", unused)).toBe("commit");
    expect(await git(repository, "rev-list", "--count", "HEAD")).toBe("53");
  }, 60_000);

  it("wait for a lock file that is old but still changes", async () => {
    const lock = path.join(repository, ".git/config.lock");
    await fs.writeFile(lock, "");
    await fs.appendFile(path.join(repository, ".git/config"), "[unknown]\n\tsetting = 1\n");
    const old = (seconds: number) => new Date(Date.now() - LEFT_SETTINGS_LOCK_MS - seconds * 1_000);
    await fs.utimes(lock, old(1), old(1));
    const changing = setTimeout(() => { void fs.utimes(lock, old(2), old(2)); }, 800);
    await expect(server(repository, "status")).rejects.toMatchObject({ code: "workspace_repository_busy" });
    clearTimeout(changing);
    expect(await has(lock)).toBe(true);
  }, 15_000);

  it("do not follow a submodule to the Git folder of another company", async () => {
    const other = path.join(home, "instances/default/projects/company-b/project/repo");
    await makeRepository(other);
    await git(repository, "-c", "protocol.file.allow=always", "submodule", "add", "-q", other, "sub");
    await fs.writeFile(path.join(repository, "sub/.git"), `gitdir: ${other}/.git\n`);
    await expect(server(repository, "status")).rejects.toMatchObject({ problem: "folder" });
  });

  it("do not look for a repository above the folder that was checked", async () => {
    await git(repository, "config", "core.fsmonitor", program());
    const folder = path.join(repository, "inner");
    await fs.mkdir(path.join(folder, ".git/objects"), { recursive: true });
    await fs.writeFile(path.join(folder, ".git/HEAD"), "not a repository\n");
    await server(folder, "status").catch(() => {});
    expect(await has(marker)).toBe(false);
  });

  it("do not clean while the same operation already uses the repository", async () => {
    await git(repository, "config", "unknown.setting", "1");
    await expect(withRepositoriesInUse([path.join(repository, ".git")], () => server(repository, "status"))).rejects.toMatchObject({ code: "workspace_repository_busy" });
    await server(repository, "status");
    expect(messages).toHaveLength(1);
  });

  it("keep Git LFS files as they are when its program is missing or not used", async () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 5\n`;
    await fs.writeFile(path.join(repository, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await fs.writeFile(path.join(repository, "x.bin"), pointer);
    await git(repository, "add", ".");
    await git(repository, "commit", "-qm", "lfs");
    for (const [key, value] of [["clean", "git-lfs clean -- %f"], ["smudge", "git-lfs smudge -- %f"], ["process", "git-lfs filter-process"], ["required", "true"]]) await git(repository, "config", `filter.lfs.${key}`, value!);
    const tree = path.join(company, "project/tree");
    await server(repository, "worktree", "add", "-q", tree, "-b", "lfs");
    expect([await fs.readFile(path.join(tree, "x.bin"), "utf8"), await server(tree, "status", "--porcelain"), messages]).toEqual([pointer, "", []]);
  });
});

describe("a repository that a command reaches from a task", () => {
  let other: string;
  const stateOf = async (folder: string) => {
    const found: Record<string, string> = {};
    for (const entry of await fs.readdir(folder, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      const stats = await fs.lstat(file);
      if (stats.isFile()) found[path.relative(folder, file)] = `${stats.ino} ${stats.mtimeMs} ${createHash("sha256").update(await fs.readFile(file)).digest("hex")}`;
    }
    return found;
  };
  const addSubmodule = async (name: string) => await git(repository, "update-index", "--add", "--cacheinfo", `160000,${await git(repository, "rev-parse", "HEAD")},${name}`);
  const linkFolder = async (from: string, to: string) => {
    await fs.rm(from, { recursive: true, force: true });
    await fs.symlink(to, from);
  };
  const nameWorkingFolder = async (folder: string) => {
    await fs.rm(path.join(folder, ".git"), { recursive: true, force: true });
    await fs.writeFile(path.join(folder, ".git"), `gitdir: ${repository}/.git\n`);
    await git(repository, "config", "core.worktree", folder);
  };
  const ways: Array<[way: string, reach: () => Promise<string | void>, atOther: "stops" | "leaves it out"]> = [
    ["a submodule that is a link", async () => {
      await addSubmodule("sub");
      await linkFolder(path.join(repository, "sub"), other);
    }, "stops"],
    ["a submodule behind a linked folder", async () => {
      await addSubmodule("deep/repo");
      await linkFolder(path.join(repository, "deep"), path.dirname(other));
    }, "stops"],
    ["a submodule with a path that leads out of the task", async () => {
      const outside = path.relative(repository, other);
      const inside = "x".repeat(outside.length);
      await addSubmodule(inside);
      const index = path.join(repository, ".git/index");
      const bytes = Buffer.from((await fs.readFile(index)).toString("latin1").replace(inside, outside), "latin1").subarray(0, -20);
      await fs.writeFile(index, Buffer.concat([bytes, createHash("sha1").update(bytes).digest()]));
    }, "stops"],
    ["the .git file of a submodule", async () => {
      await addSubmodule("sub");
      await fs.mkdir(path.join(repository, "sub"));
      await fs.writeFile(path.join(repository, "sub/.git"), `gitdir: ${other}/.git\n`);
    }, "stops"],
    ["the .git file of the task", async () => {
      await fs.rm(path.join(repository, ".git"), { recursive: true });
      await fs.writeFile(path.join(repository, ".git"), `gitdir: ${other}/.git\n`);
    }, "stops"],
    ["a linked .git folder", () => linkFolder(path.join(repository, ".git"), path.join(other, ".git")), "stops"],
    ["a linked folder in the .git folder", async () => {
      await fs.cp(path.join(repository, ".git/objects"), path.join(other, ".git/objects"), { recursive: true });
      await linkFolder(path.join(repository, ".git/objects"), path.join(other, ".git/objects"));
    }, "stops"],
    ...["objects/aa", "refs/heads/team", "logs/refs/heads/team", "objects/pack/made.pack", "logs/HEAD", "index", "packed-refs", "reftable", "added-later"].map((name): [string, () => Promise<void>, "stops"] => [`a link at .git/${name}`, async () => {
      const target = path.join(other, ".git", name);
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (!/\.|index|packed|HEAD/.test(name)) await fs.mkdir(target, { recursive: true });
      else if (name === "packed-refs") await git(other, "pack-refs", "--all");
      else if (name.endsWith(".pack")) await fs.writeFile(target, "");
      await fs.mkdir(path.dirname(path.join(repository, ".git", name)), { recursive: true });
      await linkFolder(path.join(repository, ".git", name), target);
    }, "stops"]),
    ...["added-later", "hooks", "objects/aa"].map((name): [string, () => Promise<void>, "stops"] => [`a link in the folder that .git/${name} links to`, async () => {
      const between = path.join(company, "project/between");
      await fs.mkdir(path.join(between, "inner"), { recursive: true });
      await linkFolder(path.join(between, "inner/back"), between);
      await linkFolder(path.join(between, "inner/place"), path.join(other, ".git/refs"));
      await linkFolder(path.join(repository, ".git", name), between);
    }, "stops"]),
    ...["refs/heads/objects/ab/team", `objects/ab/${"c".repeat(38)}`].map((name): [string, () => Promise<void>, "stops"] => [`a link at .git/${name}`, async () => {
      await fs.mkdir(path.dirname(path.join(repository, ".git", name)), { recursive: true });
      await linkFolder(path.join(repository, ".git", name), path.join(other, ".git/refs/heads/main"));
    }, "stops"]),
    ["a link in borrowed objects", async () => {
      const store = path.join(company, "project/store/objects");
      await fs.mkdir(path.join(store, "pack"), { recursive: true });
      await linkFolder(path.join(store, "pack/made.pack"), path.join(other, ".git/HEAD"));
      await fs.writeFile(path.join(repository, ".git/objects/info/alternates"), `${store}\n`);
    }, "stops"],
    ["a link to a new file in the .git folder", () => linkFolder(path.join(repository, ".git/ORIG_HEAD"), path.join(other, ".git/ORIG_HEAD")), "stops"],
    ["a task folder that is a link", () => linkFolder(repository, other), "stops"],
    ["a folder in a linked task folder", async () => {
      await fs.mkdir(path.join(other, "folder"));
      await linkFolder(repository, other);
      return path.join(repository, "folder");
    }, "stops"],
    ["borrowed objects", () => fs.writeFile(path.join(repository, ".git/objects/info/alternates"), `${other}/.git/objects\n`), "stops"],
    ["a worktree", async () => {
      const tree = path.join(company, "project/tree");
      await git(other, "worktree", "add", "-q", tree);
      return tree;
    }, "stops"],
    ["the working folder in a setting", () => git(repository, "config", "core.worktree", other).then(() => {}), "leaves it out"],
    ["a working folder in a setting that leads back to the repository", () => nameWorkingFolder(other), "leaves it out"],
    ["an included file in a setting", () => git(repository, "config", "include.path", path.join(other, ".git/config")).then(() => {}), "leaves it out"],
    ["the address in a setting", () => git(repository, "config", "remote.origin.url", other).then(() => {}), "leaves it out"],
  ];

  it("work when the list of borrowed object folders names a file, and then borrow nothing", async () => {
    const file = path.join(company, "project/file");
    await fs.writeFile(file, "made up\n");
    await fs.writeFile(path.join(repository, ".git/objects/info/alternates"), `${file}\n${file}/inner\n`);
    expect(await server(repository, "rev-parse", "HEAD")).toBe(`${await git(repository, "rev-parse", "HEAD")}\n`);
    expect(messages).toEqual([]);
  });

  it.each([
    ["ENOENT", "opendir", null], ["EMFILE", "opendir", "workspace_repository_busy"], ["EACCES", "opendir", "workspace_repository_not_writable"], ["EIO", "lstat", "workspace_repository_not_writable"],
  ] as const)("a file error during the checks (%s from %s) never looks like a Git command that failed", async (code, name, expected) => {
    const original = fs[name] as (...args: unknown[]) => Promise<unknown>;
    let isRaised = false;
    vi.spyOn(fs, name).mockImplementation((async (file: string, ...rest: unknown[]) => {
      if (isRaised || !String(file).endsWith(".git/logs")) return await original(file, ...rest);
      isRaised = true;
      throw Object.assign(new Error(`${code}: made up`), { code, syscall: name });
    }) as never);
    const outcome = await server(repository, "rev-parse", "HEAD").then(() => null, ifGitFails(() => "the fallback value")).catch((error: { code: string }) => error.code);
    vi.restoreAllMocks();
    expect(isRaised).toBe(true);
    expect(outcome).toBe(expected);
  });

  describe.each([true, false])("a fallback value (restricted: %s)", (isRestricted) => {
    const start = (command: string, args: string[], options: object = {}) => withServerGit({ args: ["-C", repository, ...args], cwd: repository, ...options },
      async (prepared, env) => (await run(command, prepared, { env, cwd: repository, ...options })).stdout);
    const raise = (code: string) => withServerGit({ args: ["-C", repository, "rev-parse", "HEAD"], cwd: repository },
      async () => { throw Object.assign(new Error(`spawn git ${code}`), { code, syscall: "spawn git" }); });
    const slow = ["-c", "alias.wait=!sleep 20", "wait"];
    const stopped = async (signal: NodeJS.Signals) => await withServerGit({ args: ["-C", repository, "status"], cwd: repository }, async () => await run("sh", ["-c", `kill -${signal.slice(3)} $$`]));
    const cases: Array<[string, () => Promise<unknown>, string]> = [
      ["a branch that does not exist", () => start("git", ["rev-parse", "--verify", "-q", "refs/heads/none"]), "fallback"],
      ["a folder that does not exist", () => start("git", ["status"], { cwd: path.join(home, "none") }), "fallback"],
      ["a timeout", () => start("git", slow, { timeout: 300, killSignal: "SIGKILL" }), "workspace_repository_busy"],
      ["SIGKILL", () => stopped("SIGKILL"), "workspace_repository_busy"],
      ["SIGTERM", () => stopped("SIGTERM"), "workspace_repository_busy"],
      ["too many open files at the start", () => raise("EMFILE"), "workspace_repository_busy"],
      ["no free process at the start", () => raise("EAGAIN"), "workspace_repository_busy"],
      ["a server without Git", () => raise("ENOENT"), isRestricted ? "workspace_repository_busy" : "fallback"],
      ["too much output", () => start("git", ["rev-parse", "HEAD"], { maxBuffer: 5 }), "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"],
      ["a cancelled command", () => start("git", slow, { signal: AbortSignal.timeout(300) }), "ABORT_ERR"],
    ];

    it.each(cases)("%s", async (_name, work, expected) => {
      endRestriction();
      endRestriction = setHostProcessRestriction(() => isRestricted);
      expect(await work().then(() => "done", ifGitFails(() => "fallback")).catch((error: { code: string }) => error.code)).toBe(expected);
    });
  });

  it("a file error while reading the .git file of a worktree stops the command", async () => {
    const worktree = path.join(repository, "worktree");
    await git(repository, "worktree", "add", "-q", "-b", "task", worktree);
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation((async (file: string, ...rest: never[]) => {
      if (String(file) === path.join(worktree, ".git")) throw Object.assign(new Error("EMFILE: made up"), { code: "EMFILE", syscall: "open" });
      return await open(file, ...rest);
    }) as never);
    const outcome = await server(worktree, "rev-parse", "HEAD").then(() => "done", (error: { code: string }) => error.code);
    vi.restoreAllMocks();
    expect(outcome).toBe("workspace_repository_busy");
  });

  it.each(ways.flatMap(([way, reach, atOther]) => [["the same company", "company-a"], ["another company", "company-b"]].map(([whose, owner]) => ({ way, reach, atOther, whose: whose!, owner: owner! }))))(
    "through $way is used for $whose only if it belongs to the company of the task", async ({ way, reach, atOther, owner }) => {
      other = path.join(home, "instances/default/projects", owner, "other/repo");
      await makeRepository(other);
      const start = await reach() ?? repository;
      const status = () => withServerGit({ args: ["-C", start, "status", "--porcelain"] }, async (prepared, env) => (await run("git", prepared, { env })).stdout, { waitMs: 300 });
      if (owner === "company-a") {
        const isRefusedByGit = way === "a submodule that is a link";
        expect(isRefusedByGit ? ["done", "number"] : ["done"]).toContain(await status().then(() => "done", (error: { code?: unknown }) => typeof error.code));
        return;
      }
      await git(other, "config", "unknown.setting", "1");
      const before = await stateOf(other);
      const outcome = await withRepositoryToItself(path.join(other, ".git"), () => status().then(() => "leaves it out", (error: { code?: string }) => error.code));
      expect(outcome, way).toBe(atOther === "stops" ? "workspace_repository_unreadable" : "leaves it out");
      expect(await stateOf(other)).toEqual(before);
    });

  it("uses a working folder only if it belongs to the same company", async () => {
    for (const [folder, isUsed] of [["instances/default/projects/company-a/files", true], ["instances/default/projects/company-b/files", false], ["files", false]] as const) {
      const place = path.join(home, folder);
      await fs.mkdir(place, { recursive: true });
      await fs.writeFile(path.join(place, "made.txt"), "made up\n");
      await nameWorkingFolder(place);
      const before = await stateOf(place);
      expect((await server(repository, "status", "--porcelain")).includes("made.txt"), folder).toBe(isUsed);
      await server(repository, "checkout", "--force", "HEAD");
      if (!isUsed) expect(await stateOf(place)).toEqual(before);
      expect((await settingsOf(repository)).includes("worktree = "), folder).toBe(isUsed);
      await git(repository, "config", "core.worktree", repository);
    }
  });

  it("keeps the working folder of a repository outside Paperclip's folders", async () => {
    const [outside, files] = [path.join(home, "outside"), path.join(home, "outside-files")];
    await makeRepository(outside);
    await fs.mkdir(files);
    await fs.writeFile(path.join(files, "made.txt"), "made up\n");
    await fs.writeFile(path.join(files, ".git"), `gitdir: ${outside}/.git\n`);
    await git(outside, "config", "core.worktree", files);
    expect(await server(outside, "status", "--porcelain")).toContain("made.txt");
    expect(await settingsOf(outside)).toContain("worktree = ");
  });

  it("is stopped by a link that was added after an earlier check", async () => {
    const folder = path.join(repository, ".git/refs/heads/team");
    await fs.mkdir(folder);
    await fs.utimes(folder, new Date(0), new Date(0));
    expect(await server(repository, "status", "--porcelain")).toBe("");
    await fs.symlink(path.join(home, "instances/default/projects/company-b/made"), path.join(folder, "added"));
    await expect(server(repository, "status")).rejects.toThrow("has a link that leads outside");
  });

  it("is checked with at most 32 open folders at a time", async () => {
    for (let count = 0; count < 300; count += 1) await fs.mkdir(path.join(repository, ".git/refs/heads", `team-${count}`));
    const opendir = fs.opendir;
    let [open, most] = [0, 0];
    const spy = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      most = Math.max(most, open += 1);
      const folder = await opendir(...args);
      return (async function* () { try { yield* folder; } finally { open -= 1; } })() as unknown as Awaited<ReturnType<typeof opendir>>;
    });
    await server(repository, "status").finally(() => spy.mockRestore());
    expect(most).toBe(32);
  });

  it("is used with 1,000,000 entries in its Git folder, and is not used above the limit", async () => {
    const opendir = fs.opendir;
    const plainEntry = { name: "entry", isSymbolicLink: () => false, isDirectory: () => false };
    await fs.mkdir(path.join(repository, ".git/logs"), { recursive: true });
    const spy = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      if (args[0] !== path.join(repository, ".git/logs")) return await opendir(...args);
      return (function* () { for (let count = 0; count < 1_000_000; count += 1) yield plainEntry; })() as unknown as Awaited<ReturnType<typeof opendir>>;
    });
    const usual = { ...LINK_CHECK_LIMITS };
    try {
      expect(await server(repository, "status", "--porcelain")).toBe("");
      LINK_CHECK_LIMITS.entries = 900_000;
      await expect(server(repository, "status")).rejects.toThrow("too many entries to check");
    } finally {
      Object.assign(LINK_CHECK_LIMITS, usual);
      spy.mockRestore();
    }
  }, 30_000);

  it("has one limit for all its folders together, because they are read at the same time", async () => {
    const opendir = fs.opendir.bind(fs);
    let read = 0;
    const large = Array.from({ length: 20 }, (_, index) => path.join(repository, `.git/made-${index}`));
    for (const folder of large) await fs.mkdir(folder);
    const spy = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      if (!large.includes(String(args[0]))) return await opendir(...args);
      return (async function* () { for (let count = 0; count < 900; count += 1) { read += 1; yield { name: `${count}`, isSymbolicLink: () => false, isDirectory: () => false }; } })() as unknown as Awaited<ReturnType<typeof opendir>>;
    });
    const usual = { ...LINK_CHECK_LIMITS };
    LINK_CHECK_LIMITS.entries = 1_000;
    try {
      await expect(server(repository, "status")).rejects.toThrow("too many entries to check");
      expect(read).toBeLessThan(1_100);
    } finally {
      Object.assign(LINK_CHECK_LIMITS, usual);
      spy.mockRestore();
    }
  });

  it("is used with the settings of 20,000 branches", async () => {
    const branches = Array.from({ length: 20_000 }, (_, count) => `[branch "team/some-long-name-of-a-branch-${count}"]\n\tremote = origin\n\tmerge = refs/heads/team/some-long-name-of-a-branch-${count}\n`).join("");
    await fs.appendFile(path.join(repository, ".git/config"), branches);
    expect(await server(repository, "status", "--porcelain")).toBe("");
  });

  it.each([["the same company", "company-a", ""], ["another company", "company-b", "?? made.log\n"]])("is the only place whose files a setting can name (%s)", async (_whose, owner, expected) => {
    const patterns = path.join(home, "instances/default/projects", owner, "other/patterns");
    await fs.mkdir(path.dirname(patterns), { recursive: true });
    await fs.writeFile(patterns, "*.log\n");
    await fs.writeFile(path.join(repository, "made.log"), "");
    await git(repository, "config", "core.excludesFile", patterns);
    expect(await server(repository, "status", "--porcelain")).toBe(expected);
    expect(messages).toEqual([]);
  });

  it("is checked again when its folder changes while the command waits for it", async () => {
    other = path.join(home, "instances/default/projects/company-b/other/repo");
    await makeRepository(other);
    await git(repository, "config", "unknown.setting", "1");
    await git(other, "config", "unknown.setting", "1");
    const before = await stateOf(other);
    let status: Promise<unknown> = Promise.resolve();
    await withRepositoryToItself(path.join(repository, ".git"), async () => {
      status = server(repository, "status").catch((error: { code?: string }) => error.code);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await linkFolder(path.join(repository, ".git"), path.join(other, ".git"));
    });
    expect(await status).toBe("workspace_repository_unreadable");
    expect(await stateOf(other)).toEqual(before);
  });
});

it.each([["of the same company", "company-a"], ["of another company", "company-b"]])("a worktree in the folder of an agent %s uses the repository only when the company is the same", async (_name, company) => {
  const end = setAgentCompanyLookup(async (agentId) => agentId === "agent-1" ? company : null);
  const worktree = path.join(home, "instances/default/workspaces/agent-1/task");
  await fs.mkdir(path.dirname(worktree), { recursive: true });
  await git(repository, "worktree", "add", "-q", "-b", "task", worktree);
  const status = server(worktree, "status", "--porcelain");
  if (company === "company-a") expect(await status).toBe("");
  else await expect(status).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
  end();
});
