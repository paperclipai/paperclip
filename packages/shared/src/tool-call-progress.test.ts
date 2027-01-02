import { describe, expect, it } from "vitest";
import {
  directAppDisplayName,
  directAppToolName,
  NATIVE_APP_TOOL_NAME_MAX_LENGTH,
  nativeAppToolDigest,
} from "./tool-call-progress.js";

describe("connected-app native tool naming", () => {
  it("caps directAppDisplayName and directAppToolName so mcp_paperclip_ stays within 64 chars", () => {
    expect(NATIVE_APP_TOOL_NAME_MAX_LENGTH).toBe(50);
    const inputs = [
      "app_linear_1234567890ab",
      "app_mcp_app_galle_create_pull_request_0123456789ab",
      "app_mcp_github_create_issue_reply_0123456789ab",
      "app_long_application_key_action_name_with_a_long_suffix_1234567890ab",
      "app___0123456789ab",
    ];
    for (const nativeName of inputs) {
      const displayName = directAppDisplayName(nativeName);
      const directName = directAppToolName(nativeName, "fedcba9876543210".repeat(4));
      expect(displayName.length).toBeLessThanOrEqual(36);
      expect(directName.length).toBeLessThanOrEqual(NATIVE_APP_TOOL_NAME_MAX_LENGTH);
      expect(`mcp_paperclip_${directName}`.length).toBeLessThanOrEqual(64);
      expect(nativeAppToolDigest(displayName)).toBe(nativeAppToolDigest(nativeName));
      expect(nativeAppToolDigest(directName)).toBe(nativeAppToolDigest(nativeName));
    }
  });

  it("extracts the 12-hex gateway digest across legacy, direct, and prefixed native tool names", () => {
    expect(nativeAppToolDigest("app_mcp_app_galle_create_pull_request_0123456789ab")).toBe("0123456789ab");
    expect(nativeAppToolDigest("mcp_paperclip_app_create_pull_request_0123456789ab_vfedcba987654")).toBe(
      "0123456789ab",
    );
    expect(
      nativeAppToolDigest("mcp__paperclip__app_mcp_app_gallery_gith_create_pull_request_0123456789ab"),
    ).toBe("0123456789ab");
    expect(nativeAppToolDigest("fooapp_bar_0123456789ab")).toBeNull();
    expect(nativeAppToolDigest("paperclip_finish")).toBeNull();
    expect(nativeAppToolDigest(null)).toBeNull();
  });
});
