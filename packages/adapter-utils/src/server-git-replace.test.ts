import { execFile } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { SUBMODULE_CHECK_LIMITS, withRepositoryNotices, withServerGit } from "./server-git.js";
import { withRepositoryToItself } from "./repository-lock.js";
import { REPLACED_REPOSITORY_DAYS, REPLACEMENT_LIMITS, finishServerReplacements, prepareServerRepository, type OwnRepository, type ServerRepositorySource } from "./server-git-replace.js";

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
const replaced = () => path.join(instance(), "replaced-repositories/company-a");
const clone = (folder: string) => run("git", ["clone", "-q", "--no-checkout", origin, folder], { env: plainEnv }).then(() => {});
const noClone = async () => { throw new Error("a new clone was not expected"); };
const prepare = (cwd: string, create: (folder: string) => Promise<void> = clone, { branchName = null, addSaved, ...more }: Partial<ServerRepositorySource & OwnRepository> = {}) =>
  withRepositoryNotices((message) => { messages.push(message); }, () => prepareServerRepository({
    cwd, repoUrl: origin, isSameAddress: (left, right) => left.replace(/\.git$/, "") === right.replace(/\.git$/, ""), create, own: branchName || addSaved ? { folder: cwd, branchName, addSaved } : null, ...more }));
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
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-git-replace-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  vi.spyOn(console, "warn").mockImplementation(() => {});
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

const useNewFormat = async (cwd = project) => {
  await git(cwd, "config", "core.repositoryformatversion", "1");
  await git(cwd, "config", "extensions.madeUpFormat", "true");
};
const removeObject = (name: string, cwd = project) => fs.rm(path.join(cwd, ".git/objects", name.slice(0, 2), name.slice(2)));
const other = async () => {
  const folder = path.join(instance(), "projects/company-b/project/repo");
  await fs.mkdir(path.dirname(folder), { recursive: true });
  await run("git", ["clone", "-q", origin, folder], { env: plainEnv });
  return { folder, commit: await commit(folder, "theirs.txt") };
};
const stateOf = async (folder: string) => (await run("sh", ["-c", "find . -type f ! -path './.git/index' -exec shasum {} + | sort -k2"], { cwd: folder })).stdout;

it("nothing is read or changed without the restriction", async () => {
  await fs.writeFile(path.join(project, ".git/config"), "[broken");
  const before = await stateOf(project);
  endRestriction();
  await prepare(project, noClone);
  expect(await stateOf(project)).toBe(before);
});

it("nothing is made or locked on an instance that never had the restriction", async () => {
  endRestriction();
  const before = (await fs.readdir(instance(), { recursive: true })).sort();
  await finishServerReplacements();
  await finishServerReplacements(project);
  expect((await fs.readdir(instance(), { recursive: true })).sort()).toEqual(before);
});

