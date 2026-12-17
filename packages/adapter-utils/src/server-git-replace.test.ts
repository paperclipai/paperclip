import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { RECORD_LIMITS } from "./repository-records.js";
import { withRepositoryNotices, withServerGit } from "./server-git.js";
import { REPLACED_REPOSITORY_DAYS, prepareServerRepository, type RestartedBranch, type ServerRepositorySource } from "./server-git-replace.js";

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
const oldFolders = async () => {
  const found: string[] = [];
  for (const name of await fs.readdir(replaced()).catch(() => [])) if (await fs.lstat(path.join(replaced(), name, "old")).catch(() => null)) found.push(path.join(replaced(), name, "old"));
  return found;
};
const filesOf = async (cwd: string) => {
  const found: Record<string, string> = {};
  for (const name of (await fs.readdir(cwd)).sort()) if ((await fs.lstat(path.join(cwd, name))).isFile() && name !== ".git") found[name] = await fs.readFile(path.join(cwd, name), "utf8");
  return found;
};

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-repair-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  vi.spyOn(console, "warn").mockImplementation(() => {});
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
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
    expect(messages.join("")).not.toContain("/");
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

  it("loses nothing when the server stops after any of its steps, and the next run completes it", async () => {
    const local = await commit(project, "b.txt");
    const lost = await (async () => {
      await git(project, "checkout", "-qb", "broken");
      const name = await commit(project, "c.txt");
      await git(project, "checkout", "-q", "main");
      return name;
    })();
    await fs.rm(path.join(project, ".git/objects", lost.slice(0, 2), lost.slice(2)));
    await fs.mkdir(path.join(project, ".git/modules/sub"), { recursive: true });
    await fs.writeFile(path.join(project, ".git/modules/sub/HEAD"), "kept\n");
    await useNewFormat(project);
    const template = path.join(home, "template");
    await fs.cp(project, template, { recursive: true });
    const names = ["rename", "writeFile", "rm", "link", "mkdir", "copyFile"] as const;
    const real = Object.fromEntries(names.map((name) => [name, fs[name]]));
    const inThePlace = (args: unknown[]) => args.some((arg) => typeof arg === "string" && (arg.includes("state.json") || arg === path.join(project, ".git") || arg.startsWith(path.join(project, ".git") + path.sep) && !arg.includes("/objects/") || /replaced-repositories\/[^/]+(\/(keep|stamp|new))?$/.test(arg)));
    let steps = 0;
    for (let stopAfter = 0; stopAfter <= steps; stopAfter += 1) {
      await fs.rm(project, { recursive: true });
      await fs.rm(replaced(), { recursive: true, force: true });
      await fs.cp(template, project, { recursive: true });
      let done = 0;
      let isStopped = false;
      for (const name of names) {
        vi.spyOn(fs, name as "rm").mockImplementation((async (...args: unknown[]) => {
          if (isStopped || inThePlace(args) && done >= stopAfter) {
            isStopped = true;
            throw Object.assign(new Error("the server stopped"), { code: "STOPPED" });
          }
          if (inThePlace(args)) done += 1;
          return await (real[name] as (...all: unknown[]) => Promise<unknown>).apply(fs, args);
        }) as never);
      }
      const isEnded = await prepare(project).then(() => true, () => false);
      vi.restoreAllMocks();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      steps = Math.max(steps, isEnded ? 0 : stopAfter + 1);
      await prepare(project);
      expect(await server(project, "rev-parse", "main"), `stopped after step ${stopAfter}`).toBe(local);
      expect(await server(project, "status", "--porcelain"), `stopped after step ${stopAfter}`).toBe("");
      expect(await fs.readFile(path.join(project, ".git/modules/sub/HEAD"), "utf8")).toBe("kept\n");
      const old = await oldFolders();
      expect(old, `stopped after step ${stopAfter}`).toHaveLength(1);
      expect(await fs.readFile(path.join(old[0]!, "refs/heads/broken"), "utf8")).toBe(`${lost}\n`);
      expect(await fs.readdir(path.dirname(old[0]!)), `stopped after step ${stopAfter}`).toEqual(["keep", "old"]);
      if (isEnded) break;
    }
    expect(steps).toBeGreaterThan(6);
  }, 120_000);

  it("removes an old Git folder only after its time, and only if nothing changed in it since", async () => {
    const day = 24 * 60 * 60 * 1000;
    const makeOld = async (days: number) => {
      await useNewFormat(project);
      await prepare(project);
      const name = (await fs.readdir(replaced())).find((entry) => Number(entry.split("-")[0]) > Date.now() - day)!;
      const next = `${Date.now() - days * day}-${name.slice(name.indexOf("-") + 1)}`;
      await fs.rename(path.join(replaced(), name), path.join(replaced(), next));
      return next;
    };
    const recent = await makeOld(REPLACED_REPOSITORY_DAYS - 1);
    const due = await makeOld(REPLACED_REPOSITORY_DAYS + 1);
    await prepare(project, noClone);
    expect(await fs.readdir(replaced())).toEqual([recent]);
    const changed = await makeOld(REPLACED_REPOSITORY_DAYS + 1);
    await fs.writeFile(path.join(replaced(), changed, "old/refs/heads/later"), `${await git(origin, "rev-parse", "main")}\n`);
    await prepare(project, noClone);
    await prepare(project, noClone);
    expect((await fs.readdir(replaced())).sort()).toEqual([changed, recent].sort());
    expect(due).not.toBe(changed);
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
    expect(text).toContain("does not remove it");
    expect(text).not.toContain("company-b");
  });
});

