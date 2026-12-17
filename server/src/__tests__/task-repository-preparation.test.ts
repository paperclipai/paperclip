import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { executionWorkspaces } from "@paperclipai/db";
import { recordStorageFailure } from "../storage/failure-diagnostics.js";
import { getStorageService } from "../storage/index.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { collectRepositoryNotices } from "../services/task-repository-preparation.js";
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
    endSettings = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: isRestricted }) } as never);
  });
  afterEach(() => endSettings());

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const prepare = async (f: Fixture) => {
    isRestricted = true;
    const notices: string[] = [];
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

  it("continues on a new branch, and saves its name everywhere, when a commit is in no save", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
    const f = await fixture(false, true);
    await commitLocally(f, "local.txt");
    expect(await f.expire({ expireBase: false, restorePoint: { storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true } }))
      .toMatchObject({ expired: true });
    expect(await f.reopen()).toMatchObject({ ok: true });
    const before = await f.row();
    const lost = await commitLocally(f, "later.txt");
    await removeObject(f, lost);
    useNewFormat(f);
    const { realized, notices } = await prepare(f);
    const branch = git(f.cwd, "branch", "--show-current");
    expect(branch).toMatch(new RegExp(`^${before.branchName}-new-`));
    expect(notices).toContain(`continues on the new branch ${branch}`);
    expect(realized.branchName).toBe(branch);
    const after = await f.row();
    expect(after.branchName).toBe(branch);
    expect(after.metadata).toEqual({ ...before.metadata, gitCacheRestoration: { ...before.metadata!.gitCacheRestoration as object, branchName: branch } });
    expect(git(f.baseCwd, "for-each-ref", `refs/heads/${before.branchName}`)).toBe("");
    expect(await fs.readFile(path.join(f.cwd, "later.txt"), "utf8")).toBe("later.txt\n");
    const again = await prepare(f);
    expect(again.notices).toBe("");
    expect(again.realized.branchName).toBe(branch);
    vi.unstubAllEnvs();
  });

  it("does not touch another company's workspace with the same branch name", async () => {
    const f = await fixture(false, true);
    const other = await fixture(false, true);
    await removeObject(f, await commitLocally(f, "later.txt"));
    useNewFormat(f);
    const before = await other.row();
    await prepare(f);
    expect(await other.row()).toEqual(before);
    expect((await f.row()).branchName).not.toBe(before.branchName);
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
