import { describe, expect, it } from "vitest";
import type { Agent, ToolCatalogEntry, ToolPolicy, ToolProfileConfiguration } from "@paperclipai/shared";
import {
  activeConnectionIntentProfiles,
  askFirstCatalogIds,
  extraApprovalRulesByCatalogId,
  formatActionExtraApproval,
} from "./saved-permissions";

function makeCatalogEntry(overrides: Partial<ToolCatalogEntry> & { id: string; toolName: string }): ToolCatalogEntry {
  return {
    companyId: "company-1",
    applicationId: "app-1",
    connectionId: "conn-1",
    name: overrides.toolName,
    title: overrides.toolName,
    description: null,
    entryKind: "tool",
    riskLevel: "write",
    isReadOnly: false,
    status: "active",
    versionHash: "v1",
    schemaHash: "s1",
    ...overrides,
  } as ToolCatalogEntry;
}

function makePolicy(overrides: Partial<ToolPolicy> & { id: string; name: string }): ToolPolicy {
  return {
    companyId: "company-1",
    description: null,
    policyType: "require_approval",
    priority: 0,
    enabled: true,
    selectors: {},
    conditions: null,
    config: null,
    createdByAgentId: null,
    createdByUserId: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

function makeIntentProfile(connectionId: string, agentId: string, catalogEntryIds: string[], overrides: Partial<ToolProfileConfiguration> = {}): ToolProfileConfiguration {
  return {
    id: `profile-${agentId}`,
    companyId: "company-1",
    profileKey: `connection-intent:${connectionId}:${agentId}`,
    name: `connection-intent:${connectionId}:${agentId}`,
    description: null,
    status: "active",
    defaultAction: "deny",
    metadata: { source: "connection_intent", connectionId, agentId },
    entries: catalogEntryIds.map((catalogEntryId, index) => ({
      id: `entry-${agentId}-${index}`,
      companyId: "company-1",
      profileId: `profile-${agentId}`,
      selectorType: "catalog_entry",
      effect: "include",
      applicationId: "app-1",
      connectionId,
      catalogEntryId,
      toolName: null,
      riskLevel: null,
      conditions: null,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    })),
    bindings: [
      {
        id: `binding-${agentId}`,
        companyId: "company-1",
        profileId: `profile-${agentId}`,
        targetType: "agent",
        targetId: agentId,
        priority: 100,
        metadata: { source: "connection_intent", connectionId },
        createdByAgentId: null,
        createdByUserId: "user-1",
        createdAt: new Date("2026-12-01T00:00:00Z"),
      },
    ],
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  } as ToolProfileConfiguration;
}

describe("activeConnectionIntentProfiles", () => {
  it("selects only active, bound connection-intent profiles for the connection", () => {
    const valid = makeIntentProfile("conn-1", "agent-1", ["tool-publish"]);
    const otherConn = makeIntentProfile("conn-2", "agent-1", ["tool-publish"]);
    const inactive = makeIntentProfile("conn-1", "agent-2", ["tool-publish"], { status: "disabled" });
    const unbound = makeIntentProfile("conn-1", "agent-3", ["tool-publish"], { bindings: [] });
    const wrongKey = makeIntentProfile("conn-1", "agent-4", ["tool-publish"], { profileKey: "custom:key" });

    expect(activeConnectionIntentProfiles([valid, otherConn, inactive, unbound, wrongKey], "conn-1")).toEqual([valid]);
  });
});

describe("extraApprovalRulesByCatalogId", () => {
  const catalog = [
    makeCatalogEntry({ id: "tool-read", toolName: "notebook_get_page", riskLevel: "read", isReadOnly: true }),
    makeCatalogEntry({ id: "tool-publish", toolName: "notebook_publish", riskLevel: "write", isReadOnly: false }),
    makeCatalogEntry({ id: "tool-delete", toolName: "notebook_delete", riskLevel: "destructive", isReadOnly: false }),
  ];

  it("ignores app_gallery_finish and orphaned connection_intent policies while surfacing active agent grants", () => {
    const activeProfile = makeIntentProfile("conn-1", "storie", ["tool-publish"]);
    const policies = [
      makePolicy({
        id: "p-gallery",
        name: "Ask first gallery",
        selectors: { catalogEntryId: "tool-delete" },
        config: { source: "app_gallery_finish", connectionId: "conn-1", catalogEntryId: "tool-delete" },
      }),
      // Orphaned: no connection-intent profile for codie.
      makePolicy({
        id: "p-orphaned",
        name: "connection-intent:codie:tool-publish",
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-publish" },
        conditions: { actor: { agentId: "codie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "codie" },
      }),
      // Orphaned entry: storie's active profile does not include tool-delete.
      makePolicy({
        id: "p-orphaned-entry",
        name: "connection-intent:storie:tool-delete",
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-delete" },
        conditions: { actor: { agentId: "storie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
      }),
      // Active grant for storie on tool-publish.
      makePolicy({
        id: "p-active",
        name: "connection-intent:storie:tool-publish",
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-publish" },
        conditions: { actor: { agentId: "storie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
      }),
    ];

    expect(askFirstCatalogIds(policies, "conn-1")).toEqual(new Set(["tool-delete"]));

    const extra = extraApprovalRulesByCatalogId({
      connectionId: "conn-1",
      applicationId: "app-1",
      catalog,
      profiles: [activeProfile],
      policies,
    });

    expect(extra.get("tool-read")).toBeUndefined();
    expect(extra.get("tool-delete")).toBeUndefined();
    expect(extra.get("tool-publish")).toEqual({
      agentIds: ["storie"],
      policyNames: [],
      hasAgentGrant: true,
    });
  });

  it("surfaces operator-authored require_approval policies targeting the connection, tools, or risk levels", () => {
    const policies = [
      makePolicy({
        id: "p-op-tool",
        name: "Approve publishes",
        selectors: { toolName: "notebook_publish" },
      }),
      makePolicy({
        id: "p-op-agent",
        name: "Approve Storie deletes",
        selectors: { catalogEntryId: "tool-delete" },
        conditions: { actor: { agentId: "storie" } },
      }),
      makePolicy({
        id: "p-other-conn",
        name: "Other connection rule",
        selectors: { connectionId: "conn-2" },
      }),
      makePolicy({
        id: "p-disabled",
        name: "Disabled rule",
        enabled: false,
        selectors: { catalogEntryId: "tool-read" },
      }),
      makePolicy({
        id: "p-writes",
        name: "Approve all writes",
        selectors: { connectionId: "conn-1" },
        conditions: { risk: { isWrite: true } },
      }),
    ];

    const extra = extraApprovalRulesByCatalogId({
      connectionId: "conn-1",
      applicationId: "app-1",
      catalog,
      profiles: [],
      policies,
    });

    expect(extra.get("tool-read")).toBeUndefined();
    expect(extra.get("tool-publish")).toEqual({
      agentIds: [],
      policyNames: ["Approve publishes", "Approve all writes"],
      hasAgentGrant: false,
    });
    expect(extra.get("tool-delete")).toEqual({
      agentIds: ["storie"],
      policyNames: ["Approve all writes"],
      hasAgentGrant: false,
    });
  });
});

describe("formatActionExtraApproval", () => {
  const agents = new Map<string, Pick<Agent, "id" | "name">>([
    ["storie", { id: "storie", name: "Storie" }],
    ["codie", { id: "codie", name: "Codie" }],
  ]);

  it("formats single agent grant, multiple agent grants, and broad policies clearly", () => {
    expect(formatActionExtraApproval({ agentIds: ["storie"], policyNames: [], hasAgentGrant: true }, agents)).toEqual({
      label: "Ask first: Storie",
      detail: "Storie has an active Ask first grant below. Remove that grant to use the Allowed setting above.",
    });
    expect(formatActionExtraApproval({ agentIds: ["storie", "codie"], policyNames: [], hasAgentGrant: true }, agents)).toEqual({
      label: "Ask first: 2 agents",
      detail: "Ask first still applies for Storie, Codie. Remove their grants below to use the Allowed setting above.",
    });
    expect(formatActionExtraApproval({ agentIds: ["storie"], policyNames: [], hasAgentGrant: true }, new Map())).toEqual({
      label: "Ask first for 1 agent",
      detail: "Additional agent access still requires approval for this action.",
    });
    expect(formatActionExtraApproval({ agentIds: [], policyNames: ["Approve publishes"], hasAgentGrant: false }, agents)).toEqual({
      label: "Ask first by policy",
      detail: 'Policy "Approve publishes" requires approval before running this action.',
    });
  });
});
