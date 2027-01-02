import { describe, expect, it } from "vitest";
import { actionPermissionMutation, quarantinedReviewMutation } from "./action-permissions";
import { finishAppPermissions } from "./useConnectionPermissionSave";

describe("actionPermissionMutation", () => {
  const enabled = new Set(["a", "b", "c"]);
  const askFirst = new Set(["b"]);

  it("sets every action in a group at once", () => {
    expect(actionPermissionMutation(["a", "b", "c"], "ask", enabled, askFirst)).toEqual({
      enabled: new Set(["a", "b", "c"]),
      askFirst: new Set(["a", "b", "c"]),
    });
    expect(actionPermissionMutation(["a", "b", "c"], "off", enabled, askFirst)).toEqual({
      enabled: new Set(),
      askFirst: new Set(),
    });
    expect(actionPermissionMutation(["a", "b", "c"], "allowed", new Set(), askFirst)).toEqual({
      enabled: new Set(["a", "b", "c"]),
      askFirst: new Set(),
    });
  });

  it("leaves actions outside the group alone", () => {
    expect(actionPermissionMutation(["a"], "off", enabled, askFirst)).toEqual({
      enabled: new Set(["b", "c"]),
      askFirst: new Set(["b"]),
    });
  });
});

describe("quarantinedReviewMutation", () => {
  const quarantined = [
    { id: "gen-video", riskLevel: "write" as const },
    { id: "del-asset", riskLevel: "destructive" as const },
    { id: "list-info", riskLevel: "read" as const },
  ];

  it("applies recommended Ask-first defaults when enabling quarantined write/destructive actions for Higgsfield", () => {
    expect(quarantinedReviewMutation({
      quarantined,
      allowedIds: ["gen-video", "del-asset", "list-info"],
      enabledIds: new Set(["existing"]),
      askFirstIds: new Set(),
      appSlug: "higgsfield",
      methodKey: "mcp-oauth",
    })).toEqual({
      enabled: new Set(["existing", "gen-video", "del-asset", "list-info"]),
      askFirst: new Set(["gen-video", "del-asset"]),
      reviewed: new Set(["gen-video", "del-asset", "list-info"]),
    });
  });

  it("applies recommended Ask-first defaults when enabling quarantined write/destructive actions for X", () => {
    expect(quarantinedReviewMutation({
      quarantined,
      allowedIds: ["gen-video", "del-asset", "list-info"],
      enabledIds: new Set(["existing"]),
      askFirstIds: new Set(),
      appSlug: "x",
      methodKey: "customer-write-oauth",
    })).toEqual({
      enabled: new Set(["existing", "gen-video", "del-asset", "list-info"]),
      askFirst: new Set(["gen-video", "del-asset"]),
      reviewed: new Set(["gen-video", "del-asset", "list-info"]),
    });
  });

  it("applies recommended Ask-first defaults when enabling quarantined write/destructive actions for Webshare", () => {
    expect(quarantinedReviewMutation({
      quarantined,
      allowedIds: ["gen-video", "del-asset", "list-info"],
      enabledIds: new Set(["existing"]),
      askFirstIds: new Set(),
      appSlug: "webshare",
      methodKey: "mcp-oauth",
    })).toEqual({
      enabled: new Set(["existing", "gen-video", "del-asset", "list-info"]),
      askFirst: new Set(["gen-video", "del-asset"]),
      reviewed: new Set(["gen-video", "del-asset", "list-info"]),
    });
  });

  it("leaves Ask-first empty when the connector has no recommended Ask-first risk levels", () => {
    expect(quarantinedReviewMutation({
      quarantined,
      allowedIds: ["gen-video", "list-info"],
      enabledIds: new Set(),
      askFirstIds: new Set(),
      appSlug: "notion",
      methodKey: "mcp-oauth",
    })).toEqual({
      enabled: new Set(["gen-video", "list-info"]),
      askFirst: new Set(),
      reviewed: new Set(["gen-video", "del-asset", "list-info"]),
    });
  });

  it("preserves existing Ask-first choices when re-approving a changed tool and drops Ask-first when rejected", () => {
    expect(quarantinedReviewMutation({
      quarantined,
      allowedIds: ["gen-video"],
      enabledIds: new Set(["existing", "gen-video", "del-asset"]),
      askFirstIds: new Set(["existing", "gen-video", "del-asset"]),
      appSlug: "notion",
      methodKey: "mcp-oauth",
    })).toEqual({
      enabled: new Set(["existing", "gen-video"]),
      askFirst: new Set(["existing", "gen-video"]),
      reviewed: new Set(["gen-video", "del-asset", "list-info"]),
    });
  });
});

describe("finishAppPermissions", () => {
  it("never asks to turn on an action Google no longer offers or a disabled action", () => {
    const catalog = [
      { id: "get-message", status: "quarantined" as const },
      { id: "create-draft", status: "quarantined" as const },
      { id: "list-threads", status: "disabled" as const },
      { id: "search-messages", status: "disabled" as const },
      { id: "retired", status: "removed" as const },
    ];
    expect(finishAppPermissions({
      enabled: new Set(["get-message", "create-draft", "list-threads", "search-messages", "retired"]),
      askFirst: new Set(["create-draft", "list-threads"]),
      reviewed: new Set(["get-message", "create-draft"]),
      access: { mode: "all", agentIds: new Set() },
    }, catalog)).toEqual({
      enabledCatalogEntryIds: ["get-message", "create-draft"],
      askFirstCatalogEntryIds: ["create-draft"],
      reviewedCatalogEntryIds: ["get-message", "create-draft"],
      access: "all_agents",
    });
  });
});
