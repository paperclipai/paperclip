import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertHostProcessAllowed, hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import { materializeManagedProjectWorkspace } from "./managed-repository-checkout.js";
import {
  assertManagedSandboxAllowsHostWorkspaceCommand,
  assertManagedSandboxAllowsHostWorkspaceFolder,
  assertRepositorySourceAllowed,
  hostCommandsRestricted,
  managedSandboxFloorActive,
  permittedHostFolder,
  setManagedSandboxFloorSettings,
} from "./managed-sandbox-host-floor.js";
/** Cloud managed instances run workspace commands in the managed sandbox. */
const mockIsCloudManagedInstance = vi.hoisted(() => vi.fn());
vi.mock("./cloud-instance.js", () => ({ isCloudManagedInstance: mockIsCloudManagedInstance }));

const settings = (enableManagedSandboxOnly: boolean) => ({
  getExperimental: async () => ({ enableManagedSandboxOnly }),
});

let root: string;
let restore: () => void;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "managed-sandbox-floor-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  mockIsCloudManagedInstance.mockReturnValue(false);
  restore = setManagedSandboxFloorSettings(settings(false));
});
afterEach(async () => {
  restore();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe("managed sandbox requirement", () => {
  it.each([
    { cloud: true, setting: false, required: true },
    { cloud: false, setting: true, required: true },
    { cloud: false, setting: false, required: false },
  ])("is the same for routes, server spawns and adapters: %o", async ({ cloud, setting, required }) => {
    mockIsCloudManagedInstance.mockReturnValue(cloud);
    restore = setManagedSandboxFloorSettings(settings(setting));
    expect(await managedSandboxFloorActive(settings(setting))).toBe(required);
    expect(await hostCommandsRestricted()).toBe(required);
    expect(await hostProcessesRestricted()).toBe(required);
    if (required) await expect(assertHostProcessAllowed()).rejects.toMatchObject({ code: "managed_sandbox_host_process_unavailable" });
    else await expect(assertHostProcessAllowed()).resolves.toBeUndefined();
  });

  it("refuses a host folder or command, and still allows clearing and stopping", async () => {
    mockIsCloudManagedInstance.mockReturnValue(true);
    for (const patch of [{ cwd: "/srv/example" }, { providerRef: "/srv/example" }]) {
      await expect(assertManagedSandboxAllowsHostWorkspaceFolder(settings(false), patch)).rejects.toMatchObject({ status: 422 });
    }
    await expect(assertManagedSandboxAllowsHostWorkspaceCommand(settings(false), "run")).rejects.toMatchObject({ status: 403 });
    await expect(assertManagedSandboxAllowsHostWorkspaceFolder(settings(false), { cwd: null, providerRef: null })).resolves.toBeUndefined();
    await expect(assertManagedSandboxAllowsHostWorkspaceCommand(settings(false), "stop")).resolves.toBeUndefined();
  });
});

describe("permittedHostFolder", () => {
  const owner = { companyId: "company-1", agentId: "agent-1" };
  const instance = () => path.join(root, "instances", "default");

  it("returns any folder unchanged when the managed sandbox is not required", async () => {
    expect(await permittedHostFolder("/srv/example", owner)).toBe("/srv/example");
  });

  it("keeps only folders Paperclip made for this company or agent", async () => {
    mockIsCloudManagedInstance.mockReturnValue(true);
    for (const kept of ["projects/company-1/p/repo", "isolated-workspaces/company-1/task", "workspaces/agent-1"]) {
      const folder = path.join(instance(), kept);
      expect(await permittedHostFolder(folder, owner), kept).toBe(folder);
    }
    for (const dropped of ["projects/company-1", "projects/company-2/p/repo", "projects/company-1/../company-2/p", "workspaces/agent-2", "."]) {
      expect(await permittedHostFolder(path.join(instance(), dropped), owner), dropped).toBeNull();
    }
    expect(await permittedHostFolder("/srv/example", owner)).toBeNull();
  });

  it("resolves links before deciding", async () => {
    mockIsCloudManagedInstance.mockReturnValue(true);
    const outside = path.join(root, "outside");
    const parent = path.join(instance(), "projects", "company-1");
    await fs.mkdir(outside);
    await fs.mkdir(parent, { recursive: true });
    await fs.symlink(outside, path.join(parent, "link"));
    expect(await permittedHostFolder(path.join(parent, "link"), owner)).toBeNull();
    expect(await permittedHostFolder(path.join(parent, "link", "not-created-yet"), owner)).toBeNull();
  });
});

describe("repository sources", () => {
  it("never passes a ref that Git would read as an option", async () => {
    await expect(materializeManagedProjectWorkspace(path.join(root, "target"), {
      repoUrl: "https://example.test/repo.git", repoRef: "--quiet",
    })).rejects.toThrow('must not start with "-"');
  });

  it.each(["/srv/example/repo", "file:///srv/example/repo", "ext::example", "-x@host:path"])("prepares only network repositories when the managed sandbox is required: %s", async (repoUrl) => {
    mockIsCloudManagedInstance.mockReturnValue(true);
    await expect(materializeManagedProjectWorkspace(path.join(root, "target"), { repoUrl }))
      .rejects.toThrow("only from a network URL");
  });

  it("treats a hyphen-leading scp-like source as non-network while keeping a normal one", async () => {
    mockIsCloudManagedInstance.mockReturnValue(true);
    await expect(assertRepositorySourceAllowed("-x@host:path")).rejects.toThrow("only from a network URL");
    await expect(assertRepositorySourceAllowed("git@host:example/repo.git")).resolves.toBeUndefined();
  });
});

describe("host process restriction wiring", () => {
  it("is installed when the floor module loads and stays cloud-aware with no settings source", async () => {
    mockIsCloudManagedInstance.mockReturnValue(true);
    restore = setManagedSandboxFloorSettings(null);
    expect(await hostProcessesRestricted()).toBe(true);
    mockIsCloudManagedInstance.mockReturnValue(false);
    expect(await hostProcessesRestricted()).toBe(false);
  });
});
