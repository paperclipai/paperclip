import { describe, expect, it } from "vitest";
import {
  updateAgentPermissionGrantSchema,
  updateCompanyMemberWithPermissionsSchema,
  updateMemberPermissionsSchema,
  updateCurrentUserProfileSchema,
} from "@paperclipai/shared";

describe("access validators", () => {
  it("accepts HTTP(S) and Paperclip asset image URLs", () => {
    expect(updateCurrentUserProfileSchema.safeParse({
      name: "Ada Lovelace",
      image: "https://example.com/avatar.png",
    }).success).toBe(true);
    expect(updateCurrentUserProfileSchema.safeParse({
      name: "Ada Lovelace",
      image: "/api/assets/avatar/content",
    }).success).toBe(true);
  });

  it("rejects data URI profile images", () => {
    expect(updateCurrentUserProfileSchema.safeParse({
      name: "Ada Lovelace",
      image: "data:image/png;base64,AAAA",
    }).success).toBe(false);
  });

  it("defaults omitted combined member grants to an empty list", () => {
    const result = updateCompanyMemberWithPermissionsSchema.parse({
      membershipRole: "operator",
    });

    expect(result.grants).toEqual([]);
  });

  it("refuses the instance-admin-only host-command key in the generic grant writers", () => {
    const grants = [{ permissionKey: "agents:configure_host_commands", scope: null }];
    expect(updateMemberPermissionsSchema.safeParse({ grants }).success).toBe(false);
    expect(updateCompanyMemberWithPermissionsSchema.safeParse({ membershipRole: "operator", grants }).success).toBe(false);
    expect(updateAgentPermissionGrantSchema.safeParse({ permissionKey: "agents:configure_host_commands", enabled: true }).success)
      .toBe(false);
    expect(updateAgentPermissionGrantSchema.safeParse({ permissionKey: "tasks:retry", enabled: true }).success).toBe(true);
  });
});