it.each([["sha1", "files"], ["sha256", "files"], ["sha256", "reftable"]])("a repository of the format %s (%s) without commits, whose settings Git cannot read, is made again, and the old one stays", async (format, refs) => {
  const folder = path.join(instance(), "projects/company-a/project/empty");
  await fs.mkdir(folder);
  await git(folder, "init", "-q", "-b", "main", `--object-format=${format}`);
  if (refs === "reftable") await fs.mkdir(path.join(folder, ".git/reftable"));
  await fs.writeFile(path.join(folder, "draft.txt"), "draft\n");
  await fs.writeFile(path.join(folder, ".git/config"), "[core\nbroken");
  await prepare(folder);
  expect(await fs.readFile(path.join(folder, "draft.txt"), "utf8")).toBe("draft\n");
  expect(await server(folder, "rev-parse", "refs/remotes/origin/main")).toBe(await git(origin, "rev-parse", "main"));
  await server(folder, "status", "--porcelain");
  expect(await fs.readFile(path.join((await oldFolders())[0]!, "config"), "utf8")).toBe("[core\nbroken");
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
    expect(messages.join("")).toContain("does not remove it");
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

it("a Git folder in another company is not used; the workspace gets its own", async () => {
  const other = path.join(instance(), "projects/company-b/project/repo");
  await fs.mkdir(path.dirname(other), { recursive: true });
  await run("git", ["clone", "-q", origin, other], { env: plainEnv });
  const foreign = await commit(other, "theirs.txt");
  await fs.rm(path.join(project, ".git"), { recursive: true });
  await fs.writeFile(path.join(project, ".git"), `gitdir: ${other}/.git\n`);
  const warn = vi.mocked(console.warn);
  await prepare(project, clone, { branchName: "task" });
  expect(warn.mock.calls.flat().join("")).toContain("company-b");
  expect(messages.join("")).toContain("made a new one");
  expect(messages.join("")).not.toMatch(/company-b|\//);
  expect(restarted).toEqual([{ folder: project, from: "task", to: await server(project, "symbolic-ref", "--short", "HEAD") }]);
  await expect(server(project, "cat-file", "-e", foreign)).rejects.toThrow();
  expect(await server(project, "status", "--porcelain")).toBe("");
  expect(await git(other, "rev-parse", "HEAD")).toBe(foreign);
});

describe("two tasks that repair the same repository at once", () => {
  const worktrees = async () => {
    const tree = path.join(path.dirname(project), "worktree");
    await git(project, "worktree", "add", "-q", "-b", "other-task", tree);
    return tree;
  };
  const useNewFormat = async () => {
    await git(project, "config", "core.repositoryformatversion", "1");
    await git(project, "config", "extensions.madeUpFormat", "true");
  };

  it("keep a commit that the faster one made after its repair", async () => {
    const tree = await worktrees();
    await useNewFormat();
    let between = "";
    let clones = 0;
    await prepare(tree, async (folder) => {
      clones += 1;
      await clone(folder);
      if (clones > 1) return;
      await prepare(project);
      between = await commit(project, "between.txt");
    });
    expect(clones).toBe(1);
    expect(await server(project, "rev-parse", "main")).toBe(between);
    expect(await server(tree, "symbolic-ref", "HEAD")).toBe("refs/heads/other-task");
    expect(await oldFolders()).toHaveLength(1);
  });

  it("start again when a branch moved while the copy was made", async () => {
    const old = await git(project, "rev-parse", "HEAD");
    await useNewFormat();
    let clones = 0;
    await prepare(project, async (folder) => {
      clones += 1;
      await clone(folder);
      if (clones === 1) await fs.writeFile(path.join(project, ".git/refs/heads/later"), `${old}\n`);
    });
    expect(clones).toBe(2);
    expect(await server(project, "rev-parse", "later")).toBe(old);
  });

  it("end with an error that can be tried again when it keeps changing", async () => {
    const old = await git(project, "rev-parse", "HEAD");
    await useNewFormat();
    let count = 0;
    await expect(prepare(project, async (folder) => {
      await clone(folder);
      await fs.writeFile(path.join(project, `.git/refs/heads/later-${count += 1}`), `${old}\n`);
    })).rejects.toMatchObject({ code: "workspace_repository_busy" });
    expect(await oldFolders()).toEqual([]);
    expect((await fs.readdir(path.join(project, ".git/refs/heads"))).length).toBeGreaterThan(1);
  });
});

describe("a task folder that is itself a Git folder", () => {
  const bareAt = async (folder: string) => {
    await fs.mkdir(path.dirname(folder), { recursive: true });
    await run("git", ["clone", "-q", "--bare", origin, folder], { env: plainEnv });
    return folder;
  };

  it("does not lead to the Git folder of another company, and the task continues", async () => {
    const other = await bareAt(path.join(instance(), "projects/company-b/project/repo.git"));
    const folder = path.join(instance(), "projects/company-a/project/plain");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(path.join(folder, "commondir"), `${other}\n`);
    await fs.writeFile(path.join(folder, "work.txt"), "work\n");
    for (const args of [["-C", folder, "rev-parse", "main"], ["--git-dir", folder, "rev-parse", "main"]]) {
      await expect(withServerGit({ args }, (prepared, env) => run("git", prepared, { env }))).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    }
    await prepare(folder, noClone);
    await expect(server(folder, "rev-parse", "main")).rejects.toThrow(/not a git repository/i);
    expect(await fs.readFile(path.join(folder, "work.txt"), "utf8")).toBe("work\n");
    expect(messages.join("")).toContain("files of the task are unchanged");
    expect(messages.join("")).not.toContain("company-b");
  });
});

describe("a submodule that Git cannot read", () => {
  const sub = () => path.join(project, "sub");
  const modules = () => path.join(project, ".git/modules/sub");
  beforeEach(async () => {
    await git(project, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
    await git(project, "commit", "-qm", "sub");
    await fs.writeFile(path.join(sub(), "open.txt"), "open\n");
  });

  it.each(["a link", "a folder behind a link"])("is left out when it is %s, and the repository it leads to stays as it is", async (what) => {
    const other = path.join(instance(), "projects/company-b/project/other");
    await fs.mkdir(path.dirname(other), { recursive: true });
    await run("git", ["clone", "-q", origin, other], { env: plainEnv });
    await git(other, "config", "unknown.setting", "1");
    const before = await fs.readFile(path.join(other, ".git/config"), "utf8");
    const name = what === "a link" ? "linked" : "deep/other";
    await git(project, "update-index", "--add", "--cacheinfo", `160000,${await git(project, "rev-parse", "HEAD")},${name}`);
    await fs.symlink(what === "a link" ? other : path.dirname(other), path.join(project, name.split("/")[0]!));
    await prepare(project);
    await server(project, "status", "--porcelain");
    expect(await fs.readFile(path.join(other, ".git/config"), "utf8")).toBe(before);
    expect(await fs.readlink((await oldFolders())[0]!)).toBe(what === "a link" ? other : path.dirname(other));
    expect(messages.join("")).toContain(`could not use the submodule ${name}`);
  });

  it("stays in its place when it is a link to a repository of the same company that Git can use", async () => {
    const other = path.join(path.dirname(project), "other");
    await run("git", ["clone", "-q", origin, other], { env: plainEnv });
    await git(project, "update-index", "--add", "--cacheinfo", `160000,${await git(project, "rev-parse", "HEAD")},linked`);
    await fs.symlink(other, path.join(project, "linked"));
    await prepare(project);
    expect(await fs.readlink(path.join(project, "linked"))).toBe(other);
    expect(await oldFolders()).toEqual([]);
    expect(messages).toEqual([]);
  });

  it("does not matter when the task folder itself leads to another company: nothing there changes", async () => {
    const other = path.join(instance(), "projects/company-b/project/other");
    await fs.mkdir(path.dirname(other), { recursive: true });
    await run("git", ["clone", "-q", origin, other], { env: plainEnv });
    await fs.writeFile(path.join(other, ".git/config"), "[core\nbroken");
    const folder = path.join(instance(), "projects/company-a/project/leads-away");
    await fs.symlink(other, folder);
    await expect(prepare(folder)).rejects.toMatchObject({ problem: "folder" });
    expect(await fs.readFile(path.join(other, ".git/config"), "utf8")).toBe("[core\nbroken");
    expect(await oldFolders()).toEqual([]);
  });

  it("gets new settings, and the task continues", async () => {
    const own = await commit(sub(), "own.txt");
    await fs.writeFile(path.join(modules(), "config"), "[core\nbroken");
    await expect(server(project, "status")).rejects.toMatchObject({ problem: "settings" });
    await prepare(project, noClone);
    expect(await server(sub(), "rev-parse", "HEAD")).toBe(own);
    expect(await server(sub(), "rev-parse", "--show-toplevel")).toBe(sub());
    expect(await server(sub(), "remote", "get-url", "origin")).toBe(origin);
    expect(await server(project, "status", "--porcelain")).toBe("M sub");
    expect(messages.join("")).toContain("submodule sub");
  });

  it.each(["a newer format", "a Git folder of another company", "files borrowed from another company"])("does not stop the task because of %s, with its files and commits kept", async (what) => {
    const own = await commit(sub(), "own.txt");
    const other = path.join(instance(), "projects/company-b/project/repo");
    await fs.mkdir(path.dirname(other), { recursive: true });
    await run("git", ["clone", "-q", origin, other], { env: plainEnv });
    if (what === "a newer format") {
      await git(sub(), "config", "core.repositoryformatversion", "1");
      await git(sub(), "config", "extensions.madeUpFormat", "true");
    } else if (what === "a Git folder of another company") await fs.writeFile(path.join(sub(), ".git"), `gitdir: ${other}/.git\n`);
    else await fs.writeFile(path.join(modules(), "objects/info/alternates"), `${other}/.git/objects\n`);
    await expect(server(project, "status")).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    await prepare(project, noClone);
    await server(project, "status", "--porcelain");
    expect(await fs.readFile(path.join(sub(), "open.txt"), "utf8")).toBe("open\n");
    expect(await fs.readFile(path.join(modules(), "objects", own.slice(0, 2), own.slice(2))).then(() => true)).toBe(true);
    expect(messages.join("")).toContain("submodule sub");
    expect(messages.join("")).not.toContain("company-b");
    messages = [];
    await prepare(project, noClone);
    expect(messages).toEqual([]);
  });
});

describe("a program without the lock that works in the repository while it is replaced", () => {
  const moment = async (isMoment: (from: string, to: string) => boolean, when: "before" | "after", work: () => Promise<unknown>) => {
    const rename = fs.rename.bind(fs);
    let isDone = false;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const isNow = !isDone && isMoment(String(from), String(to));
      isDone ||= isNow;
      if (isNow && when === "before") await work();
      await rename(from, to);
      if (isNow && when === "after") await work();
    });
  };
  const movesOldAway = (from: string, to: string) => from === path.join(project, ".git") && path.basename(to) === "old";
  const putsNewInPlace = (_from: string, to: string) => to === path.join(project, ".git");
  const env = { ...plainEnv, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
  let objectFolder: string;
  let later: string;
  const writeObject = async (gitFolder: string) => {
    await fs.mkdir(path.join(gitFolder, "objects", later.slice(0, 2)), { recursive: true });
    await fs.copyFile(path.join(objectFolder, later.slice(2)), path.join(gitFolder, "objects", later.slice(0, 2), later.slice(2)));
  };
  const writeBranch = (gitFolder: string) => fs.writeFile(path.join(gitFolder, "refs/heads/main"), `${later}\n`);

  beforeEach(async () => {
    later = (await run("git", ["-C", project, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "later"], { env })).stdout.trim();
    objectFolder = path.join(home, "later");
    await fs.rename(path.join(project, ".git/objects", later.slice(0, 2)), objectFolder);
    await git(project, "config", "core.repositoryformatversion", "1");
    await git(project, "config", "extensions.madeUpFormat", "true");
  });
  const expectTheCommit = async () => {
    vi.mocked(fs.rename).mockRestore();
    await prepare(project);
    expect(await server(project, "rev-parse", "main")).toBe(later);
    await server(project, "fsck", "--connectivity-only");
  };

  it("loses no commit that it makes just before the old folder moves", async () => {
    await moment(movesOldAway, "before", async () => { await writeObject(path.join(project, ".git")); await writeBranch(path.join(project, ".git")); });
    await prepare(project);
    await expectTheCommit();
  });

  it("loses no commit whose files it wrote before, and whose branch it writes after, the new folder is in place", async () => {
    await moment(movesOldAway, "before", () => writeObject(path.join(project, ".git")));
    const rename = vi.mocked(fs.rename).getMockImplementation()!;
    vi.mocked(fs.rename).mockImplementation(async (from, to) => {
      await rename(from, to);
      if (putsNewInPlace(String(from), String(to))) await writeBranch(path.join(project, ".git"));
    });
    await prepare(project);
    await expectTheCommit();
  });

  it("keeps the old folder for good when it still writes there after the change", async () => {
    await moment(putsNewInPlace, "after", async () => {
      const [old] = await oldFolders();
      await writeObject(old!);
      await writeBranch(old!);
    });
    await prepare(project);
    vi.mocked(fs.rename).mockRestore();
    const [old] = await oldFolders();
    expect(await fs.readdir(path.dirname(old!))).toEqual(["keep", "old"]);
    expect(messages.join("")).toContain("another program changed it");
    await server(project, "cat-file", "-e", later);
  });

  it("keeps both when it makes a repository in the gap", async () => {
    await moment(movesOldAway, "after", () => run("git", ["init", "-q", project], { env }));
    await prepare(project);
    vi.mocked(fs.rename).mockRestore();
    const [old] = await oldFolders();
    expect(await fs.readFile(path.join(old!, "config"), "utf8")).toContain("madeUpFormat");
    expect(await fs.readdir(path.dirname(old!))).toEqual(["keep", "old"]);
    await server(project, "status");
  });
});

describe("what a new repository cannot take over", () => {
  const useNewFormat = async () => {
    await git(project, "config", "core.repositoryformatversion", "1");
    await git(project, "config", "extensions.madeUpFormat", "true");
  };
  const keepsOld = async () => (await fs.readdir(path.dirname((await oldFolders())[0]!))).includes("keep");

  it("is named, and the old one stays, when the history is over the limit", async () => {
    const local = await commit(project, "b.txt");
    await fs.truncate(path.join(project, ".git/logs/HEAD"), RECORD_LIMITS.fileBytes + 1);
    await useNewFormat();
    await prepare(project);
    expect(await server(project, "rev-parse", "main")).toBe(local);
    expect(messages.join("")).toContain("a part of the history");
    expect(await keepsOld()).toBe(true);
  });

  it("is named, and the old one stays, when a rebase is not finished", async () => {
    await fs.mkdir(path.join(project, ".git/rebase-merge"));
    await useNewFormat();
    await prepare(project);
    expect(messages.join("")).toContain("an unfinished rebase");
    expect(await keepsOld()).toBe(true);
  });

  it("is not called lost when the history is shallow", async () => {
    await commit(origin, "second.txt");
    const shallow = path.join(instance(), "projects/company-a/project/shallow");
    await run("git", ["clone", "-q", "--depth=1", `file://${origin}`, shallow], { env: plainEnv });
    await git(shallow, "remote", "set-url", "origin", origin);
    const local = await commit(shallow, "local.txt");
    await git(origin, "checkout", "-q", "--orphan", "other");
    await git(origin, "commit", "-qm", "other");
    await git(origin, "branch", "-D", "main");
    project = shallow;
    await useNewFormat();
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD")).toBe(local);
    expect(restarted).toEqual([]);
    expect(await keepsOld()).toBe(false);
  });

  it("does not include staged files of a split index", async () => {
    await git(project, "update-index", "--split-index");
    await fs.writeFile(path.join(project, "staged.txt"), "staged\n");
    await git(project, "add", "staged.txt");
    await useNewFormat();
    await prepare(project);
    expect(await server(project, "status", "--porcelain")).toBe("A  staged.txt");
    expect(await keepsOld()).toBe(false);
  });

  it("is named when the index is damaged, and the old index stays", async () => {
    await fs.writeFile(path.join(project, ".git/index"), "damaged");
    await useNewFormat();
    await prepare(project);
    expect(await server(project, "status", "--porcelain")).toBe("");
    expect(messages.join("")).toContain("staged changes");
    expect(await fs.readFile(path.join((await oldFolders())[0]!, "index"), "utf8")).toBe("damaged");
  });

  it("is not guessed when a check cannot run; the error can be tried again and nothing changes", async () => {
    await useNewFormat();
    const folder = path.join(home, "bin");
    await fs.mkdir(folder);
    const realPath = process.env.PATH;
    await expect(prepare(project, async (target) => {
      await clone(target);
      vi.stubEnv("PATH", folder);
    })).rejects.toMatchObject({ code: "workspace_repository_busy" });
    vi.stubEnv("PATH", realPath);
    expect(await oldFolders()).toEqual([]);
    expect(await fs.readFile(path.join(project, ".git/config"), "utf8")).toContain("madeUpFormat");
  });

  it("is not in a list of branches in a newer form, which Git itself reads", async (context) => {
    const folder = path.join(instance(), "projects/company-a/project/reftable");
    if (!await run("git", ["clone", "-q", "--ref-format=reftable", origin, folder], { env: plainEnv }).then(() => true, () => false)) return context.skip();
    project = folder;
    const local = await commit(project, "b.txt");
    await git(project, "branch", "other");
    const company = path.join(instance(), "projects/company-b/project/repo.git");
    await fs.mkdir(path.dirname(company), { recursive: true });
    await run("git", ["clone", "-q", "--bare", origin, company], { env: plainEnv });
    const base = await git(project, "rev-parse", "HEAD~1");
    await fs.writeFile(path.join(project, ".git/objects/info/alternates"), `${company}/objects\n`);
    for (const name of await fs.readdir(path.join(project, ".git/objects/pack"))) await fs.rm(path.join(project, ".git/objects/pack", name));
    await fs.rm(path.join(project, ".git/objects", base.slice(0, 2), base.slice(2)), { force: true });
    await prepare(project);
    expect(await server(project, "rev-parse", "main", "other")).toBe(`${local}\n${local}`);
    expect(messages.join("")).toContain("a part of the history");
    expect(await keepsOld()).toBe(true);
  });
});
