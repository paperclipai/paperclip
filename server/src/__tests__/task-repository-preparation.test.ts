import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

  it("stops with a clear error, and changes nothing, when the format is too new", async () => {
    const f = await fixture(false, true);
    const local = await commitLocally(f, "local.txt");
    const before = await f.row();
    git(f.baseCwd, "config", "core.repositoryformatversion", "1");
    git(f.baseCwd, "config", "extensions.madeUpFormat", "true");
    await expect(prepare(f)).rejects.toMatchObject({ code: "workspace_repository_unreadable" });
    isRestricted = false;
    git(f.baseCwd, "config", "--file", path.join(f.baseCwd, ".git/config"), "--unset", "extensions.madeUpFormat");
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(local);
    expect(await f.row()).toEqual(before);
  });
});
