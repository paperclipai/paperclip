import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { setAgentCompanyLookup, withRepositoryNotices, withServerGit } from "./server-git.js";
import { REPLACED_REPOSITORY_DAYS, prepareServerRepository, type RestartedBranch, type ServerRepositorySource } from "./server-git-repair.js";

const run = promisify(execFile);
let home: string;
let origin: string;
let project: string;
let messages: string[];
let restarted: RestartedBranch[];
let endRestriction: () => void;

const plainEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-C", cwd, ...args], { env: plainEnv })).stdout.trim();
const server = async (cwd: string, ...args: string[]) => (await withServerGit({ args: ["-C", cwd, ...args] }, (prepared, env) => run("git", prepared, { env }))).stdout.trim();
const instance = () => path.join(home, "instances/default");
const replaced = () => path.join(instance(), "replaced-repositories");
const clone = (folder: string) => run("git", ["clone", "-q", "--no-checkout", origin, folder], { env: plainEnv }).then(() => {});
const noClone = async () => { throw new Error("a new clone was not expected"); };
const prepare = (cwd: string, create: (folder: string) => Promise<void> = clone, more: Partial<ServerRepositorySource> = {}) =>
  withRepositoryNotices((message) => { messages.push(message); }, () => prepareServerRepository({ cwd, repoUrl: origin, create,
    onBranchesRestarted: async (branches) => { restarted.push(...branches); }, ...more }));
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
  messages = [];
  restarted = [];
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
    await prepare(project, noClone);
    expect(await server(project, "rev-parse", "HEAD", "other")).toBe(`${local}\n${local}`);
    expect({ files: await filesOf(project), status: await git(project, "status", "--porcelain") }).toEqual(before);
    expect(await server(project, "remote", "get-url", "origin")).toBe(origin);
    expect(await server(project, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    expect(await server(project, "config", "--get-regexp", "^branch[.]other").catch(() => "")).toBe("");
    await server(project, "push", "-q", origin, "main:pushed");
    expect(messages.join("")).toContain("wrote them again");
    const saved = await fs.readdir(path.join(instance(), "saved-repository-settings"));
    expect(await fs.readFile(path.join(instance(), "saved-repository-settings", saved[0]!), "utf8")).toBe("[core\nbroken");
  });

  it("gets new settings when a folder or a link is in their place", async () => {
    for (const replace of [(file: string) => fs.mkdir(file), (file: string) => fs.symlink(path.join(home, "elsewhere"), file)]) {
      await fs.rm(path.join(project, ".git/config"), { recursive: true });
      await replace(path.join(project, ".git/config"));
      await prepare(project, noClone);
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
    await prepare(folder, noClone);
    expect(await server(folder, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("a repository whose format is newer than the server's Git", () => {
  const useNewFormat = async (cwd: string) => {
    await git(cwd, "config", "core.repositoryformatversion", "1");
    await git(cwd, "config", "extensions.madeUpFormat", "true");
  };

  it("is made again with its local commits, branches, index and changed files, and the old one stays", async () => {
    const local = await commit(project, "b.txt");
    await git(project, "checkout", "-qb", "task");
    const onTask = await commit(project, "d.txt");
    await git(project, "config", "user.name", "Someone");
    await fs.writeFile(path.join(project, "a.txt"), "changed\n");
    await fs.writeFile(path.join(project, "staged.txt"), "staged\n");
    await git(project, "add", "staged.txt");
    const before = { files: await filesOf(project), status: await git(project, "status", "--porcelain") };
    await useNewFormat(project);
    await expect(server(project, "status")).rejects.toThrow("newer than Paperclip's Git");
    await prepare(project);
    expect({ files: await filesOf(project), status: await server(project, "status", "--porcelain") }).toEqual(before);
    expect(await server(project, "rev-parse", "main", "task")).toBe(`${local}\n${onTask}`);
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/task");
    expect(await server(project, "config", "user.name")).toBe("Someone");
    const [old] = await oldFolders();
    expect(await fs.readFile(path.join(old!, "config"), "utf8")).toContain("madeUpFormat");
    expect(messages.join("")).toContain(old);
    expect(messages.join("")).toContain(`${REPLACED_REPOSITORY_DAYS} days`);
  });

  it("keeps the worktrees of other tasks in use", async () => {
    const worktree = path.join(path.dirname(project), "worktree");
    await git(project, "worktree", "add", "-q", "-b", "other-task", worktree);
    const head = await commit(worktree, "w.txt");
    await fs.writeFile(path.join(worktree, "w.txt"), "changed\n");
    await useNewFormat(project);
    await prepare(worktree);
    expect(await server(worktree, "status", "--porcelain")).toBe("M w.txt");
    expect(await server(worktree, "rev-parse", "HEAD")).toBe(head);
    expect(await server(worktree, "symbolic-ref", "HEAD")).toBe("refs/heads/other-task");
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect((await server(project, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(2);
  });

  it("stays as it is when no new clone can be made", async () => {
    await useNewFormat(project);
    await expect(prepare(project, async () => { throw new Error("network is down"); })).rejects.toThrow("network is down");
    expect(await fs.readFile(path.join(project, ".git/config"), "utf8")).toContain("madeUpFormat");
    expect(await oldFolders()).toEqual([]);
  });

  it.each(["before", "after"] as const)("is put in place by the next run if the server stopped %s the new one was ready to use", async (when) => {
    const head = await commit(project, "b.txt");
    const folder = path.join(replaced(), `${Date.now()}-stopped`);
    await fs.mkdir(path.join(folder, "new"), { recursive: true });
    if (when === "after") await fs.cp(path.join(project, ".git"), path.join(folder, "new/.git"), { recursive: true });
    await fs.rename(path.join(project, ".git"), path.join(folder, "old"));
    await fs.writeFile(path.join(folder, "state.json"), JSON.stringify({ target: path.join(project, ".git"), restarted: [] }));
    await prepare(project, noClone);
    expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    expect(await server(project, "status", "--porcelain")).toBe("");
  });

  it("removes an old Git folder only after its time", async () => {
    const day = 24 * 60 * 60 * 1000;
    const recent = path.join(replaced(), `${Date.now() - (REPLACED_REPOSITORY_DAYS - 1) * day}-a`);
    const due = path.join(replaced(), `${Date.now() - (REPLACED_REPOSITORY_DAYS + 1) * day}-b`);
    for (const folder of [recent, due]) await fs.mkdir(path.join(folder, "old"), { recursive: true });
    await prepare(project, noClone);
    expect(await fs.readdir(replaced())).toEqual([path.basename(recent)]);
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
    await prepare(project, noClone);
    expect(await server(project, "status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(project, ".git/objects/info/alternates"), "utf8")).toBe(before);
  });

  it("from outside its company stops borrowing when it is complete without them", async () => {
    const head = await commit(project, "b.txt");
    await borrowFrom(foreign());
    await expect(server(project, "status")).rejects.toThrow("borrows files from outside");
    await prepare(project, noClone);
    expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    await expect(fs.access(path.join(project, ".git/objects/info/alternates"))).rejects.toThrow();
    expect(await oldFolders()).toHaveLength(1);
  });

  it("from outside through a second repository of the company is found too", async () => {
    const near = path.join(instance(), "projects/company-a/cache/repo.git");
    await borrowFrom(near);
    await fs.mkdir(path.join(foreign(), "objects"), { recursive: true });
    await fs.writeFile(path.join(near, "objects/info/alternates"), `${foreign()}/objects\n`);
    await expect(server(project, "status")).rejects.toThrow("borrows files from outside");
  });

  it("from outside its company is made again when it needs them, without taking anything from there", async () => {
    const upstream = await git(project, "rev-parse", "HEAD");
    const borrowed = await commit(project, "b.txt");
    await git(project, "branch", "lost");
    await borrowFrom(foreign());
    await dropObjects();
    const before = await filesOf(project);
    await prepare(project);
    expect(await filesOf(project)).toEqual(before);
    await expect(server(project, "cat-file", "-e", borrowed)).rejects.toThrow();
    expect(await server(project, "status", "--porcelain")).toBe("?? b.txt");
    const branch = await server(project, "symbolic-ref", "--short", "HEAD");
    expect(branch).toMatch(/^main-new-[0-9a-f]{8}$/);
    expect(restarted).toEqual([{ folder: project, from: "main", to: branch }]);
    expect(await server(project, "rev-parse", "HEAD")).toBe(upstream);
    expect(await server(project, "for-each-ref", "--format=%(refname:short)", "refs/heads/")).toBe(branch);
    const text = messages.join("");
    expect(text).toContain(`continues on the new branch ${branch}`);
    expect(text).toMatch(/Not readable: lost, main/);
    expect(text).toContain("until someone removes it");
    expect(text).not.toContain("company-b");
  });
});

describe("what a new repository takes over", () => {
  const useNewFormat = async () => {
    await git(project, "config", "core.repositoryformatversion", "1");
    await git(project, "config", "extensions.madeUpFormat", "true");
  };
  const loose = (name: string, ...folder: string[]) => path.join(...folder.length > 0 ? folder : [project], ".git/objects", name.slice(0, 2), name.slice(2));
  const isKept = async () => fs.access(path.join(path.dirname((await oldFolders())[0]!), "keep")).then(() => true, () => false);
  const save = async (...names: string[]) => {
    const saved = path.join(home, "save.git");
    await run("git", ["clone", "-q", "--mirror", project, saved], { env: plainEnv });
    for (const name of names) await git(saved, "update-ref", `refs/heads/saved-${name}`, name);
    return async (folder: string) => { await run("git", ["-C", folder, "fetch", "-q", "--no-write-fetch-head", saved, "refs/heads/*:refs/import/*"], { env: plainEnv }); };
  };

  it("stashes and commits that only the history of a branch knows", async () => {
    const dropped = await commit(project, "dropped.txt");
    await git(project, "reset", "-q", "--hard", "HEAD~1");
    for (const name of ["first", "second"]) {
      await fs.writeFile(path.join(project, "a.txt"), `${name}\n`);
      await git(project, "stash", "-q");
    }
    await useNewFormat();
    await prepare(project);
    expect(await server(project, "show", "stash@{0}:a.txt")).toBe("second");
    expect(await server(project, "show", "stash@{1}:a.txt")).toBe("first");
    expect(await server(project, "rev-parse", "HEAD@{1}").catch(() => "")).toBeTruthy();
    expect(await server(project, "cat-file", "-t", dropped)).toBe("commit");
    expect(await isKept()).toBe(false);
  });

  it.each(["branch", "tag", "stash", "older stash", "commit of the history", "staged file"])("the old one stays for good when a %s cannot be read", async (what) => {
    let name = "";
    if (what === "staged file") {
      await fs.writeFile(path.join(project, "staged.txt"), "staged\n");
      await git(project, "add", "staged.txt");
      name = await git(project, "rev-parse", ":staged.txt");
    } else if (what.includes("stash")) {
      for (const text of ["first", "second"]) {
        await fs.writeFile(path.join(project, "a.txt"), `${text}\n`);
        await git(project, "stash", "-q");
      }
      name = await git(project, "rev-parse", what === "stash" ? "stash@{0}" : "stash@{1}");
    } else {
      name = await commit(project, "b.txt");
      if (what === "branch") await git(project, "branch", "other");
      if (what === "tag") await git(project, "tag", "v1");
      await git(project, "reset", "-q", "--hard", "HEAD~1");
    }
    await fs.rm(loose(name));
    await useNewFormat();
    await prepare(project);
    expect(await isKept()).toBe(true);
    expect(messages.join("")).toContain("until someone removes it");
    const [old] = await oldFolders();
    const folder = path.dirname(old!);
    await fs.rename(folder, path.join(replaced(), `1-${path.basename(folder)}`));
    await prepare(project, noClone);
    expect(await oldFolders()).toHaveLength(1);
  });

  it("a commit that only the save still has comes back, and its branch keeps its name", async () => {
    const local = await commit(project, "b.txt");
    const addSaved = await save();
    await fs.rm(loose(local));
    await useNewFormat();
    await prepare(project, clone, { addSaved });
    expect(await server(project, "rev-parse", "main")).toBe(local);
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(restarted).toEqual([]);
    expect(await isKept()).toBe(false);
  });

  it("an older save does not move a branch back", async () => {
    await commit(project, "b.txt");
    const broken = await commit(project, "c.txt");
    await git(project, "branch", "other");
    const addSaved = await save();
    await git(project, "checkout", "-qb", "task", "HEAD~1");
    const newer = await commit(project, "d.txt");
    await fs.rm(loose(broken));
    await useNewFormat();
    await prepare(project, clone, { addSaved });
    expect(await server(project, "rev-parse", "task", "other")).toBe(`${newer}\n${broken}`);
  });

  it("the save is not read when nothing is missing", async () => {
    await commit(project, "b.txt");
    await useNewFormat();
    await prepare(project, clone, { addSaved: async () => { throw new Error("the save was read"); } });
  });

  it("a worktree whose branch cannot be read continues on a new branch, and the others stay", async () => {
    const worktree = path.join(path.dirname(project), "worktree");
    await git(project, "worktree", "add", "-q", "-b", "other-task", worktree);
    const lost = await commit(worktree, "w.txt");
    await fs.rm(loose(lost));
    await useNewFormat();
    await prepare(project);
    const branch = await server(worktree, "symbolic-ref", "--short", "HEAD");
    expect(branch).toMatch(/^other-task-new-/);
    expect(restarted).toEqual([{ folder: worktree, from: "other-task", to: branch }]);
    expect(await server(project, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await server(worktree, "status", "--porcelain")).toBe("A  w.txt");
  });

  it("new branch names are passed on again when the server stopped before they were saved", async () => {
    const lost = await commit(project, "b.txt");
    await fs.rm(loose(lost));
    await useNewFormat();
    await expect(prepare(project, clone, { onBranchesRestarted: async () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
    await prepare(project, noClone);
    expect(restarted).toEqual([{ folder: project, from: "main", to: await server(project, "symbolic-ref", "--short", "HEAD") }]);
  });
});

it("a replacement that stopped halfway is finished by a run of its own company, not by another one", async () => {
  const lost = await commit(project, "b.txt");
  await fs.rm(path.join(project, ".git/objects", lost.slice(0, 2), lost.slice(2)));
  await git(project, "config", "core.repositoryformatversion", "1");
  await git(project, "config", "extensions.madeUpFormat", "true");
  await expect(prepare(project, clone, { onBranchesRestarted: async () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
  const other = path.join(instance(), "projects/company-b/project/repo");
  await fs.mkdir(path.dirname(other), { recursive: true });
  await run("git", ["clone", "-q", origin, other], { env: plainEnv });
  await prepare(other, noClone);
  expect(restarted).toEqual([]);
  await prepare(project, noClone);
  expect(restarted).toEqual([{ folder: project, from: "main", to: await server(project, "symbolic-ref", "--short", "HEAD") }]);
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

it("a Git folder in another company is not used; the workspace gets its own", async () => {
  const other = path.join(instance(), "projects/company-b/project/repo");
  await fs.mkdir(path.dirname(other), { recursive: true });
  await run("git", ["clone", "-q", origin, other], { env: plainEnv });
  const foreign = await commit(other, "theirs.txt");
  await fs.rm(path.join(project, ".git"), { recursive: true });
  await fs.writeFile(path.join(project, ".git"), `gitdir: ${other}/.git\n`);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await prepare(project, clone, { branchName: "task" });
  expect(warn.mock.calls.flat().join("")).toContain("company-b");
  warn.mockRestore();
  expect(messages.join("")).toContain("made a new one");
  expect(messages.join("")).not.toMatch(/company-b|\//);
  expect(restarted).toEqual([{ folder: project, from: "task", to: await server(project, "symbolic-ref", "--short", "HEAD") }]);
  await expect(server(project, "cat-file", "-e", foreign)).rejects.toThrow();
  expect(await server(project, "status", "--porcelain")).toBe("");
  expect(await git(other, "rev-parse", "HEAD")).toBe(foreign);
});

it("nothing is checked or changed without the restriction", async () => {
  endRestriction();
  await fs.writeFile(path.join(project, ".git/config"), "[");
  await prepare(project, noClone);
  expect(await fs.readFile(path.join(project, ".git/config"), "utf8")).toBe("[");
});
