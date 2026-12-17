import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { withRepositoriesInUse } from "./repository-lock.js";
import { withRepositoryNotices, withServerGit } from "./server-git.js";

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

describe("Git commands of the server with a restriction", () => {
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
    ["another Git process holds its settings file", async () => fs.writeFile(path.join(repository, ".git/config.lock"), "")],
    ["the folder for saved copies cannot be used", async () => fs.writeFile(path.join(home, "instances/default/saved-repository-settings"), "a file")],
  ])("change nothing and can be tried again when %s", async (_name, block) => {
    await git(repository, "config", "unknown.setting", "1");
    const before = await settingsOf(repository);
    await fs.mkdir(path.join(home, "instances/default"), { recursive: true });
    await block();
    await expect(server(repository, "status")).rejects.toMatchObject({ code: "workspace_repository_busy" });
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
