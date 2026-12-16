import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { materializeIsolatedTaskDirectory } from "./isolated-task-directory.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { isolatedTaskSourceIdentity } from "./workspace-source-lock.js";
import { workspaceGitOptions } from "./git-workspace-paths.js";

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

  it("enables long paths at Git startup and for later checkout commands only on Windows", () => {
    expect(workspaceGitOptions("win32")).toEqual(["-c", "core.longpaths=true"]);
    expect(workspaceGitOptions("linux")).toEqual([]);
    expect(workspaceGitOptions("darwin")).toEqual([]);
  });
});