describe("a repository that Git cannot use", () => {
  const problems: Array<[name: string, damage: () => Promise<unknown>, reason: string]> = [
    ["a newer format", () => useNewFormat(), "newer than Paperclip's Git"],
    ["damaged settings", () => fs.writeFile(path.join(project, ".git/config"), "[broken"), "cannot read its settings"],
    ["a link instead of its settings", async () => {
      await fs.rm(path.join(project, ".git/config"));
      await fs.symlink("/made-up/config", path.join(project, ".git/config"));
    }, "a link that leads outside"],
    ["a linked folder that leads outside", () => fs.symlink("/made-up/modules", path.join(project, ".git/modules")), "a link that leads outside"],
    ["borrowed files that it does not need", async () => await fs.writeFile(path.join(project, ".git/objects/info/alternates"), `${(await other()).folder}/.git/objects\n`), "borrows files"],
  ];

  it.each(problems)("because of %s keeps its branches, commits, stashes, index, worktrees and changed files", async (_name, damage, reason) => {
    const worktree = path.join(path.dirname(project), "worktree");
    await git(project, "worktree", "add", "-q", "-b", "other-task", worktree);
    await commit(worktree, "w.txt");
    await fs.writeFile(path.join(worktree, "w.txt"), "changed\n");
    await commit(project, "b.txt");
    await git(project, "tag", "v1");
    for (const name of ["one", "two"]) {
      await fs.writeFile(path.join(project, "a.txt"), `${name}\n`);
      await git(project, "stash");
    }
    await git(project, "checkout", "-qb", "task");
    await commit(project, "d.txt");
    await fs.writeFile(path.join(project, "a.txt"), "changed\n");
    await fs.writeFile(path.join(project, "staged.txt"), "staged\n");
    await git(project, "add", "staged.txt");
    const look = async (ask: typeof server) => [await filesOf(project), await filesOf(worktree), await ask(project, "status", "--porcelain"), await ask(worktree, "status", "--porcelain"),
      await ask(project, "for-each-ref"), await ask(project, "stash", "list"), await ask(project, "symbolic-ref", "HEAD"), await ask(worktree, "symbolic-ref", "HEAD"),
      await ask(project, "remote", "get-url", "origin"), await ask(project, "config", "branch.main.merge")];
    const before = await look(git);
    await damage();
    await expect(server(project, "status")).rejects.toThrow(reason);
    await prepare(project, noClone);
    expect(await look(server)).toEqual(before);
    expect(await oldFolders()).toHaveLength(1);
    expect(messages.join("")).toContain(reason);
    expect(messages.join("")).toContain(`${REPLACED_REPOSITORY_DAYS} days`);
    expect(messages.join("").replace(".git/", "")).not.toMatch(/company-|\/(made-up|instances)/);
    messages = [];
    await prepare(project, noClone);
    expect(messages).toEqual([]);
  });

  it.each([["files", "sha256"], ["reftable", "sha1"], ["reftable", "sha256"]])("keeps branches in the form %s and names in the form %s when its settings are lost", async (form, names) => {
    await fs.rm(project, { recursive: true });
    await fs.mkdir(project);
    await git(project, "init", "-q", "-b", "main", `--ref-format=${form}`, `--object-format=${names}`);
    const head = await commit(project, "b.txt");
    await fs.writeFile(path.join(project, ".git/config"), "[broken");
    await prepare(project, noClone, { repoUrl: null });
    expect(await server(project, "rev-parse", "refs/heads/main")).toBe(head);
    expect(await server(project, "status", "--porcelain")).toBe("");
    expect(messages.join("")).toContain("It has the same branches, commits and staged changes.");
  });

  it.each([["attached", "readable"], ["detached", "readable"], ["attached", "damaged"], ["detached", "damaged"]])("keeps all its branches when it also has an unused folder for another form (HEAD %s, settings %s)", async (head, settings) => {
    await git(project, "branch", "other");
    await commit(project, "b.txt");
    if (head === "detached") await git(project, "checkout", "-q", "--detach");
    const before = await git(project, "for-each-ref");
    await fs.mkdir(path.join(project, ".git/reftable"));
    if (settings === "readable") await fs.writeFile(path.join(project, ".git/reftable/tables.list"), "");
    await (settings === "readable" ? useNewFormat() : fs.writeFile(path.join(project, ".git/config"), "[broken"));
    await prepare(project, noClone);
    expect(await server(project, "for-each-ref")).toBe(before);
  });

  it("stays unchanged when its branches are in a form that Git does not know", async () => {
    await git(project, "config", "core.repositoryformatversion", "1");
    await fs.appendFile(path.join(project, ".git/config"), "[extensions]\n\trefStorage = made-up\n");
    const before = await stateOf(project);
    await expect(prepare(project, noClone)).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    expect(await stateOf(project)).toBe(before);
  });

  it.each(["kept", "damaged"])("does not show files as deleted that a sparse checkout leaves out (settings of the worktree: %s)", async (state) => {
    for (const name of ["in", "out"]) {
      await fs.mkdir(path.join(project, name));
      await commit(project, `${name}/file.txt`);
    }
    await git(project, "sparse-checkout", "set", "in");
    expect(await fs.readdir(project)).toEqual([".git", "a.txt", "in"]);
    if (state === "damaged") await fs.writeFile(path.join(project, ".git/config.worktree"), "[broken");
    await useNewFormat().catch(() => fs.appendFile(path.join(project, ".git/config"), "[extensions]\n\tmadeUpFormat = true\n"));
    await prepare(project, noClone);
    expect(await server(project, "status", "--porcelain")).toBe("");
    await commit(project, "later.txt");
    expect(await git(project, "ls-tree", "-r", "--name-only", "HEAD")).toContain("out/file.txt");
  });

  it("keeps the settings of its submodules, and leaves a submodule that Git cannot use as it is", async () => {
    await git(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", origin, "sub");
    await git(project, "commit", "-qm", "sub");
    await useNewFormat(path.join(project, "sub"));
    await useNewFormat();
    const before = await stateOf(path.join(project, ".git/modules/sub"));
    await prepare(project, noClone);
    expect(await git(project, "config", "submodule.sub.url")).toBe(origin);
    expect(await stateOf(path.join(project, ".git/modules/sub"))).toBe(before);
    expect(messages.join("")).toContain("cannot use the submodule sub");
    expect(messages.join("")).toContain("Work that needs the Git status of this task stops until Git can use the submodule.");
    await expect(server(project, "status", "--porcelain")).rejects.toMatchObject({ code: "workspace_repository_unreadable", repository: { top: path.join(project, "sub") } });
    expect(await server(project, "rev-parse", "HEAD")).toBe(await git(project, "rev-parse", "HEAD"));
  });

  it.each([["its settings", false], ["the settings of a worktree", true]])("keeps its own working folder when %s name one", async (_name, isWorktree) => {
    const folder = path.join(path.dirname(project), "working-folder");
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, ".git"), `gitdir: ${path.join(project, ".git")}\n`);
    await fs.writeFile(path.join(folder, "a.txt"), "changed\n");
    await fs.writeFile(path.join(folder, "new.txt"), "new\n");
    await fs.rm(path.join(project, "a.txt"));
    if (isWorktree) await git(project, "config", "extensions.worktreeConfig", "true");
    await git(project, "config", ...isWorktree ? ["--worktree"] : [], "core.worktree", folder);
    await git(project, "config", "extensions.preciousObjects", "true");
    await fs.symlink("/made-up/place", path.join(project, ".git/another"));
    const before = await git(project, "status", "--porcelain");
    expect(before).toBe("M a.txt\n?? new.txt");
    await prepare(project, noClone);
    expect(await oldFolders()).toHaveLength(1);
    expect(await server(project, "status", "--porcelain")).toBe(before);
    expect(await git(project, "config", "extensions.preciousObjects")).toBe("true");
    messages = [];
    await prepare(project, noClone);
    expect(messages).toEqual([]);
  });

  it.each(["the folder of another company", "a folder that does not exist"])("changes nothing when its settings name %s as its working folder", async (place) => {
    const folder = place.includes("company") ? (await other()).folder : path.join(home, "made-up");
    await git(project, "config", "core.worktree", folder);
    await fs.symlink("/made-up/place", path.join(project, ".git/another"));
    const before = await stateOf(path.join(project, ".git"));
    await expect(prepare(project, noClone)).rejects.toThrow("a link that leads outside");
    expect(await stateOf(path.join(project, ".git"))).toBe(before);
    expect(messages.join("")).toContain("its settings name a working folder that is not its own");
  });

  it.each(["no company", "another company"])("changes nothing when its working folder belongs to %s, because a working folder must belong to the same company", async (owner) => {
    const folder = path.join(owner === "no company" ? home : path.join(instance(), "projects/company-b/project"), "files");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, ".git"), `gitdir: ${project}/.git\n`);
    await git(project, "config", "core.worktree", folder);
    await fs.symlink("/made-up/place", path.join(project, ".git/another"));
    const before = [await stateOf(path.join(project, ".git")), await stateOf(folder)];
    await expect(prepare(project, noClone)).rejects.toThrow("a link that leads outside");
    expect([await stateOf(path.join(project, ".git")), await stateOf(folder)]).toEqual(before);
    expect(messages.join("")).toContain("its settings name a working folder that is not its own");
  });

  it("keeps the working folder of a worktree's settings when its other settings are damaged", async () => {
    const folder = path.join(project, "files");
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, ".git"), `gitdir: ${project}/.git\n`);
    await fs.writeFile(path.join(folder, "a.txt"), "changed\n");
    await git(project, "config", "extensions.worktreeConfig", "true");
    await git(project, "config", "--worktree", "core.worktree", folder);
    await fs.writeFile(path.join(project, ".git/config"), "[broken");
    await prepare(project, noClone);
    expect(await server(project, "rev-parse", "--show-toplevel")).toBe(folder);
    expect(await server(project, "status", "--porcelain")).toBe("M a.txt");
  });

  it.each(["its HEAD", "its folder"])("when a worktree has a link instead of %s, gives it a HEAD that Git can read or changes nothing, and never reports the same branches", async (part) => {
    const worktree = path.join(path.dirname(project), "worktree");
    await git(project, "worktree", "add", "-q", "-b", "other-task", worktree);
    await commit(worktree, "w.txt");
    const damaged = path.join(project, ".git/worktrees/worktree", part === "its HEAD" ? "HEAD" : "");
    await fs.rm(damaged, { recursive: true });
    await fs.symlink("/made-up/place", damaged.replace(/\/$/, ""));
    const before = await stateOf(path.join(project, ".git"));
    const outcome = await prepare(project).then(() => "replaced", () => "unchanged");
    expect(messages.join("")).not.toContain("the same branches");
    if (part === "its folder") expect(messages.join("")).toContain("Some of its branches could not be read");
    else {
      expect(outcome).toBe("unchanged");
      expect(await stateOf(path.join(project, ".git"))).toBe(before);
      expect(messages.join("")).toMatch(/did not change it, because (its branches cannot be read|some of its files or commits are missing)/);
    }
  });

  it.each([["and a history", true], ["and no history", false]])("with a link instead of packed-refs %s never reports the same branches", async (_name, hasHistory) => {
    await git(project, "branch", "other");
    const local = await commit(project, "b.txt");
    await git(project, "update-ref", "--create-reflog", "refs/heads/other", local);
    await git(project, "pack-refs", "--all");
    const newer = await commit(project, "c.txt");
    await fs.rm(path.join(project, ".git/packed-refs"));
    await fs.symlink("/made-up/place", path.join(project, ".git/packed-refs"));
    if (!hasHistory) await fs.rm(path.join(project, ".git/logs"), { recursive: true });
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD")).toBe(newer);
    expect(await server(project, "for-each-ref", "--format=%(objectname)", "refs/heads/other")).toBe(hasHistory ? local : "");
    expect(messages.join("")).toContain("Some of its branches could not be read");
  });

  it.each(["packed", "lost"])("does not report the same branches when the folder for its branches is missing (branches: %s)", async (state) => {
    const head = await git(project, "rev-parse", "HEAD");
    if (state === "packed") await git(project, "pack-refs", "--all");
    await fs.rm(path.join(project, ".git/refs/heads"), { recursive: true });
    await useNewFormat();
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    expect(messages.join("")).toContain("Some of its branches could not be read");
  });

  it.each(["only its history", "packed-refs"])("keeps the local commit of its branch when the folder for its branches is missing and %s names it", async (place) => {
    await git(project, "checkout", "-qb", "task");
    const local = await commit(project, "b.txt");
    if (place === "packed-refs") {
      await git(project, "pack-refs", "--all");
      await fs.appendFile(path.join(project, ".git/logs/refs/heads/task"), `${local} ${await git(project, "rev-parse", "main")} T <t@example.com> 1700000000 +0000\tmade up\n`);
    }
    await git(origin, "branch", "task");
    await git(project, "fetch", "-q");
    await fs.rm(path.join(project, ".git/refs/heads"), { recursive: true });
    await useNewFormat();
    await prepare(project, clone, { branchName: "task" });
    expect(await server(project, "rev-parse", "HEAD", "task")).toBe(`${local}\n${local}`);
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/task");
    expect(await server(project, "status", "--porcelain")).toBe("");
  });

  it("with 300,000 long names in its index and lost settings is replaced", async () => {
    const blob = await git(project, "rev-parse", "HEAD:a.txt");
    const index = execFile("git", ["-C", project, "-c", "index.version=4", "update-index", "--index-info"], { env: plainEnv });
    const folder = `${"n".repeat(120)}/${"m".repeat(120)}`;
    index.stdin!.end(Array.from({ length: 300_000 }, (_, count) => `100644 ${blob}\t${folder}/${count}\n`).join(""));
    await once(index, "close");
    await fs.writeFile(path.join(project, ".git/config"), "[broken");
    await prepare(project, noClone);
    expect(await oldFolders()).toHaveLength(1);
    expect((await fs.stat(path.join(project, ".git/index"))).size).toBe((await fs.stat(path.join((await oldFolders())[0]!, "index"))).size);
    await server(project, "rev-parse", "HEAD");
  }, 120_000);

  it("takes files that only the outside repository had from the project", async () => {
    await fs.rm(project, { recursive: true });
    await run("git", ["clone", "-q", "--shared", origin, project], { env: plainEnv });
    const head = await commit(project, "b.txt");
    await prepare(project);
    expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    await server(project, "fsck");
    await expect(fs.readFile(path.join(project, ".git/objects/info/alternates"))).rejects.toThrow();
  });

  it.each(["branch", "tag", "staged file", "detached worktree"])("stays unchanged when only a %s needs a file that is missing, and the task is told", async (what) => {
    await git(project, "checkout", "-qb", "work");
    let lost = "";
    if (what === "staged file") {
      await fs.writeFile(path.join(project, "s.txt"), "staged\n");
      await git(project, "add", "s.txt");
      lost = await git(project, "rev-parse", ":s.txt");
    } else {
      lost = await commit(project, "b.txt");
      if (what === "tag") await git(project, "tag", "v1");
      if (what === "detached worktree") await git(project, "worktree", "add", "-q", "--detach", path.join(path.dirname(project), "tree"));
      if (what !== "branch") await git(project, "reset", "-q", "--hard", "HEAD~1");
    }
    await removeObject(lost);
    await useNewFormat();
    const before = await stateOf(project);
    await expect(prepare(project)).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    expect(await stateOf(project)).toBe(before);
    expect(await fs.readdir(replaced())).toEqual([]);
    expect(messages.join("")).toContain("did not change it, because some of its files or commits are missing");
  });

  it("is made again, and the task is told, when only its history needs a commit that is missing", async () => {
    const lost = await commit(project, "b.txt");
    await git(project, "reset", "-q", "--hard", "HEAD~1");
    await removeObject(lost);
    await useNewFormat();
    await prepare(project, noClone);
    expect(messages.join("")).toContain("Some older commits that no branch uses are missing");
  });

  it("is told about a stash that only the outside repository had", async () => {
    await fs.writeFile(path.join(project, "a.txt"), "one\n");
    await git(project, "stash");
    const lost = await git(project, "rev-parse", "stash");
    await fs.writeFile(path.join(project, "a.txt"), "two\n");
    await git(project, "stash");
    const foreign = path.join((await other()).folder, ".git/objects");
    await fs.mkdir(path.join(foreign, lost.slice(0, 2)), { recursive: true });
    await fs.rename(path.join(project, ".git/objects", lost.slice(0, 2), lost.slice(2)), path.join(foreign, lost.slice(0, 2), lost.slice(2)));
    await fs.writeFile(path.join(project, ".git/objects/info/alternates"), `${foreign}\n`);
    await prepare(project);
    expect(messages.join("")).toContain("Some older commits that no branch uses are missing");
    expect(await fs.readFile(path.join((await oldFolders())[0]!, "objects/info/alternates"), "utf8")).toBe(`${foreign}\n`);
  });

  it.each(["refs/heads", "HEAD"])("leaves out %s when it is a link that leads outside, and the branch keeps its name", async (name) => {
    const pushed = await git(origin, "rev-parse", "main");
    await git(project, "tag", "v1");
    await fs.rm(path.join(project, ".git", name), { recursive: true });
    await fs.symlink("/made-up/place", path.join(project, ".git", name));
    const files = await filesOf(project);
    await prepare(project, clone, { branchName: "main" });
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(await server(project, "rev-parse", "HEAD", "v1")).toBe(`${pushed}\n${pushed}`);
    expect(await filesOf(project)).toEqual(files);
    expect(messages.join("")).toContain(`Links that are not in the new one: ${name}.`);
  });

  it("takes a missing commit from the save, and the branch keeps its name", async () => {
    const save = path.join(home, "save");
    const lost = await commit(project, "b.txt");
    await fs.cp(project, save, { recursive: true });
    await removeObject(lost);
    await useNewFormat();
    await prepare(project, clone, { addSaved: async (folder) => {
      await git(folder, "fetch", "-q", save, "main");
      return lost;
    } });
    expect(await server(project, "rev-parse", "main")).toBe(lost);
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  });

  it("keeps its settings when the address of its remote repository is not known", async () => {
    await fs.writeFile(path.join(project, ".git/config"), "[broken");
    await expect(prepare(project, noClone, { repoUrl: null })).rejects.toThrow("cannot read its settings");
    expect(await fs.readFile(path.join(project, ".git/config"), "utf8")).toBe("[broken");
    expect(messages.join("")).toContain("the address of its remote repository is not known");
  });

  it.each([["copiedBytes", "too large to copy"], ["files", "too many files"], ["keptBytes", "too many old repositories"], ["kept", "too many old repositories"]] as const)("stays unchanged over the limit for %s", async (limit, reason) => {
    await fs.mkdir(path.join(replaced(), `${Date.now()}-made/old`), { recursive: true });
    await fs.writeFile(path.join(replaced(), `${Date.now()}-made/size`), "1").catch(() => {});
    for (const name of await fs.readdir(replaced())) await fs.writeFile(path.join(replaced(), name, "size"), "1");
    await useNewFormat();
    const before = await stateOf(project);
    const usual = REPLACEMENT_LIMITS[limit];
    REPLACEMENT_LIMITS[limit] = 0;
    await expect(prepare(project, noClone).finally(() => { REPLACEMENT_LIMITS[limit] = usual; })).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    expect(messages.join("")).toContain(reason);
    expect(await stateOf(project)).toBe(before);
    expect(await fs.readdir(replaced())).toHaveLength(1);
  });

  it("stays unchanged when many empty files fill the room for old repositories, because each entry counts as 4 KB or more", async () => {
    const usual = REPLACEMENT_LIMITS.keptBytes;
    REPLACEMENT_LIMITS.keptBytes = 3_500_000;
    const replace = async () => {
      await fs.mkdir(path.join(project, ".git/made"), { recursive: true });
      await Promise.all(Array.from({ length: 300 }, (_, index) => fs.writeFile(path.join(project, `.git/made/${index}`), "")));
      await useNewFormat();
      await prepare(project, noClone);
    };
    try {
      await replace();
      await replace();
      await expect(replace()).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    } finally {
      REPLACEMENT_LIMITS.keptBytes = usual;
    }
    expect(messages.join("")).toContain("too many old repositories");
    expect(await fs.readdir(replaced())).toHaveLength(2);
  });

  describe("that comes from another address than the requested one", () => {
    const requested = "https://example.test/org-b/repo.git";
    const lose = () => fs.writeFile(path.join(project, ".git/config"), "[broken");

    it.each(["files", "reftable"])("keeps its own address when its settings are lost (history in the form %s)", async (form) => {
      if (form === "reftable") {
        await fs.rm(project, { recursive: true });
        await run("git", ["clone", "-q", "--ref-format=reftable", origin, project], { env: plainEnv });
      }
      const head = await commit(project, "b.txt");
      await lose();
      await prepare(project, noClone, { repoUrl: requested });
      expect(await server(project, "config", "remote.origin.url")).toBe(origin);
      expect(await server(project, "rev-parse", "HEAD")).toBe(head);
    });

    it.each(["lost", "readable"])("gets nothing from the requested one when a file is missing and its settings are %s", async (settings) => {
      await removeObject(await commit(project, "b.txt"));
      await (settings === "lost" ? lose() : useNewFormat());
      const before = await stateOf(project);
      const create = vi.fn(clone);
      await expect(prepare(project, create, { repoUrl: requested })).rejects.toMatchObject({ code: "workspace_repository_unreadable", isOtherRepository: true });
      expect(create).not.toHaveBeenCalled();
      expect(await stateOf(project)).toBe(before);
    });

    it("stays unchanged when its settings are lost and no record names its address", async () => {
      await lose();
      await fs.rm(path.join(project, ".git/logs"), { recursive: true });
      const before = await stateOf(project);
      await expect(prepare(project, noClone)).rejects.toMatchObject({ code: "workspace_repository_unreadable", isOtherRepository: false });
      expect(messages.join("")).toContain("the address of its remote repository is not known");
      expect(await stateOf(project)).toBe(before);
    });

    it("is the same one when only the ending of the address is different", async () => {
      await lose();
      await prepare(project, noClone, { repoUrl: `${origin}.git` });
      expect(await server(project, "config", "remote.origin.url")).toBe(`${origin}.git`);
    });

    it.each([["ssh://git@example.test/org/repo", "ssh://example.test/org/repo"], ["git@example.test:org/repo", "example.test:org/repo"]])("is the same one when Git recorded %s without its user", async (address, recorded) => {
      const log = path.join(project, ".git/logs/HEAD");
      await fs.writeFile(log, (await fs.readFile(log, "utf8")).replace(`clone: from ${origin}`, `clone: from ${recorded}`));
      await lose();
      await prepare(project, noClone, { repoUrl: address });
      expect(await server(project, "config", "remote.origin.url")).toBe(address);
    });

    it("can take a missing file from the requested one after the task named another address", async () => {
      await removeObject(await commit(project, "b.txt"));
      await git(project, "update-ref", "refs/heads/main", await git(project, "rev-parse", "origin/main"));
      await removeObject(await git(project, "rev-parse", "origin/main"));
      await git(project, "config", "remote.origin.url", "https://example.test/fork/repo.git");
      await fs.rm(path.join(project, ".git/logs/refs"), { recursive: true });
      await fs.writeFile(path.join(project, ".git/logs/HEAD"), (await fs.readFile(path.join(project, ".git/logs/HEAD"), "utf8")).split("\n")[0] + "\n");
      await useNewFormat();
      await prepare(project, clone);
      expect(await server(project, "config", "remote.origin.url")).toBe("https://example.test/fork/repo.git");
      expect(await server(project, "rev-parse", "HEAD")).toBe(await git(origin, "rev-parse", "main"));
    });
  });

  it.each(["a clone that takes too long", "a save that takes too long", "a Git program that cannot start"])("can be tried again after %s, and nothing changes", async (what) => {
    const usual = REPLACEMENT_LIMITS.timeMs;
    await removeObject(await commit(project, "b.txt"));
    await useNewFormat();
    const before = await stateOf(project);
    const wait = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
    if (!what.includes("Git")) REPLACEMENT_LIMITS.timeMs = 1_500;
    const create = async (folder: string, signal: AbortSignal) => {
      if (what.includes("clone")) await wait(signal);
      await clone(folder);
      if (what.includes("Git")) vi.stubEnv("PATH", path.join(home, "empty"));
    };
    const outcome = await prepare(project, create as typeof clone, { addSaved: async (_folder, signal) => what.includes("save") ? await wait(signal) : null }).catch((error: unknown) => error);
    REPLACEMENT_LIMITS.timeMs = usual;
    vi.stubEnv("PATH", (plainEnv as NodeJS.ProcessEnv).PATH);
    expect(outcome).toMatchObject({ code: "workspace_repository_busy" });
    expect(await stateOf(project)).toBe(before);
    expect(await fs.readdir(replaced())).toEqual([]);
  });

  it("is made again only once when two tasks start together", async () => {
    await useNewFormat();
    await Promise.all([prepare(project, noClone), prepare(project, noClone)]);
    expect(await oldFolders()).toHaveLength(1);
  });

  it("loses nothing when the server stops after any step, and the next run completes it", async () => {
    const local = await commit(project, "b.txt");
    await useNewFormat();
    const template = path.join(home, "template");
    await fs.cp(project, template, { recursive: true });
    const names = ["rename", "writeFile", "rm", "link", "mkdir", "copyFile"] as const;
    const real = Object.fromEntries(names.map((name) => [name, fs[name]]));
    let isEnded = false;
    let stopAfter = 0;
    for (; !isEnded; stopAfter += 1) {
      await fs.rm(project, { recursive: true, force: true });
      await fs.rm(replaced(), { recursive: true, force: true });
      await fs.cp(template, project, { recursive: true });
      let done = 0;
      for (const name of names) vi.spyOn(fs, name as "rm").mockImplementation((async (...args: unknown[]) => {
        if ((done += 1) > stopAfter) throw Object.assign(new Error("the server stopped"), { code: "STOPPED" });
        return await (real[name] as (...all: unknown[]) => Promise<unknown>).apply(fs, args);
      }) as never);
      isEnded = await prepare(project, noClone).then(() => true, () => false);
      vi.restoreAllMocks();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await prepare(project, noClone);
      expect(await server(project, "rev-parse", "main"), `stopped after step ${stopAfter}`).toBe(local);
      expect(await server(project, "status", "--porcelain"), `stopped after step ${stopAfter}`).toBe("");
      expect(await oldFolders(), `stopped after step ${stopAfter}`).toHaveLength(1);
    }
    expect(stopAfter).toBeGreaterThan(20);
  }, 170_000);

  describe("when the server stops after the old one moved away", () => {
    let local: string;
    const stop = async () => {
      local = await commit(project, "b.txt");
      await useNewFormat();
      const rename = fs.rename;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === path.join(project, ".git")) throw Object.assign(new Error("the server stopped"), { code: "STOPPED" });
        await rename(from, to);
      });
      await expect(prepare(project, noClone)).rejects.toThrow("the server stopped");
      vi.restoreAllMocks();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await fs.readdir(project)).not.toContain(".git");
    };
    const makeOlder = async (days: number) => {
      const [name] = await fs.readdir(replaced());
      await fs.rename(path.join(replaced(), name!), path.join(replaced(), `${Date.now() - days * 86_400_000}-${name!.split("-")[1]}`));
    };
    const another = async () => {
      const folder = path.join(instance(), "projects/company-b/project/another");
      await fs.mkdir(path.dirname(folder), { recursive: true });
      await run("git", ["clone", "-q", origin, folder], { env: plainEnv });
      return folder;
    };

    it.each([1, REPLACED_REPOSITORY_DAYS + 10])("the next start of any task completes it after %s days, and the old one stays", async (days) => {
      await stop();
      await makeOlder(days);
      await prepare(await another(), noClone);
      expect(await server(project, "rev-parse", "main")).toBe(local);
      expect(await oldFolders()).toHaveLength(1);
      await prepare(project, noClone);
      expect(await oldFolders()).toHaveLength(1);
    });

    it("a task in a subfolder completes it", async () => {
      await fs.mkdir(path.join(project, "inner/folder"), { recursive: true });
      await stop();
      await prepare(path.join(project, "inner/folder"), noClone);
      expect(await server(project, "rev-parse", "main")).toBe(local);
    });

    it("the start of the server completes it", async () => {
      await stop();
      await finishServerReplacements();
      expect(await server(project, "rev-parse", "main")).toBe(local);
    });

    it("the start of the server completes it, and removes it after its time, also when the restriction has ended", async () => {
      await stop();
      endRestriction();
      await finishServerReplacements();
      expect(await git(project, "rev-parse", "main")).toBe(local);
      const [old] = await oldFolders();
      const folder = path.dirname(old!);
      const [time, id] = path.basename(folder).split("-");
      await fs.rename(folder, path.join(path.dirname(folder), `${Number(time) - (REPLACED_REPOSITORY_DAYS + 1) * 24 * 60 * 60 * 1000}-${id}`));
      await finishServerReplacements(project);
      expect(await oldFolders()).toEqual([]);
    });

    it("another task does not wait for it or fail because of it", async () => {
      await stop();
      const folder = await another();
      await withRepositoryToItself(path.join(project, ".git"), () => prepare(folder, noClone));
      expect(await fs.readdir(project)).not.toContain(".git");
      await finishServerReplacements();
      expect(await server(project, "rev-parse", "main")).toBe(local);
    });

    it("the task is told when another program made a repository there", async () => {
      await stop();
      await git(project, "init", "-q");
      await prepare(project, noClone);
      expect(messages.join("")).toContain("Another program made a Git repository in the folder of this task");
      expect(await oldFolders()).toHaveLength(1);
    });

    it("the folder of another company stays as it is", async () => {
      await stop();
      const [name] = await fs.readdir(replaced());
      const theirs = path.join(instance(), "replaced-repositories/company-b");
      await fs.mkdir(theirs, { recursive: true });
      await fs.rename(path.join(replaced(), name!), path.join(theirs, name!));
      await finishServerReplacements();
      expect(await fs.readdir(project)).not.toContain(".git");
      expect(await fs.readdir(theirs)).toEqual([name]);
    });
  });

  describe("when all its branches are behind a link that leads outside", () => {
    let pushed: string;
    const linkRefs = async (keepsHistory = false) => {
      if (!keepsHistory) await fs.rm(path.join(project, ".git/logs"), { recursive: true, force: true });
      await fs.rm(path.join(project, ".git/packed-refs"), { force: true });
      await fs.rm(path.join(project, ".git/refs"), { recursive: true });
      await fs.symlink("/made-up/place", path.join(project, ".git/refs"));
    };
    beforeEach(async () => { pushed = await git(project, "rev-parse", "HEAD"); });
    afterEach(() => { if (messages.length > 0) expect(messages.join("")).toMatch(/branches (could not be read|cannot be read)|commits are missing/); });

    it.each([["the remote branch", true, false], ["the default branch", false, false], ["the save", true, true], ["the save, with no remote branch", false, true]])("the task's branch starts from %s", async (_from, isOnRemote, hasSave) => {
      await git(project, "checkout", "-qb", "task");
      const local = await commit(project, "b.txt");
      let expected = pushed;
      if (isOnRemote) {
        await git(origin, "checkout", "-qb", "task");
        expected = await commit(origin, "pushed.txt");
        await git(origin, "checkout", "-q", "main");
      }
      await linkRefs();
      await prepare(project, clone, { branchName: "task", addSaved: async () => hasSave ? local : null });
      expect(await server(project, "rev-parse", "HEAD", "task")).toBe(hasSave ? `${local}\n${local}` : `${expected}\n${expected}`);
      expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/task");
      expect(await server(project, "rev-parse", "refs/remotes/origin/main", "refs/remotes/origin/HEAD")).toBe(`${pushed}\n${pushed}`);
      expect(await fs.readFile(path.join(project, "b.txt"), "utf8")).toBe("b.txt\n");
    });

    it.each(["the save", "the remote branch", "its own commit"])("the task's branch comes back from %s when HEAD names a commit, and HEAD stays there", async (from) => {
      await git(project, "checkout", "-qb", "task");
      const saved = await commit(project, "b.txt");
      const local = await commit(project, "c.txt");
      await git(project, "checkout", "-q", "--detach");
      let remote = "";
      if (from === "the remote branch") {
        await git(origin, "checkout", "-qb", "task");
        remote = await commit(origin, "pushed.txt");
        await git(origin, "checkout", "-q", "main");
      }
      await linkRefs();
      await prepare(project, clone, { branchName: "task", addSaved: async () => from === "the save" ? saved : null });
      expect(await server(project, "rev-parse", "HEAD", "task")).toBe(`${local}\n${from === "the save" ? saved : remote || local}`);
      await expect(server(project, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();
    });

    it.each(["a branch", "a commit"])("branches come back at their own commits when only the remote repository has these (HEAD names %s)", async (head) => {
      const commits: string[] = [];
      for (const branch of ["task", "team/other"]) {
        await git(project, "checkout", "-qb", branch, "main");
        commits.push(await commit(project, `${branch.replace("/", "-")}.txt`));
        await git(project, "push", "-q", "origin", `${branch}:refs/heads/pushed-${commits.length}`);
      }
      await (head === "a branch" ? git(project, "checkout", "-q", "task") : git(project, "checkout", "-q", "--detach", "main"));
      for (const name of commits) await removeObject(name);
      await linkRefs(true);
      await prepare(project, clone, { branchName: "task", addSaved: async () => pushed });
      expect(await server(project, "rev-parse", "task", "team/other", "main", "HEAD")).toBe([...commits, pushed, head === "a branch" ? commits[0] : pushed].join("\n"));
    });

    it("every branch and worktree continues from its own history", async () => {
      const worktree = path.join(path.dirname(project), "worktree");
      await git(project, "worktree", "add", "-q", "-b", "team/other", worktree);
      const theirs = await commit(worktree, "w.txt");
      const local = await commit(project, "b.txt");
      await linkRefs(true);
      await prepare(project, noClone, { repoUrl: null });
      expect(await server(project, "rev-parse", "HEAD", "team/other")).toBe(`${local}\n${theirs}`);
      expect([await server(project, "status", "--porcelain"), await server(worktree, "status", "--porcelain")]).toEqual(["", ""]);
    });

    it.each(["the project has no address", "a worktree has no commit to continue from"])("nothing changes when %s", async (reason) => {
      const isWorktree = reason.startsWith("a worktree");
      if (isWorktree) await git(project, "worktree", "add", "-q", "-b", "other", path.join(path.dirname(project), "worktree"));
      await linkRefs();
      const before = await stateOf(project);
      await expect(prepare(project, isWorktree ? clone : noClone, { branchName: "main", ...isWorktree ? {} : { repoUrl: null } })).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
      expect(await stateOf(project)).toBe(before);
      expect(messages.join("")).toContain("did not change it, because its branches cannot be read");
    });

    it("a new repository without commits continues", async () => {
      for (const folder of [origin, project]) {
        await fs.rm(folder, { recursive: true });
        await fs.mkdir(folder);
        await git(folder, "init", "-q", "-b", "main");
      }
      await linkRefs();
      await prepare(project, clone);
      expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
      expect(await server(project, "status", "--porcelain")).toBe("");
    });
  });

  it("uses the newest commit of a branch whose own file is a link, not an older packed one", async () => {
    await git(project, "branch", "other");
    await git(project, "pack-refs", "--all");
    const local = await commit(project, "b.txt");
    await git(project, "update-ref", "--create-reflog", "refs/heads/other", local);
    await fs.rm(path.join(project, ".git/refs/heads/other"));
    await fs.symlink("/made-up/place", path.join(project, ".git/refs/heads/other"));
    await prepare(project, noClone);
    expect(await server(project, "rev-parse", "other")).toBe(local);
  });

  it("stays unchanged when no branch can be read and a file of the last commit is missing", async () => {
    await commit(project, "b.txt");
    await removeObject(await git(project, "rev-parse", "HEAD:b.txt"));
    await fs.rm(path.join(project, ".git/refs"), { recursive: true });
    await fs.symlink("/made-up/place", path.join(project, ".git/refs"));
    const before = await stateOf(project);
    await expect(prepare(project, clone, { branchName: "main" })).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    expect(await stateOf(project)).toBe(before);
    expect(messages.join("")).toContain("some of its files or commits are missing");
  });

  it("a check of submodules that does not answer stops after its time, and the task continues", async () => {
    await fs.writeFile(path.join(project, ".gitmodules"), "");
    await git(project, "update-index", "--add", "--cacheinfo", `160000,${await git(project, "rev-parse", "HEAD")},sub`);
    await fs.mkdir(path.join(project, "sub"));
    const usual = SUBMODULE_CHECK_LIMITS.timeMs;
    SUBMODULE_CHECK_LIMITS.timeMs = 300;
    const realpath = fs.realpath;
    let isAsked = false;
    vi.spyOn(fs, "realpath").mockImplementation((async (name: string) => {
      if (!String(name).endsWith("/sub")) return await realpath(name);
      isAsked = true;
      return await new Promise(() => {});
    }) as never);
    const startedAt = Date.now();
    await prepare(project, noClone).finally(() => { SUBMODULE_CHECK_LIMITS.timeMs = usual; });
    expect(isAsked).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(messages.join("")).toContain("did not check all submodules");
  });

  it.each(["500 submodules", "its number of files", "its time"])("a check of submodules stops at %s, and the task continues", async (limit) => {
    const head = await git(project, "rev-parse", "HEAD");
    await fs.writeFile(path.join(project, ".gitmodules"), "");
    const index = execFile("git", ["-C", project, "update-index", "--index-info"], { env: plainEnv });
    for (let count = 0; count < 501; count += 1) {
      index.stdin!.write(`160000 ${head}\tsub-${count}\n`);
      if (count > 2 && !limit.startsWith("500")) continue;
      for (const name of ["objects", "refs"]) await fs.mkdir(path.join(project, `sub-${count}/.git`, name), { recursive: true });
      await fs.writeFile(path.join(project, `sub-${count}/.git/HEAD`), "ref: refs/heads/main\n");
    }
    index.stdin!.end();
    await once(index, "close");
    const usual = { ...SUBMODULE_CHECK_LIMITS };
    if (limit.endsWith("files")) SUBMODULE_CHECK_LIMITS.entries = 5;
    if (limit.endsWith("time")) SUBMODULE_CHECK_LIMITS.timeMs = 1;
    await prepare(project, noClone).finally(() => Object.assign(SUBMODULE_CHECK_LIMITS, usual));
    expect(messages).toEqual(["[paperclip] Paperclip did not check all submodules of this task, because the check reached its limit. The task continues.\n"]);
    messages = [];
    if (!limit.startsWith("500")) await prepare(project, noClone);
    expect(messages).toEqual([]);
  });

  it("keeps the commits of the task's branch when HEAD names a branch that does not exist", async () => {
    await git(project, "checkout", "-qb", "task");
    const local = await commit(project, "b.txt");
    await git(project, "update-ref", "refs/remotes/origin/task", "HEAD~1");
    await git(project, "symbolic-ref", "HEAD", "refs/heads/gone");
    await fs.symlink("/made-up/place", path.join(project, ".git/refs/heads/gone"));
    await prepare(project, clone, { branchName: "task", addSaved: async (folder) => await git(folder, "rev-parse", "HEAD") });
    expect(await server(project, "rev-parse", "task")).toBe(local);
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/task");
  });

  it("copies only files of its own Git folder when that has links", async () => {
    const head = await commit(project, "b.txt");
    await fs.rename(path.join(project, ".git/refs"), path.join(project, ".git/other-refs"));
    await fs.symlink("other-refs", path.join(project, ".git/refs"));
    await fs.symlink(path.join(project, ".git"), path.join(project, ".git/again"));
    const task = path.join(project, ".paperclip/worktrees/another-task");
    await fs.mkdir(task, { recursive: true });
    await fs.writeFile(path.join(task, ".env"), "another task\n");
    await fs.symlink(task, path.join(project, ".git/linked-folder"));
    await fs.symlink(path.join(task, ".env"), path.join(project, ".git/linked-file"));
    await useNewFormat();
    await prepare(project, noClone);
    expect(await server(project, "rev-parse", "main")).toBe(head);
    expect(messages.join("")).toContain("Links that are not in the new one: again, linked-file, linked-folder.");
    expect(await fs.readdir(path.join(project, ".git"))).not.toEqual(expect.arrayContaining([expect.stringMatching(/^linked/)]));
  });

  it.each(["the project's folder", "the task's worktree", "the task's own folder, when it has worktrees"])("a repository that other tasks use gets nothing from a save, and keeps its branch, when the server starts in %s", async (start) => {
    const worktree = path.join(path.dirname(project), "worktree");
    await git(project, "worktree", "add", "-q", "-b", "task", worktree);
    const theirs = await commit(worktree, "w.txt");
    const pushed = await git(project, "rev-parse", "main");
    for (const name of ["HEAD", "refs/heads/main"]) await fs.rm(path.join(project, ".git/logs", name));
    await fs.rm(path.join(project, ".git/refs"), { recursive: true });
    await fs.symlink("/made-up/place", path.join(project, ".git/refs"));
    const addSaved = vi.fn(async () => theirs);
    const folder = start.includes("own folder") ? project : worktree;
    await prepare(start.includes("worktree") && folder === worktree ? worktree : project, clone, { own: { folder, branchName: "task", addSaved } });
    expect(addSaved).not.toHaveBeenCalled();
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(await server(project, "rev-parse", "HEAD", "task")).toBe(`${pushed}\n${theirs}`);
    expect(await server(worktree, "status", "--porcelain")).toBe("");
  });

  it("shares only object files with the old one", async () => {
    const name = "refs/heads/objects/ab/team";
    await git(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", origin, "sub");
    await git(project, "commit", "-qm", "sub");
    for (const folder of [project, path.join(project, "sub")]) await git(folder, "update-ref", "--create-reflog", name, "HEAD");
    await useNewFormat();
    await prepare(project, noClone);
    const linked: string[] = [];
    for (const entry of await fs.readdir(path.join(project, ".git"), { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile() && (await fs.lstat(file)).nlink > 1) linked.push(path.relative(path.join(project, ".git"), file));
    }
    expect(linked.filter((file) => /(refs|logs)\//.test(file))).toEqual([]);
    expect(linked.some((file) => file.startsWith("objects/"))).toBe(true);
    expect(linked.some((file) => file.startsWith("modules/sub/objects/"))).toBe(true);
  });

  it("keeps within the limit when two repositories are replaced together", async () => {
    const second = path.join(path.dirname(project), "second");
    await run("git", ["clone", "-q", origin, second], { env: plainEnv });
    for (const folder of [project, second]) await useNewFormat(folder);
    const usual = REPLACEMENT_LIMITS.kept;
    REPLACEMENT_LIMITS.kept = 1;
    const outcomes = await Promise.allSettled([prepare(project, noClone), prepare(second, noClone)]).finally(() => { REPLACEMENT_LIMITS.kept = usual; });
    expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await oldFolders()).toHaveLength(1);
  });

  it("stops to count its files when the time is over", async () => {
    await useNewFormat();
    const opendir = fs.opendir;
    let isCounting = false;
    const signal = AbortSignal.abort();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(signal);
    vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      isCounting ||= args[0] === path.join(project, ".git/refs/heads") && vi.mocked(AbortSignal.timeout).mock.calls.length > 0;
      return await opendir(...args);
    });
    await expect(prepare(project, noClone)).rejects.toMatchObject({ code: "workspace_repository_busy" });
    expect(isCounting).toBe(false);
  });

  it("keeps the old one for its time", async () => {
    await useNewFormat();
    await prepare(project, noClone);
    const [old] = await oldFolders();
    const [, id] = path.basename(path.dirname(old!)).split("-");
    const age = async (days: number) => {
      for (const name of await fs.readdir(replaced())) await fs.rename(path.join(replaced(), name), path.join(replaced(), `${Date.now() - days * 86_400_000}-${id}`));
      await prepare(project, noClone);
      return (await oldFolders()).length;
    };
    expect(await age(REPLACED_REPOSITORY_DAYS - 1)).toBe(1);
    expect(await age(REPLACED_REPOSITORY_DAYS + 1)).toBe(0);
  });
});

describe("a .git file that leads to another company", () => {
  it.each([["the save", true], ["the remote branch", false]])("is put aside, and the branch keeps its name and starts from %s", async (_from, hasSave) => {
    const foreign = await other();
    const before = await stateOf(foreign.folder);
    await git(origin, "checkout", "-qb", "task");
    const pushed = await commit(origin, "pushed.txt");
    await git(origin, "checkout", "-q", "main");
    const saved = await commit(project, "saved.txt");
    const save = path.join(home, "save");
    await fs.rename(path.join(project, ".git"), save);
    await fs.writeFile(path.join(project, ".git"), `gitdir: ${foreign.folder}/.git\n`);
    const files = await filesOf(project);
    await prepare(project, clone, { branchName: "task", addSaved: async (folder) => {
      if (!hasSave) return null;
      await git(folder, "fetch", "-q", save, "main");
      return saved;
    } });
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/task");
    expect(await server(project, "rev-parse", "HEAD")).toBe(hasSave ? saved : pushed);
    expect(await filesOf(project)).toEqual(files);
    expect(await stateOf(foreign.folder)).toBe(before);
    await expect(server(project, "cat-file", "-e", foreign.commit)).rejects.toThrow();
    expect(messages.join("")).toContain("Commits that were only in the old one are not in it");
    expect(messages.join("")).not.toMatch(/company-b|\//);
  });

  it("is put aside for an empty repository when the project has no address", async () => {
    const foreign = await other();
    await fs.rm(path.join(project, ".git"), { recursive: true });
    await fs.writeFile(path.join(project, ".git"), `gitdir: ${foreign.folder}/.git\n`);
    await prepare(project, async (folder) => { await run("git", ["init", "-q", folder], { env: plainEnv }); }, { repoUrl: null, branchName: "task" });
    expect(await server(project, "symbolic-ref", "HEAD")).toBe("refs/heads/task");
    expect(await server(project, "status", "--porcelain")).toBe("?? a.txt");
  });
});
