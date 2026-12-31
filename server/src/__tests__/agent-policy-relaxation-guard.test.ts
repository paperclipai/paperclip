import { describe, expect, it } from "vitest";
import {
  assertAgentReorderDoesNotRelaxRestrictivePolicies,
  policyCanRelaxOverlappingPolicy,
  policySelectorsMayOverlap,
  profileMayPermitCatalogEntry,
  profileUnconditionallyPermitsCatalogEntry,
} from "../services/tool-access/agent-policy-relaxation-guard.js";
import type { ConnectionManagementContext } from "../services/connection-management.js";

const agentContext = {
  actor: { type: "agent", agentId: "00000000-0000-4000-8000-000000000001" },
  reauthorize: async () => {},
} as unknown as ConnectionManagementContext;

const boardContext = {
  actor: { type: "board", userId: "user-1" },
  reauthorize: async () => {},
} as unknown as ConnectionManagementContext;

describe("agent-policy-relaxation-guard", () => {
  it("treats distinct toolName selectors as potentially overlapping to cover upstreamToolName aliases", () => {
    expect(
      policySelectorsMayOverlap(
        { connectionId: "conn-1", toolName: "slack_post_message" },
        { connectionId: "conn-1", toolName: "chat.postMessage" },
      ),
    ).toBe(true);
    expect(
      policySelectorsMayOverlap(
        { connectionId: "conn-1", agentId: "agent-a" },
        { connectionId: "conn-1", agentId: "agent-b" },
      ),
    ).toBe(false);
    expect(
      policySelectorsMayOverlap(
        { connectionId: "conn-1", catalogEntryId: "entry-a", catalogEntryIds: ["entry-b"] },
        { connectionId: "conn-1" },
      ),
    ).toBe(false);
  });

  it("identifies every policy type ordering that relaxes a stricter overlapping policy", () => {
    expect(policyCanRelaxOverlappingPolicy("allow", "block")).toBe(true);
    expect(policyCanRelaxOverlappingPolicy("allow", "require_approval")).toBe(true);
    expect(policyCanRelaxOverlappingPolicy("allow", "rate_limit")).toBe(true);
    expect(policyCanRelaxOverlappingPolicy("require_approval", "block")).toBe(true);
    expect(policyCanRelaxOverlappingPolicy("require_approval", "rate_limit")).toBe(true);
    expect(policyCanRelaxOverlappingPolicy("block", "allow")).toBe(false);
    expect(policyCanRelaxOverlappingPolicy("rate_limit", "block")).toBe(false);
  });

  it("rejects reordering require_approval ahead of rate_limit or block for agents, while allowing board", () => {
    const ordered = [
      { id: "p1", policyType: "require_approval", enabled: true, selectors: { connectionId: "conn-1" } },
      { id: "p2", policyType: "rate_limit", enabled: true, selectors: { connectionId: "conn-1" } },
    ];
    expect(() => assertAgentReorderDoesNotRelaxRestrictivePolicies(ordered, agentContext)).toThrow();
    expect(() => assertAgentReorderDoesNotRelaxRestrictivePolicies(ordered, boardContext)).not.toThrow();
  });

  it("handles excludes and conditioned entries accurately when checking prior and candidate profile permissions", () => {
    const entry = {
      id: "cat-1",
      applicationId: "app-1",
      connectionId: "conn-1",
      name: "workspace.delete",
      toolName: "delete_workspace",
      riskLevel: "destructive",
    };

    // Connection include + catalog_entry exclude must NOT count as unconditionally permitted
    expect(
      profileUnconditionallyPermitsCatalogEntry(
        { defaultAction: "deny" },
        [
          { selectorType: "connection", effect: "include", connectionId: "conn-1" },
          { selectorType: "catalog_entry", effect: "exclude", catalogEntryId: "cat-1" },
        ],
        entry,
      ),
    ).toBe(false);

    // Conditioned include must NOT count as unconditionally permitted, but DOES count as possibly permitting
    const conditionedInclude = [
      {
        selectorType: "catalog_entry",
        effect: "include",
        catalogEntryId: "cat-1",
        conditions: { timeWindow: { timezone: "UTC" } },
      },
    ];
    expect(profileUnconditionallyPermitsCatalogEntry({ defaultAction: "deny" }, conditionedInclude, entry)).toBe(false);
    expect(profileMayPermitCatalogEntry({ defaultAction: "deny" }, conditionedInclude, entry)).toBe(true);

    // Unconditional exclude blocks candidate profile from permitting the off action
    expect(
      profileMayPermitCatalogEntry(
        { defaultAction: "allow" },
        [{ selectorType: "catalog_entry", effect: "exclude", catalogEntryId: "cat-1" }],
        entry,
      ),
    ).toBe(false);

    // Exclude by catalog `name` (when distinct from `toolName`) does NOT match at runtime,
    // so an agent cannot fool the guard by pairing an include with a mismatched tool_name exclude.
    expect(
      profileMayPermitCatalogEntry(
        { defaultAction: "deny" },
        [
          { selectorType: "catalog_entry", effect: "include", catalogEntryId: "cat-1" },
          { selectorType: "tool_name", effect: "exclude", toolName: "workspace.delete" },
        ],
        entry,
      ),
    ).toBe(true);
  });
});
