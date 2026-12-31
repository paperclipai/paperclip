import { describe, expect, it } from "vitest";
import type { Agent, ToolCatalogEntry, ToolPolicy, ToolProfileConfiguration } from "@paperclipai/shared";
import {
  accessFrom,
  activeConnectionIntentProfiles,
  askFirstCatalogIds,
  connectionRequiresInstall,
  extraApprovalRulesByCatalogId,
  formatActionExtraApproval,
  formattedExtraApprovalsByCatalogId,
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
      grantAgentIds: ["storie"],
      policyAgentIds: [],
      policyNames: [],
      agentPolicyNames: [],
      allConditional: false,
    });
  });

  it("recognizes broader connection-intent profile grants (connection/defaultAction) and respects policy precedence and conditions", () => {
    const broadProfile = makeIntentProfile("conn-1", "storie", [], { defaultAction: "allow" });
    const policies = [
      // Earlier unconditional allow shadows later require_approval on tool-read.
      makePolicy({
        id: "p-allow-read",
        name: "Always allow reads",
        policyType: "allow",
        priority: 1,
        selectors: { catalogEntryId: "tool-read" },
      }),
      makePolicy({
        id: "p-shadowed-read",
        name: "Shadowed approval",
        policyType: "require_approval",
        priority: 10,
        selectors: { catalogEntryId: "tool-read" },
      }),
      // Conditional approval on tool-delete (argument filter).
      makePolicy({
        id: "p-cond-delete",
        name: "Confirm force deletes",
        policyType: "require_approval",
        priority: 20,
        selectors: { catalogEntryId: "tool-delete" },
        conditions: { arguments: { fieldEquals: { force: true } } },
      }),
      // Active connection_intent policy backed by defaultAction: "allow".
      makePolicy({
        id: "p-broad-intent",
        name: "connection-intent:storie:tool-publish",
        policyType: "require_approval",
        priority: 0,
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-publish" },
        conditions: { actor: { agentId: "storie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
      }),
    ];

    const extra = extraApprovalRulesByCatalogId({
      connectionId: "conn-1",
      applicationId: "app-1",
      catalog,
      profiles: [broadProfile],
      policies,
    });

    expect(extra.get("tool-read")).toBeUndefined();
    expect(extra.get("tool-publish")).toEqual({
      grantAgentIds: ["storie"],
      policyAgentIds: [],
      policyNames: [],
      agentPolicyNames: [],
      allConditional: false,
    });
    expect(extra.get("tool-delete")).toEqual({
      grantAgentIds: [],
      policyAgentIds: [],
      policyNames: ["Confirm force deletes"],
      agentPolicyNames: [],
      allConditional: true,
    });
  });

  it("surfaces operator-authored require_approval policies and preserves custom policy names alongside agent grants", () => {
    const activeProfile = makeIntentProfile("conn-1", "storie", ["tool-delete"]);
    const policies = [
      makePolicy({
        id: "p-op-tool",
        name: "Approve publishes",
        selectors: { toolName: "notebook_publish" },
      }),
      makePolicy({
        id: "p-grant-delete",
        name: "connection-intent:storie:tool-delete",
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-delete" },
        conditions: { actor: { agentId: "storie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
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
      profiles: [activeProfile],
      policies,
    });

    expect(extra.get("tool-read")).toBeUndefined();
    expect(extra.get("tool-publish")).toEqual({
      grantAgentIds: [],
      policyAgentIds: [],
      policyNames: ["Approve publishes", "Approve all writes"],
      agentPolicyNames: [],
      allConditional: false,
    });
    expect(extra.get("tool-delete")).toEqual({
      grantAgentIds: ["storie"],
      policyAgentIds: ["storie"],
      policyNames: ["Approve all writes"],
      agentPolicyNames: ["Approve Storie deletes"],
      allConditional: false,
    });
  });

  it("prefers connection applicationId over null or stale catalog entry applicationId to match runtime", () => {
    const staleCatalog = [
      makeCatalogEntry({ id: "tool-null-app", toolName: "notebook_create", applicationId: null }),
      makeCatalogEntry({ id: "tool-stale-app", toolName: "notebook_publish", applicationId: "app-stale" }),
    ];
    const appScopedProfile = makeIntentProfile("conn-1", "storie", [], {
      entries: [
        {
          id: "entry-app-include",
          companyId: "company-1",
          profileId: "profile-storie",
          selectorType: "application",
          effect: "include",
          applicationId: "app-conn",
          connectionId: null,
          catalogEntryId: null,
          toolName: null,
          riskLevel: null,
          conditions: null,
          createdAt: new Date("2026-12-01T00:00:00Z"),
          updatedAt: new Date("2026-12-01T00:00:00Z"),
        },
      ],
    });
    const policies = [
      makePolicy({
        id: "p-null-app",
        name: "connection-intent:storie:tool-null-app",
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-null-app" },
        conditions: { actor: { agentId: "storie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
      }),
      makePolicy({
        id: "p-stale-app",
        name: "connection-intent:storie:tool-stale-app",
        selectors: { connectionId: "conn-1", catalogEntryId: "tool-stale-app" },
        conditions: { actor: { agentId: "storie" } },
        config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
      }),
    ];

    const extra = extraApprovalRulesByCatalogId({
      connectionId: "conn-1",
      applicationId: "app-conn",
      catalog: staleCatalog,
      profiles: [appScopedProfile],
      policies,
    });

    expect(extra.get("tool-null-app")?.grantAgentIds).toEqual(["storie"]);
    expect(extra.get("tool-stale-app")?.grantAgentIds).toEqual(["storie"]);
  });
});

describe("formatActionExtraApproval", () => {
  const agents = new Map<string, Pick<Agent, "id" | "name">>([
    ["storie", { id: "storie", name: "Storie" }],
    ["codie", { id: "codie", name: "Codie" }],
  ]);

  it("only gives grant-removal advice when no separate custom approval policy remains", () => {
    expect(formatActionExtraApproval({
      grantAgentIds: ["storie"],
      policyAgentIds: [],
      policyNames: [],
      agentPolicyNames: [],
      allConditional: false,
    }, agents)).toEqual({
      label: "Ask first: Storie",
      detail: "Storie has an active Ask first grant below. Remove that grant to use the Allowed setting above.",
    });

    expect(formatActionExtraApproval({
      grantAgentIds: ["storie"],
      policyAgentIds: ["storie"],
      policyNames: [],
      agentPolicyNames: ["Approve Storie deletes"],
      allConditional: false,
    }, agents)).toEqual({
      label: "Ask first: Storie",
      detail: 'Active Ask first grants below apply for Storie, and policy "Approve Storie deletes" requires approval for Storie.',
    });

    expect(formatActionExtraApproval({
      grantAgentIds: ["storie", "codie"],
      policyAgentIds: [],
      policyNames: [],
      agentPolicyNames: [],
      allConditional: false,
    }, agents)).toEqual({
      label: "Ask first: 2 agents",
      detail: "Ask first still applies for Storie, Codie. Remove their grants below to use the Allowed setting above.",
    });

    expect(formatActionExtraApproval({
      grantAgentIds: ["storie"],
      policyAgentIds: [],
      policyNames: [],
      agentPolicyNames: [],
      allConditional: false,
    }, new Map())).toEqual({
      label: "Ask first for 1 agent",
      detail: "Additional agent access still requires approval for this action.",
    });

    expect(formatActionExtraApproval({
      grantAgentIds: [],
      policyAgentIds: [],
      policyNames: ["Approve publishes"],
      agentPolicyNames: [],
      allConditional: false,
    }, agents)).toEqual({
      label: "Ask first by policy",
      detail: 'Policy "Approve publishes" requires approval before running this action.',
    });

    expect(formatActionExtraApproval({
      grantAgentIds: [],
      policyAgentIds: [],
      policyNames: ["Confirm force deletes"],
      agentPolicyNames: [],
      allConditional: true,
    }, agents)).toEqual({
      label: "Ask first (conditional)",
      detail: 'Policy "Confirm force deletes" requires approval before running this action when its conditions match.',
    });
  });

  it("keeps formattedExtraApprovalsByCatalogId linear in catalog and grant size", () => {
    function measure(size: number) {
      let entryReads = 0;
      const largeCatalog = Array.from({ length: size }, (_, index) =>
        makeCatalogEntry({ id: `tool-${index}`, toolName: `action_${index}` }),
      );
      const entries = largeCatalog.map((tool, index) => ({
        id: `entry-${index}`,
        companyId: "company-1",
        profileId: "profile-storie",
        selectorType: "catalog_entry" as const,
        effect: "include" as const,
        applicationId: "app-1",
        connectionId: "conn-1",
        get catalogEntryId() {
          if (++entryReads > size * 10) {
            throw new Error("Extra approval matching rescans the full intent profile entry list per policy");
          }
          return tool.id;
        },
        toolName: null,
        riskLevel: null,
        conditions: null,
        createdAt: new Date("2026-12-01T00:00:00Z"),
        updatedAt: new Date("2026-12-01T00:00:00Z"),
      }));
      const profile = {
        ...makeIntentProfile("conn-1", "storie", []),
        entries,
      } as unknown as ToolProfileConfiguration;
      const policies = largeCatalog.map((tool, index) =>
        makePolicy({
          id: `policy-${index}`,
          name: `connection-intent:storie:${tool.id}`,
          selectors: { connectionId: "conn-1", catalogEntryId: tool.id },
          conditions: { actor: { agentId: "storie" } },
          config: { source: "connection_intent", connectionId: "conn-1", agentId: "storie" },
        }),
      );
      const formatted = formattedExtraApprovalsByCatalogId({
        connectionId: "conn-1",
        applicationId: "app-1",
        catalog: largeCatalog,
        profiles: [profile],
        policies,
        agents: [{ id: "storie", name: "Storie" }],
      });
      expect(formatted.size).toBe(size);
      expect(formatted.get(`tool-${size - 1}`)?.label).toBe("Ask first: Storie");
      return entryReads;
    }

    const smallReads = measure(100);
    const largeReads = measure(500);
    expect(smallReads).toBeGreaterThan(0);
    expect(largeReads).toBeLessThan(smallReads * 10);
  });
});

describe("accessFrom", () => {
  function makeAppProfile(
    bindings: Array<{ targetType: "company" | "agent"; targetId: string }>,
  ): ToolProfileConfiguration {
    return {
      id: "profile-app-1",
      companyId: "company-1",
      profileKey: "app:conn-1",
      name: "Make",
      description: null,
      status: "active",
      defaultAction: "deny",
      newToolsReviewedAt: null,
      metadata: { source: "app_gallery_finish", connectionId: "conn-1" },
      entries: [],
      bindings: bindings.map((binding, index) => ({
        id: `binding-${index}`,
        companyId: "company-1",
        profileId: "profile-app-1",
        targetType: binding.targetType,
        targetId: binding.targetId,
        priority: 100,
        metadata: { source: "app_gallery_finish" },
        createdByAgentId: null,
        createdByUserId: "user-1",
        createdAt: new Date("2026-12-01T00:00:00Z"),
        updatedAt: new Date("2026-12-01T00:00:00Z"),
      })),
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    } as ToolProfileConfiguration;
  }

  it("does not display an uninstalled agent as having access when the connection requires installs", () => {
    const profile = makeAppProfile([{ targetType: "agent", targetId: "ceo-1" }]);
    const emptyInstall = { onAll: false, agentIds: new Set<string>() };

    expect(accessFrom(profile, emptyInstall, { requiresInstall: true })).toEqual({
      mode: "specific",
      agentIds: new Set(),
    });
  });

  it("intersects stale company or agent profile bindings with active installs when installs are required", () => {
    const companyProfile = makeAppProfile([{ targetType: "company", targetId: "company-1" }]);
    const ceoOnlyInstall = { onAll: false, agentIds: new Set(["ceo-1"]) };
    expect(accessFrom(companyProfile, ceoOnlyInstall, { requiresInstall: true })).toEqual({
      mode: "specific",
      agentIds: new Set(["ceo-1"]),
    });

    const twoAgentProfile = makeAppProfile([
      { targetType: "agent", targetId: "ceo-1" },
      { targetType: "agent", targetId: "eng-1" },
    ]);
    expect(accessFrom(twoAgentProfile, ceoOnlyInstall, { requiresInstall: true })).toEqual({
      mode: "specific",
      agentIds: new Set(["ceo-1"]),
    });
  });

  it("preserves binding-only access for legacy connections that do not require installs", () => {
    const profile = makeAppProfile([{ targetType: "agent", targetId: "ceo-1" }]);
    const emptyInstall = { onAll: false, agentIds: new Set<string>() };

    expect(accessFrom(profile, emptyInstall, { requiresInstall: false })).toEqual({
      mode: "specific",
      agentIds: new Set(["ceo-1"]),
    });
  });

  it("computes connectionRequiresInstall consistently with the server access boundary", () => {
    const emptyInstall = { onAll: false, agentIds: new Set<string>() };
    const agentInstall = { onAll: false, agentIds: new Set(["ceo-1"]) };

    expect(connectionRequiresInstall({ transport: "mcp_remote", config: {} }, emptyInstall)).toBe(false);
    expect(connectionRequiresInstall({ transport: "mcp_remote", config: { agentAccessConfigured: true } }, emptyInstall)).toBe(true);
    expect(connectionRequiresInstall({ transport: "mcp_remote", config: { mcpAgentAccessConfigured: true } }, emptyInstall)).toBe(true);
    expect(connectionRequiresInstall({ transport: "plugin", config: {} }, emptyInstall)).toBe(true);
    expect(connectionRequiresInstall({ transport: "mcp_remote", config: {} }, agentInstall)).toBe(true);
  });
});
