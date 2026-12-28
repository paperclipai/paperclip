import { afterEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({
  managed: false,
  loadCurrentCloudOwnerAuthority: vi.fn(async (userId: string) => ({ userId, role: "owner" })),
  isCurrentCloudOwnerInstanceAdmin: vi.fn(async () => true),
}));

vi.mock("../services/cloud-instance.js", () => ({ isCloudManagedInstance: () => cloud.managed }));
vi.mock("../services/cloud-tenant-authority.js", () => ({
  loadCurrentCloudOwnerAuthority: cloud.loadCurrentCloudOwnerAuthority,
  isCurrentCloudOwnerInstanceAdmin: cloud.isCurrentCloudOwnerInstanceAdmin,
}));

const { agentHostCommandGrantApplies, hostCommandGrantInstanceAdminCheck } = await import("../services/agent-host-command-grant.js");

const db = {} as never;
const actor = { type: "agent", agentId: "agent-1", keyScope: { kind: "standard" } };
const grant = { grantedByUserId: "owner-1", scope: null };

describe("host-command grant instance-admin check", () => {
  afterEach(() => {
    cloud.managed = false;
    vi.clearAllMocks();
  });

  it("applies a grant that a Cloud owner saved, from Cloud's current authority, with no saved role", async () => {
    cloud.managed = true;
    const readSavedRole = vi.fn(async () => false);

    const applies = await agentHostCommandGrantApplies({
      actor, grant, isInstanceAdmin: hostCommandGrantInstanceAdminCheck(db, readSavedRole),
    });

    expect(applies).toBe(true);
    expect(cloud.loadCurrentCloudOwnerAuthority).toHaveBeenCalledWith("owner-1");
    expect(readSavedRole).not.toHaveBeenCalled();
  });

  it("refuses the grant on Cloud once the saver is no longer an elevated owner", async () => {
    cloud.managed = true;
    cloud.isCurrentCloudOwnerInstanceAdmin.mockResolvedValueOnce(false);

    const applies = await agentHostCommandGrantApplies({
      actor, grant, isInstanceAdmin: hostCommandGrantInstanceAdminCheck(db, async () => true),
    });

    expect(applies).toBe(false);
  });

  it("reads the saved instance-admin role off Cloud", async () => {
    const readSavedRole = vi.fn(async (userId: string) => userId === "owner-1");

    const applies = await agentHostCommandGrantApplies({
      actor, grant, isInstanceAdmin: hostCommandGrantInstanceAdminCheck(db, readSavedRole),
    });

    expect(applies).toBe(true);
    expect(readSavedRole).toHaveBeenCalledWith("owner-1");
    expect(cloud.loadCurrentCloudOwnerAuthority).not.toHaveBeenCalled();
  });
});
