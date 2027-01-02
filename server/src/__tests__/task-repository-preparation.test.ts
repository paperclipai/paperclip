import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executionWorkspaces } from "@paperclipai/db";
import { recordStorageFailure } from "../storage/failure-diagnostics.js";
import { getStorageService } from "../storage/index.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { addRepositoryWhenFolderHasNone, materializeManagedProjectWorkspace } from "../services/managed-repository-checkout.js";
import { collectRepositoryNotices, ownTaskRepository, prepareTaskRepository } from "../services/task-repository-preparation.js";
import { serverGit } from "../services/server-git.js";
import { ensureManagedProjectWorkspace } from "../services/heartbeat/workspaces.js";
import { ensurePersistedExecutionWorkspaceAvailable } from "../services/workspace-runtime.js";
import { db, describeEmbeddedPostgres, fixture, git, useGitWorkspaceExpirationHarness } from "./helpers/git-workspace-expiration-harness.js";

vi.mock("../services/managed-sandbox-host-floor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/managed-sandbox-host-floor.js")>(),
  assertRepositorySourceAllowed: async () => {},
  repositorySourceAllowed: async () => true,
}));

describeEmbeddedPostgres("preparing a task's repository on an instance that runs commands only in the managed sandbox", () => {
  useGitWorkspaceExpirationHarness();
  let isRestricted = false;
  let endSettings: () => void;
  beforeEach(() => {
    isRestricted = false;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    endSettings = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: isRestricted }) } as never);
  });
  afterEach(() => endSettings());

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const prepare = async (f: Fixture, notices: string[] = []) => {
    isRestricted = true;
    const realized = await collectRepositoryNotices(notices, async () => await ensurePersistedExecutionWorkspaceAvailable({
      db, base: f.base, workspace: (await executionWorkspaceService(db).getStoredById(f.companyId, f.workspaceId))!,
      issue: { id: f.issueId, identifier: "GC-1", title: "Resumed task" }, agent: { id: null, name: "Fixture", companyId: f.companyId }, skipHostProvision: true,
    }));
    isRestricted = false;
    return { realized: realized!, notices: notices.join("\n") };
  };
  const commitLocally = async (f: Fixture, name: string) => {
    await fs.writeFile(path.join(f.cwd, name), `${name}\n`);
    git(f.cwd, "add", name);
    git(f.cwd, "commit", "-m", name);
    return git(f.cwd, "rev-parse", "HEAD");
  };
  const removeObject = (f: Fixture, name: string) => fs.rm(path.join(f.baseCwd, ".git/objects", name.slice(0, 2), name.slice(2)));
  const useNewFormat = (f: Fixture) => {
    git(f.baseCwd, "config", "core.repositoryformatversion", "1");
    git(f.baseCwd, "config", "extensions.madeUpFormat", "true");
  };

  const save = async (f: Fixture) => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    expect(await f.expire({ expireBase: false, restorePoint: { storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } }))
      .toMatchObject({ expired: true, restorePoint: true });
  };
  const makeStandalone = async (f: Fixture, missing: string | null) => {
    const [branch, url] = [git(f.cwd, "branch", "--show-current"), (await f.row()).repoUrl!];
    const clone = `${f.cwd}-clone`;
    git(f.baseCwd, "clone", "--no-local", "--branch", branch, f.baseCwd, clone);
    git(clone, "remote", "set-url", "origin", url);
    git(clone, "fetch", "origin");
    git(f.baseCwd, "worktree", "remove", "--force", f.cwd);
    await fs.rename(clone, f.cwd);
    const packs = path.join(f.cwd, ".git/objects/pack");
    const moved = `${f.cwd}-packs`;
    await fs.rename(packs, moved);
    for (const name of (await fs.readdir(moved)).filter((entry) => entry.endsWith(".pack"))) {
      execFileSync("git", ["-C", f.cwd, "unpack-objects", "-q"], { input: await fs.readFile(path.join(moved, name)) });
    }
    if (missing) await fs.rm(path.join(f.cwd, ".git/objects", missing.slice(0, 2), missing.slice(2)));
    git(f.cwd, "config", "core.repositoryformatversion", "1");
    git(f.cwd, "config", "extensions.madeUpFormat", "true");
  };
  const prepareOwn = async (f: Fixture, cwd: string, executionWorkspaceId = f.workspaceId) => {
    const row = await f.row();
    isRestricted = true;
    await prepareTaskRepository({ companyId: f.companyId, cwd, repoUrl: row.repoUrl, own: await ownTaskRepository(row, f.cwd, [f.baseCwd], { db, executionWorkspaceId }) })
      .finally(() => { isRestricted = false; });
  };
  const loseBranches = async (f: Fixture) => {
    for (const name of ["HEAD", "refs/heads/main"]) await fs.rm(path.join(f.baseCwd, ".git/logs", name), { force: true });
    await fs.rm(path.join(f.baseCwd, ".git/packed-refs"), { force: true });
    await fs.rm(path.join(f.baseCwd, ".git/refs"), { recursive: true });
    await fs.symlink("/made-up/place", path.join(f.baseCwd, ".git/refs"));
  };

  it.each(["the project's repository", "the task's worktree"])("unsaved and ignored files of a task never reach the repository that tasks share, starting from %s", async (start) => {
    const f = await fixture(false, true);
    await commitLocally(f, "local.txt");
    const files = { "private-notes/ignored.txt": "ignored by Git\n", "marker.txt": "not committed\n", "untracked.txt": "not added\n" };
    await fs.mkdir(path.join(f.cwd, "private-notes"), { recursive: true });
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(f.cwd, name), text);
    const blobs = Object.keys(files).map((name) => git(f.cwd, "hash-object", name));
    const head = git(f.baseCwd, "symbolic-ref", "HEAD");
    await save(f);
    if (start.includes("worktree")) {
      expect(await f.reopen()).toMatchObject({ ok: true });
      git(f.baseCwd, "repack", "-adq");
      for (const blob of blobs) expect(() => git(f.baseCwd, "cat-file", "-e", blob)).toThrow();
    }
    await loseBranches(f);
    const seen: string[][] = [];
    vi.mocked(console.warn).mockImplementation((text: unknown) => {
      if (String(text).startsWith("Replaced ")) seen.push([git(f.baseCwd, "symbolic-ref", "HEAD"), git(f.baseCwd, "cat-file", "--batch-check", "--batch-all-objects")]);
    });
    if (start.includes("worktree")) await prepareOwn(f, f.cwd);
    else {
      isRestricted = true;
      expect(await f.reopen()).toMatchObject({ ok: true });
      isRestricted = false;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe(head);
    for (const blob of blobs) expect(seen[0]![1]).not.toContain(blob);
    for (const [name, text] of Object.entries(files)) expect(await fs.readFile(path.join(f.cwd, name), "utf8")).toBe(text);
    vi.unstubAllEnvs();
  });

  it.each([["shared_workspace", "git_worktree"], ["isolated_workspace", "project_primary"]])("a %s task with %s has no repository of its own", async (mode, strategyType) => {
    expect(await ownTaskRepository({ mode, strategyType }, "/made-up/task", ["/made-up/project"])).toBeNull();
    expect(await ownTaskRepository({ mode: "isolated_workspace", strategyType: "git_worktree" }, "/made-up/project", [null, "/made-up/project"])).toBeNull();
    expect(await ownTaskRepository({ mode: "isolated_workspace", strategyType: "git_worktree" }, "/made-up/task", ["/made-up/project"])).not.toBeNull();
  });

  it("leaves a usable repository and its record as they are", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const before = await f.row();
    const { realized, notices } = await prepare(f);
    expect(notices).toBe("");
    expect(realized.branchName).toBe(before.branchName);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    expect(await f.row()).toEqual(before);
  });

  it("keeps local commits and the branch when only the format is too new", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const before = await f.row();
    useNewFormat(f);
    const { realized, notices } = await prepare(f);
    expect(notices).toContain("newer than Paperclip's Git");
    expect(realized.branchName).toBe(before.branchName);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    expect(git(f.cwd, "status", "--porcelain")).toBe("");
    expect(await f.row()).toEqual(before);
  });

  it("settings that a run left behind start nothing when the server prepares the next run", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const before = await f.row();
    const marker = path.join(f.baseCwd, "..", `started-${f.workspaceId}`);
    const hooks = path.join(f.baseCwd, ".git/left-hooks");
    await fs.mkdir(hooks);
    for (const name of ["post-checkout", "reference-transaction", "post-index-change"]) await fs.writeFile(path.join(hooks, name), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git(f.baseCwd, "config", "leftBehind.private.option", "value-of-the-run");
    git(f.baseCwd, "config", "core.fsmonitor", `touch '${marker}'; false`);
    git(f.baseCwd, "config", "core.hooksPath", hooks);
    const { realized, notices } = await prepare(f);
    expect(await fs.access(marker).then(() => true, () => false)).toBe(false);
    expect(notices).toContain("leftbehind.<…>.option");
    expect(notices).not.toMatch(/private|value-of-the-run/);
    expect(realized.branchName).toBe(before.branchName);
    expect(await f.row()).toEqual(before);
    expect((await prepare(f)).notices).toBe("");
    expect(git(f.baseCwd, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "rev-parse", `refs/heads/${before.branchName}`)).toBe(local);
  });

  it("the task's own repository takes a commit that is missing from the last save of this task only", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    await save(f);
    expect(await f.reopen()).toMatchObject({ ok: true });
    const another = randomUUID();
    await db.insert(executionWorkspaces).values({ ...await f.row(), id: another, metadata: {} });
    await makeStandalone(f, local);
    const getObject = vi.spyOn(getStorageService(), "getObject");
    await expect(prepareOwn(f, f.cwd, another)).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    expect(getObject).not.toHaveBeenCalled();
    await prepareOwn(f, f.cwd);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    expect(git(f.cwd, "show", "HEAD:local.txt")).toBe("local.txt");
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("the default branch of a shared repository comes from the remote, not from a save, when its .git file leads to another company", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    await save(f);
    const pushed = git(f.baseCwd, "rev-parse", "refs/remotes/origin/main");
    const other = path.join(resolvePaperclipInstanceRoot(), "projects", randomUUID(), "made-up/repo.git");
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.rename(path.join(f.baseCwd, ".git"), other);
    await fs.writeFile(path.join(f.baseCwd, ".git"), `gitdir: ${other}\n`);
    const getObject = vi.spyOn(getStorageService(), "getObject");
    await prepareOwn(f, f.baseCwd);
    expect(getObject).not.toHaveBeenCalled();
    expect(git(f.baseCwd, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(f.baseCwd, "rev-parse", "HEAD", "refs/heads/main")).toBe(`${pushed}\n${pushed}`);
    expect(() => git(f.baseCwd, "cat-file", "-e", local)).toThrow();
    expect(git(f.baseCwd, "branch", "--list", (await f.row()).branchName!)).toBe("");
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("a task with a submodule that Git cannot use is not saved and not removed, and its Git status names the reason", async () => {
    const f = await fixture(false, true);
    git(f.cwd, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", (await f.row()).repoUrl!, "sub");
    git(f.cwd, "commit", "-m", "sub");
    await fs.writeFile(path.join(f.cwd, "sub/unsaved.txt"), "not committed\n");
    const folder = git(path.join(f.cwd, "sub"), "rev-parse", "--absolute-git-dir");
    await fs.symlink("/made-up/place", path.join(folder, "another"));
    expect(git(f.cwd, "status", "--porcelain")).toBe("M sub");
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    isRestricted = true;
    await expect(serverGit(["-C", f.cwd, "status", "--porcelain"])).rejects.toThrow("a link that leads outside");
    const outcome = await f.expire({ expireBase: false, restorePoint: { storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } });
    isRestricted = false;
    expect(outcome).toMatchObject({ expired: false });
    expect(await fs.readFile(path.join(f.cwd, "sub/unsaved.txt"), "utf8")).toBe("not committed\n");
    expect(git(f.cwd, "status", "--porcelain")).toBe("M sub");
    vi.unstubAllEnvs();
  });

  describe("with a damaged save", () => {
    const damageSave = () => {
      const storage = getStorageService();
      const getObject = storage.getObject.bind(storage);
      return vi.spyOn(storage, "getObject").mockImplementation(async (...args) => ({ ...await getObject(...args), stream: Readable.from([Buffer.from("made up")]) }));
    };

    it.each(["a commit is missing", "its .git file leads to another company"])("a repository that Git cannot use stays in place, and the run stops like in a normal restore, when %s", async (reason) => {
      const f = await fixture(false, true);
      const local = await commitLocally(f, "local.txt");
      await save(f);
      expect(await f.reopen()).toMatchObject({ ok: true });
      await makeStandalone(f, local);
      const target = path.join(f.cwd, ".git");
      if (reason.includes("file")) {
        const other = path.join(resolvePaperclipInstanceRoot(), "projects", randomUUID(), "made-up/repo.git");
        await fs.mkdir(path.dirname(other), { recursive: true });
        await fs.rename(target, other);
        await fs.writeFile(target, `gitdir: ${other}\n`);
      }
      const before = await fs.lstat(target);
      const getObject = damageSave();
      const notices: string[] = [];
      await expect(collectRepositoryNotices(notices, () => prepareOwn(f, f.cwd))).rejects.toMatchObject({ code: "git_cache_restoration_failed", message: expect.stringContaining("The last save of this task is damaged") });
      expect(getObject).toHaveBeenCalledTimes(2);
      expect((await fs.lstat(target)).ino).toBe(before.ino);
      expect(notices.join("")).toContain("did not change it, because the last save of this task is damaged");
      expect(await fs.readFile(path.join(f.cwd, "local.txt"), "utf8")).toBe("local.txt\n");
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("a download that was cut off once is read again", async () => {
      const f = await fixture(false, true);
      const local = await commitLocally(f, "local.txt");
      await save(f);
      expect(await f.reopen()).toMatchObject({ ok: true });
      await makeStandalone(f, local);
      const storage = getStorageService();
      const getObject = storage.getObject.bind(storage);
      vi.spyOn(storage, "getObject").mockImplementationOnce(async (...args) => ({ ...await getObject(...args), stream: Readable.from([Buffer.from("made up")]) }));
      await prepareOwn(f, f.cwd);
      expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it.each([false, true])("a task continues when the save is not needed (new Git folder: %s)", async (isReplaced) => {
      const f = await fixture(false, true);
      const local = await commitLocally(f, "local.txt");
      await save(f);
      expect(await f.reopen()).toMatchObject({ ok: true });
      await makeStandalone(f, null);
      if (!isReplaced) {
        const settings = path.join(f.cwd, ".git/config");
        git(f.baseCwd, "config", "--file", settings, "core.repositoryformatversion", "0");
        git(f.baseCwd, "config", "--file", settings, "--unset", "extensions.madeUpFormat");
      }
      const before = await fs.lstat(path.join(f.cwd, ".git"));
      const getObject = damageSave();
      await prepareOwn(f, f.cwd);
      expect(getObject).not.toHaveBeenCalled();
      expect((await fs.lstat(path.join(f.cwd, ".git"))).ino === before.ino).toBe(!isReplaced);
      expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
  });

  it.each([false, true])("changes nothing, and says so, when the repository that tasks share lost a commit (in a save: %s)", async (isSaved) => {
    const f = await fixture(false, true);
    const lost = await commitLocally(f, "later.txt");
    if (isSaved) {
      await save(f);
      expect(await f.reopen()).toMatchObject({ ok: true });
    }
    await removeObject(f, lost);
    useNewFormat(f);
    const before = await f.row();
    const notices: string[] = [];
    await expect(prepare(f, notices)).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    isRestricted = false;
    expect(notices.join("")).toContain("some of its files or commits are missing");
    expect(await fs.readFile(path.join(f.baseCwd, ".git/config"), "utf8")).toContain("madeUpFormat");
    expect(await fs.readFile(path.join(f.cwd, "later.txt"), "utf8")).toBe("later.txt\n");
    expect(await f.row()).toEqual(before);
    vi.unstubAllEnvs();
  });

  it("a closed workspace with a save reopens when its base repository cannot be used, and no database transaction waits for it", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    expect(await f.expire({ expireBase: false, restorePoint: { storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } })).toMatchObject({ expired: true });
    const branch = (await f.row()).branchName;
    useNewFormat(f);
    isRestricted = true;
    let isInTransaction = false;
    const transaction = db.transaction.bind(db);
    const starts: boolean[] = [];
    vi.spyOn(db, "transaction").mockImplementation((async (work: never, ...rest: never[]) => {
      isInTransaction = true;
      return await transaction(work, ...rest).finally(() => { isInTransaction = false; });
    }) as never);
    vi.mocked(console.warn).mockImplementation((text: unknown) => { if (String(text).startsWith("Replaced ")) starts.push(isInTransaction); });
    expect(await f.reopen()).toMatchObject({ ok: true });
    isRestricted = false;
    expect(starts).toEqual([false]);
    expect((await f.row()).branchName).toBe(branch);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["a folder that gets its first repository", "a project folder that gets a clone"])("completes a replacement that stopped before it makes another repository (%s)", async (place) => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const target = path.join(await fs.realpath(f.baseCwd), ".git");
    const kept = path.join(resolvePaperclipInstanceRoot(), "replaced-repositories", f.companyId, `${Date.now()}-made`);
    await fs.mkdir(path.join(kept, "new"), { recursive: true });
    await fs.cp(target, path.join(kept, "old"), { recursive: true });
    await fs.rename(target, path.join(kept, "new/.git"));
    await fs.writeFile(path.join(kept, "target"), target);
    isRestricted = true;
    if (place.startsWith("a folder")) await addRepositoryWhenFolderHasNone(f.baseCwd);
    else expect(await materializeManagedProjectWorkspace(f.baseCwd, { repoUrl: "https://example.test/made/repo.git" })).toEqual({ cwd: f.baseCwd, warning: null });
    isRestricted = false;
    expect(() => git(f.baseCwd, "cat-file", "-e", local)).not.toThrow();
  });

  it.each([["lost settings", false], ["lost settings and a missing commit", true]])("a project that changes to another repository with the same name never continues in the old one (%s)", async (_name, isCommitMissing) => {
    const f = await fixture(false, true);
    const addresses = await Promise.all(["org-a", "org-b"].map(async (owner) => {
      const folder = path.join(f.baseCwd, "..", `remotes-${f.projectId}`, owner, "repo.git");
      await fs.mkdir(folder, { recursive: true });
      git(folder, "init", "-b", "main");
      await fs.writeFile(path.join(folder, "owner.txt"), owner);
      git(folder, "add", ".");
      git(folder, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", owner);
      return `file://${folder}`;
    }));
    const project = { companyId: f.companyId, projectId: randomUUID() };
    const first = await ensureManagedProjectWorkspace({ ...project, repoUrl: addresses[0]! });
    await fs.writeFile(path.join(first.cwd, "local.txt"), "local");
    git(first.cwd, "add", ".");
    git(first.cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "local");
    const local = git(first.cwd, "rev-parse", "HEAD");
    const object = path.join(first.cwd, ".git/objects", local.slice(0, 2), local.slice(2));
    if (isCommitMissing) await fs.rm(object);
    await fs.writeFile(path.join(first.cwd, ".git/config"), "[broken");
    isRestricted = true;
    const second = await ensureManagedProjectWorkspace({ ...project, repoUrl: addresses[1]! });
    const again = await ensureManagedProjectWorkspace({ ...project, repoUrl: addresses[1]! });
    isRestricted = false;
    expect(second.cwd).not.toBe(first.cwd);
    expect(again.cwd).toBe(second.cwd);
    expect(await fs.readFile(path.join(second.cwd, "owner.txt"), "utf8")).toBe("org-b");
    expect(git(second.cwd, "remote", "get-url", "origin")).toBe(addresses[1]);
    if (isCommitMissing) expect(await fs.readFile(path.join(first.cwd, ".git/config"), "utf8")).toBe("[broken");
    else {
      expect(git(first.cwd, "remote", "get-url", "origin")).toBe(addresses[0]);
      expect(git(first.cwd, "rev-parse", "HEAD")).toBe(local);
    }
  });

  it("changes nothing while the storage of the save is not available", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const storage = getStorageService();
    await save(f);
    expect(await f.reopen()).toMatchObject({ ok: true });
    await makeStandalone(f, local);
    const before = await f.row();
    const down = new Error("down");
    recordStorageFailure(down, { provider: "s3", operation: "read_object_body", errorCode: "SlowDown", httpStatus: 503, requestId: null, attempts: 3 });
    vi.spyOn(storage, "getObject").mockRejectedValue(down);
    await expect(prepareOwn(f, f.cwd)).rejects.toThrow("down");
    expect(await fs.readFile(path.join(f.cwd, ".git/config"), "utf8")).toContain("madeUpFormat");
    expect(await f.row()).toEqual(before);
    vi.restoreAllMocks();
    await prepareOwn(f, f.cwd);
    expect(git(f.cwd, "branch", "--show-current")).toBe(before.branchName);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    vi.unstubAllEnvs();
  });
});
