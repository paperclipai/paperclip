import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executionWorkspaces } from "@paperclipai/db";
import { recordStorageFailure } from "../storage/failure-diagnostics.js";
import { getStorageService } from "../storage/index.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { addRepositoryWhenFolderHasNone, materializeManagedProjectWorkspace } from "../services/managed-repository-checkout.js";
import { collectRepositoryNotices, prepareTaskRepository } from "../services/task-repository-preparation.js";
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

  it("takes a commit that is missing from the last save", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    expect(await f.expire({ expireBase: false, restorePoint: { storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } }))
      .toMatchObject({ expired: true, restorePoint: true });
    expect(await f.reopen()).toMatchObject({ ok: true });
    const branch = (await f.row()).branchName;
    await removeObject(f, local);
    useNewFormat(f);
    const { realized, notices } = await prepare(f);
    expect(notices).not.toContain("Not readable");
    expect(realized.branchName).toBe(branch);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    expect(git(f.cwd, "show", "HEAD:local.txt")).toBe("local.txt");
    vi.unstubAllEnvs();
  });

  it("changes nothing, and says so, when a commit is in no save", async () => {
    const f = await fixture(false, true);
    const lost = await commitLocally(f, "later.txt");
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
  });

  it("does not read the save of another workspace with the same repository", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    expect(await f.expire({ expireBase: false, restorePoint: { storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } })).toMatchObject({ expired: true });
    expect(await f.reopen()).toMatchObject({ ok: true });
    const row = (await f.row());
    const another = randomUUID();
    await db.insert(executionWorkspaces).values({ ...row, id: another, metadata: {} });
    await removeObject(f, local);
    useNewFormat(f);
    isRestricted = true;
    const getObject = vi.spyOn(getStorageService(), "getObject");
    await expect(prepareTaskRepository({ companyId: f.companyId, cwd: f.baseCwd, repoUrl: row.repoUrl, saved: { db, executionWorkspaceId: another } })).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    expect(getObject).not.toHaveBeenCalled();
    await prepareTaskRepository({ companyId: f.companyId, cwd: f.baseCwd, repoUrl: row.repoUrl, saved: { db, executionWorkspaceId: f.workspaceId } });
    isRestricted = false;
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    vi.restoreAllMocks();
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

  it("changes nothing while the storage of the save is not available", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const storage = getStorageService();
    expect(await f.expire({ expireBase: false, restorePoint: { storage, notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } })).toMatchObject({ expired: true });
    expect(await f.reopen()).toMatchObject({ ok: true });
    await removeObject(f, local);
    useNewFormat(f);
    const before = await f.row();
    const down = new Error("down");
    recordStorageFailure(down, { provider: "s3", operation: "read_object_body", errorCode: "SlowDown", httpStatus: 503, requestId: null, attempts: 3 });
    vi.spyOn(storage, "getObject").mockRejectedValue(down);
    await expect(prepare(f)).rejects.toThrow("down");
    expect(git(f.baseCwd, "config", "--file", path.join(f.baseCwd, ".git/config"), "extensions.madeUpFormat")).toBe("true");
    expect(await f.row()).toEqual(before);
    vi.restoreAllMocks();
    expect((await prepare(f)).realized.branchName).toBe(before.branchName);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    vi.unstubAllEnvs();
  });
});
