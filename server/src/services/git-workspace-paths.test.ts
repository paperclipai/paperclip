import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_REPOSITORY_STAGING_PATTERN } from "@paperclipai/adapter-utils/git-workspace-sync";
import { materializeIsolatedTaskDirectory } from "./isolated-task-directory.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { isolatedTaskSourceIdentity } from "./workspace-source-lock.js";
import { managedClonePrefix, workspaceGitOptions } from "./git-workspace-paths.js";
import { isHostedTaskFolder, permittedHostFolder, setManagedSandboxFloorSettings } from "./managed-sandbox-host-floor.js";
import { materializeFreshWorkspaceSeed } from "./fresh-workspace-seed.js";
import { findNativeChatWorkspaceScope, nativeChatWorkspaceCwd } from "./native-runtime/native-chat-workspace.js";

vi.mock("./fresh-workspace-continuation.js", () => ({}));
vi.mock("./workspace-git-operation-scheduler.js", () => ({}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const identity = {
  companyId: "10000000-0000-4000-8000-000000000001",
  issueId: "20000000-0000-4000-8000-000000000002",
  attemptId: "30000000-0000-4000-8000-000000000003",
};

describe("repository seed directories", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "pc-seed-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it("shortens Windows repository attempts without truncating the run identity", async () => {
    const seed = { ...identity, repositorySeed: true };
    const root = await materializeIsolatedTaskDirectory(seed);
    const relative = path.relative(resolvePaperclipInstanceRoot(), root);
    expect(relative.split(path.sep)).toEqual(["wa", identity.companyId, identity.issueId, expect.stringMatching(/^[0-9a-z]{25}$/)]);
    expect(relative.length).toBeLessThan(106);
    expect(await isolatedTaskSourceIdentity(identity.companyId, root)).toBe(identity.issueId);
    await expect(isolatedTaskSourceIdentity("other-company", root)).rejects.toThrow("workspace_source_company_mismatch");
    expect(await materializeIsolatedTaskDirectory(seed)).toBe(root);
    expect(await materializeIsolatedTaskDirectory({ ...seed, attemptId: identity.attemptId.slice(0, -1) + "4" })).not.toBe(root);
  });

  it("recognizes only the matching hosted task in a compact seed", async () => {
    const restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try {
      const root = await materializeIsolatedTaskDirectory({ ...identity, repositorySeed: true });
      const folder = path.join(root, "workspace");
      await mkdir(folder);
      expect(await permittedHostFolder(folder, identity)).toBe(folder);
      expect(await isHostedTaskFolder(folder, identity)).toBe(true);
      expect(await isHostedTaskFolder(folder, { ...identity, issueId: "other" })).toBe(false);
      expect(await isHostedTaskFolder(folder, { ...identity, companyId: "other" })).toBe(false);
      expect(await permittedHostFolder(folder, { companyId: "other" })).toBeNull();
      for (const invalid of [root, path.join(root, "seed.json"), path.join(path.dirname(root), "bad", "workspace")]) {
        expect(await permittedHostFolder(invalid, identity)).toBeNull();
        expect(await isHostedTaskFolder(invalid, identity)).toBe(false);
      }
    } finally {
      restore();
    }
  });

  it("keeps an existing standard directory and rejects ambiguous roots", async () => {
    const legacy = await materializeIsolatedTaskDirectory(identity);
    expect(legacy).toContain("isolated-workspace-attempts");
    const seed = { ...identity, repositorySeed: true };
    expect(await materializeIsolatedTaskDirectory(seed)).toBe(legacy);
    const key = BigInt("0x" + identity.attemptId.replaceAll("-", "")).toString(36).padStart(25, "0");
    await mkdir(path.join(resolvePaperclipInstanceRoot(), "wa", identity.companyId, identity.issueId, key), { recursive: true });
    await expect(materializeIsolatedTaskDirectory(seed)).rejects.toThrow("Ambiguous");
  });

  it("keeps standard paths for new attempts on other platforms", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(await materializeIsolatedTaskDirectory({ ...identity, repositorySeed: true })).toContain("isolated-workspace-attempts");
  });

  it("reopens a seeded attempt only with a matching full receipt", async () => {
    const root = await materializeIsolatedTaskDirectory({ ...identity, repositorySeed: true });
    const destination = path.join(root, "workspace");
    await mkdir(destination);
    const input = { companyId: identity.companyId, issueId: identity.issueId, runId: identity.attemptId, sourceCwd: home };
    const receipt = path.join(root, "seed.json");
    await writeFile(receipt, JSON.stringify(input));
    const beforeCopy = vi.fn();
    expect(await materializeFreshWorkspaceSeed({ ...input, beforeCopy })).toBe(destination);
    expect(beforeCopy).not.toHaveBeenCalled();
    await writeFile(receipt, JSON.stringify({ ...input, runId: identity.issueId }));
    await expect(materializeFreshWorkspaceSeed(input)).rejects.toThrow("receipt changed");
  });

  it("rejects a compact namespace redirected outside the instance", async () => {
    const instance = resolvePaperclipInstanceRoot();
    await mkdir(instance, { recursive: true });
    const outside = path.join(home, "other");
    await mkdir(outside);
    await symlink(outside, path.join(instance, "wa"), "junction");
    await expect(materializeIsolatedTaskDirectory({ ...identity, repositorySeed: true })).rejects.toThrow("private directory");
  });

  it("keeps the existing compact attempt when the host platform changes", async () => {
    const seed = { ...identity, repositorySeed: true };
    const root = await materializeIsolatedTaskDirectory(seed);
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(await materializeIsolatedTaskDirectory(seed)).toBe(root);
  });

  it("binds a native project chat to its exact compact seed before and after a platform change", async () => {
    const root = await materializeIsolatedTaskDirectory({ ...identity, repositorySeed: true });
    const cwd = path.join(root, "workspace");
    const issue = { id: identity.issueId, originKind: "chat_channel", configuredProjectId: "project",
      boundSourceIssueId: identity.issueId, boundCwd: cwd };
    const query = { select: () => query, from: () => query, leftJoin: () => query, where: () => query, limit: async () => [issue] };
    const db = query as unknown as Parameters<typeof findNativeChatWorkspaceScope>[0];
    const input = { ...identity, instanceRoot: resolvePaperclipInstanceRoot(), adapterType: "paperclip_runner",
      environmentDriver: "local", agentId: "agent" };
    const fresh = (await findNativeChatWorkspaceScope(db, { ...input, freshAttemptId: identity.attemptId }))!;
    expect(nativeChatWorkspaceCwd(fresh, null, false)).toBe(cwd);
    expect(nativeChatWorkspaceCwd({ ...fresh, freshAttemptId: identity.issueId }, null, false)).toBeNull();
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    const scope = (await findNativeChatWorkspaceScope(db, input))!;
    const workspace = { companyId: identity.companyId, projectId: "project", sourceIssueId: identity.issueId,
      mode: "isolated_workspace", strategyType: "project_primary", status: "active", cwd, providerRef: cwd };
    expect(nativeChatWorkspaceCwd(scope, workspace, true)).toBe(cwd);
    expect((await findNativeChatWorkspaceScope(db, { ...input, freshAttemptId: identity.attemptId }))!.taskRoot).toBe(cwd);
    for (const taskRoot of [root, path.join(cwd, "nested"), cwd.replace(identity.companyId, "other"),
      cwd.replace(identity.issueId, "other"), cwd.replace(path.basename(root), "z".repeat(25)), cwd.replace(path.basename(root), "1")]) {
      expect(nativeChatWorkspaceCwd({ ...scope, taskRoot }, { ...workspace, cwd: taskRoot, providerRef: taskRoot }, true)).toBeNull();
    }
    expect(nativeChatWorkspaceCwd({ ...scope, projectId: null }, null, false)).toBeNull();
  });

  it("enables long paths at Git startup and for later checkout commands only on Windows", () => {
    expect(workspaceGitOptions("win32")).toEqual(["-c", "core.longpaths=true"]);
    expect(workspaceGitOptions("linux")).toEqual([]);
    expect(workspaceGitOptions("darwin")).toEqual([]);
  });

  it("keeps interrupted Windows clones discoverable by workspace sync", async () => {
    const cwd = path.join(home, "long-repository-name");
    const staging = await mkdtemp(path.join(home, managedClonePrefix(cwd, "win32")));
    expect(path.basename(staging)).toMatch(PROJECT_REPOSITORY_STAGING_PATTERN);
    expect(path.basename(staging)).toHaveLength(14);
    expect(managedClonePrefix(cwd, "linux")).toBe("long-repository-name.clone-");
  });
});
