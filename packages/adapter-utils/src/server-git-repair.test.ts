import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { setAgentCompanyLookup, withRepositoryNotices, withServerGit } from "./server-git.js";
import { RECORD_LIMITS } from "./repository-records.js";
import { prepareServerRepository, type ServerRepositorySource } from "./server-git-repair.js";

const run = promisify(execFile);
let home: string;
let origin: string;
let project: string;
let messages: string[];
let endRestriction: () => void;

const plainEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-C", cwd, ...args], { env: plainEnv })).stdout.trim();
const server = async (cwd: string, ...args: string[]) => (await withServerGit({ args: ["-C", cwd, ...args] }, (prepared, env) => run("git", prepared, { env }))).stdout.trim();
const instance = () => path.join(home, "instances/default");
const replaced = () => path.join(instance(), "replaced-repositories");
const prepare = (cwd: string, more: Partial<ServerRepositorySource> = {}) =>
  withRepositoryNotices((message) => { messages.push(message); }, () => prepareServerRepository({ cwd, repoUrl: origin, ...more }));
const commit = async (cwd: string, name: string, text = `${name}\n`) => {
  await fs.writeFile(path.join(cwd, name), text);
  await git(cwd, "add", name);
  await git(cwd, "commit", "-qm", name);
  return await git(cwd, "rev-parse", "HEAD");
};
const oldFolders = async () => (await fs.readdir(replaced()).catch(() => [])).map((name) => path.join(replaced(), name, "old"));
const filesOf = async (cwd: string) => {
  const found: Record<string, string> = {};
  for (const name of (await fs.readdir(cwd)).sort()) if ((await fs.lstat(path.join(cwd, name))).isFile() && name !== ".git") found[name] = await fs.readFile(path.join(cwd, name), "utf8");
  return found;
};

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-repair-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  messages = [];
  endRestriction = setHostProcessRestriction(() => true);
  origin = path.join(home, "origin");
  await fs.mkdir(origin);
  await git(origin, "init", "-q", "-b", "main");
  await commit(origin, "a.txt");
  project = path.join(instance(), "projects/company-a/project/repo");
  await fs.mkdir(path.dirname(project), { recursive: true });
  await run("git", ["clone", "-q", origin, project], { env: plainEnv });
});
afterEach(async () => {
  endRestriction();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe("a repository whose settings Git cannot read", () => {
  it("gets new settings, and keeps its files, branches, commits and index", async () => {
    const local = await commit(project, "b.txt");
    await git(project, "branch", "other");
    await fs.writeFile(path.join(project, "c.txt"), "new\n");
    await git(project, "add", "c.txt");
    const before = { files: await filesOf(project), status: await git(project, "status", "--porcelain") };
    await fs.writeFile(path.join(project, ".git/config"), "[core\nbroken");
    await expect(server(project, "status")).rejects.toThrow("Git cannot read its settings");
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD", "other")).toBe(`${local}\n${local}`);
    expect({ files: await filesOf(project), status: await git(project, "status", "--porcelain") }).toEqual(before);
    expect(await server(project, "remote", "get-url", "origin")).toBe(origin);
    expect(await server(project, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    expect(await server(project, "config", "--get-regexp", "^branch[.]other").catch(() => "")).toBe("");
    await server(project, "fetch", "-q", origin, "main:fetched");
    expect(messages.join("")).toContain("wrote them again");
    const saved = await fs.readdir(path.join(instance(), "saved-repository-settings"));
    expect(await fs.readFile(path.join(instance(), "saved-repository-settings", saved[0]!), "utf8")).toBe("[core\nbroken");
  });

  it("gets new settings when a folder or a link is in their place", async () => {
    for (const replace of [(file: string) => fs.mkdir(file), (file: string) => fs.symlink(path.join(home, "elsewhere"), file)]) {
      await fs.rm(path.join(project, ".git/config"), { recursive: true });
      await replace(path.join(project, ".git/config"));
      await prepare(project);
      expect(await server(project, "remote", "get-url", "origin")).toBe(origin);
    }
    expect(await fs.access(path.join(home, "elsewhere")).then(() => true, () => false)).toBe(false);
  });

  it("keeps the SHA-256 format", async () => {
    const folder = path.join(instance(), "projects/company-a/project/sha256");
    await fs.mkdir(folder);
    await git(folder, "init", "-q", "-b", "main", "--object-format=sha256");
    const head = await commit(folder, "a.txt");
    await fs.writeFile(path.join(folder, ".git/config"), "[");
    await prepare(folder);
    expect(await server(folder, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("a repository that borrows files", () => {
  const borrowFrom = async (other: string) => {
    await fs.mkdir(path.dirname(other), { recursive: true });
    await run("git", ["clone", "-q", "--bare", project, other], { env: plainEnv });
    await fs.writeFile(path.join(project, ".git/objects/info/alternates"), `${other}/objects\n`);
  };
  const foreign = () => path.join(instance(), "projects/company-b/project/repo.git");
  const dropObjects = async () => {
    for (const name of await fs.readdir(path.join(project, ".git/objects"))) if (/^([0-9a-f]{2}|pack)$/.test(name)) await fs.rm(path.join(project, ".git/objects", name), { recursive: true });
  };

  it("from the same company stays as it is", async () => {
    await borrowFrom(path.join(instance(), "projects/company-a/cache/repo.git"));
    await dropObjects();
    const before = await fs.readFile(path.join(project, ".git/objects/info/alternates"), "utf8");
    await prepare(project);
    expect(await server(project, "status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(project, ".git/objects/info/alternates"), "utf8")).toBe(before);
  });

  it("from outside its company stops borrowing when it is complete without them", async () => {
    const head = await commit(project, "b.txt");
    await borrowFrom(foreign());
    await expect(server(project, "status")).rejects.toThrow("borrows files from outside");
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    await expect(fs.access(path.join(project, ".git/objects/info/alternates"))).rejects.toThrow();
    const [old] = await oldFolders();
    expect(await fs.readFile(old!, "utf8")).toContain("company-b");
  });

  it.each(["a commit of the history", "a history that is too long", "a list of commits that is a link"])("from outside its company stops borrowing, and the old list stays for good, with %s that cannot be checked", async (what) => {
    const head = await git(project, "rev-parse", "HEAD");
    const lost = await commit(project, "b.txt");
    await git(project, "reset", "-q", "--hard", head);
    await borrowFrom(foreign());
    const log = path.join(project, ".git/logs/HEAD");
    if (what === "a commit of the history") await fs.rm(path.join(project, ".git/objects", lost.slice(0, 2), lost.slice(2)));
    else if (what.includes("too long")) await fs.truncate(log, RECORD_LIMITS.fileBytes + 1);
    else {
      await fs.rename(log, path.join(home, "log"));
      await fs.symlink(path.join(home, "log"), log);
    }
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    expect(await server(project, "status", "--porcelain")).toBe("");
    const [old] = await oldFolders();
    expect(await fs.readFile(old!, "utf8")).toContain("company-b");
    expect(await fs.readdir(path.dirname(old!))).toContain("keep");
    expect(messages.join("")).toContain("could not be checked");
    expect(messages.join("")).not.toContain("company-b");
  });

  it("from outside its company stays unchanged, with an error, when its branches need them", async () => {
    await borrowFrom(foreign());
    const list = path.join(project, ".git/objects/info/alternates");
    const before = await fs.readFile(list, "utf8");
    await dropObjects();
    await expect(prepare(project)).rejects.toMatchObject({ problem: "objects" });
    expect(await fs.readFile(list, "utf8")).toBe(before);
    expect(await oldFolders()).toEqual([]);
  });

  it("from outside its company borrows again when a program without the lock uses such a file just before the list moves", async () => {
    const list = path.join(project, ".git/objects/info/alternates");
    await borrowFrom(foreign());
    const text = await fs.readFile(list, "utf8");
    const commitInStore = await git(project, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "only in the store");
    const name = path.join(commitInStore.slice(0, 2), commitInStore.slice(2));
    await fs.mkdir(path.dirname(path.join(foreign(), "objects", name)), { recursive: true });
    await fs.rename(path.join(project, ".git/objects", name), path.join(foreign(), "objects", name));
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (from === list) await fs.writeFile(path.join(project, ".git/refs/heads/from-another-program"), `${commitInStore}\n`);
      await rename(from, to);
    });
    await expect(prepare(project)).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    spy.mockRestore();
    expect(await fs.readFile(list, "utf8")).toBe(text);
    expect(await git(project, "rev-parse", "from-another-program^{commit}")).toBe(commitInStore);
  });

  it("from outside through a second repository of the company is found too", async () => {
    const near = path.join(instance(), "projects/company-a/cache/repo.git");
    await borrowFrom(near);
    await fs.mkdir(path.join(foreign(), "objects"), { recursive: true });
    await fs.writeFile(path.join(near, "objects/info/alternates"), `${foreign()}/objects\n`);
    await expect(server(project, "status")).rejects.toThrow("borrows files from outside");
  });
});

it.each([["of the same company", "company-a"], ["of another company", "company-b"]])("a worktree in the folder of an agent %s uses the repository only when the company is the same", async (_name, company) => {
  const end = setAgentCompanyLookup(async (agentId) => agentId === "agent-1" ? company : null);
  const worktree = path.join(instance(), "workspaces/agent-1/task");
  await fs.mkdir(path.dirname(worktree), { recursive: true });
  await git(project, "worktree", "add", "-q", "-b", "task", worktree);
  const status = server(worktree, "status", "--porcelain");
  if (company === "company-a") expect(await status).toBe("");
  else await expect(status).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
  end();
});

it("nothing is checked or changed without the restriction", async () => {
  endRestriction();
  await fs.writeFile(path.join(project, ".git/config"), "[");
  await prepare(project);
  expect(await fs.readFile(path.join(project, ".git/config"), "utf8")).toBe("[");
});

describe("two tasks that repair the same repository at once", () => {
  it("write damaged settings only once", async () => {
    await fs.writeFile(path.join(project, ".git/config"), "[core\nbroken");
    await Promise.all([prepare(project), prepare(project)]);
    expect(messages.filter((message) => message.includes("wrote them again"))).toHaveLength(1);
  });

  it("stop borrowing only once", async () => {
    const other = path.join(instance(), "projects/company-b/project/repo.git");
    await fs.mkdir(path.dirname(other), { recursive: true });
    await run("git", ["clone", "-q", "--bare", project, other], { env: plainEnv });
    const list = path.join(project, ".git/objects/info/alternates");
    await fs.writeFile(list, `${other}/objects\n`);
    await Promise.all([prepare(project), prepare(project)]);
    expect(messages.filter((message) => message.includes("moved this setting"))).toHaveLength(1);
    expect(await server(project, "status", "--porcelain")).toBe("");
  });
});

describe("a task folder that is itself a Git folder", () => {
  const bareAt = async (folder: string) => {
    await fs.mkdir(path.dirname(folder), { recursive: true });
    await run("git", ["clone", "-q", "--bare", origin, folder], { env: plainEnv });
    return folder;
  };

  it("does not borrow files of another company", async () => {
    const other = await bareAt(path.join(instance(), "projects/company-b/project/repo.git"));
    const folder = await bareAt(path.join(instance(), "projects/company-a/project/bare"));
    await fs.writeFile(path.join(folder, "objects/info/alternates"), `${other}/objects\n`);
    await expect(server(folder, "rev-parse", "main")).rejects.toMatchObject({ problem: "objects" });
    await prepare(folder);
    expect(await server(folder, "rev-parse", "main")).toBe(await git(origin, "rev-parse", "main"));
  });

  it("stays usable when it is the company's own", async () => {
    const folder = await bareAt(path.join(instance(), "projects/company-a/project/bare"));
    await prepare(folder);
    expect(await server(folder, "rev-parse", "main")).toBe(await git(origin, "rev-parse", "main"));
  });
});

describe("a remote address that is a folder on the server", () => {
  it("is replaced by the project's address before a run", async () => {
    await prepare(project, { repoUrl: "https://example.com/team/project.git" });
    expect(await server(project, "remote", "get-url", "origin")).toBe("https://example.com/team/project.git");
    expect(messages.join("")).toContain("address of the project");
    messages = [];
    await git(project, "remote", "set-url", "origin", "git@example.com:other/fork.git");
    await prepare(project, { repoUrl: "https://example.com/team/project.git" });
    expect(await server(project, "remote", "get-url", "origin")).toBe("git@example.com:other/fork.git");
    expect(messages).toEqual([]);
  });
});
