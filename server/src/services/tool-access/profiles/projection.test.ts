import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ToolCatalogEntry, ToolProfileEffectiveSummary } from "@paperclipai/shared";
import {
  profileEffectiveConnectionsCatalogColumns,
  profileEffectiveSummaryCatalogColumns,
  projectEffectiveToolProfileConnections,
  projectEffectiveToolProfileSummary,
  toSummaryCatalogEntry,
} from "./projection.js";

function makeFullCatalogEntry(index: number, companyId: string, applicationId: string, connectionId: string): ToolCatalogEntry {
  const now = new Date("2026-01-15T00:00:00.000Z");
  const hex = index.toString(16).padStart(8, "0");
  return {
    id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    companyId,
    applicationId,
    connectionId,
    entryKind: "tool",
    name: `composio_app_action_${index}`,
    toolName: `composio_app_action_${index}`,
    title: `Action ${index}`,
    description: `Verbose tool description for action ${index}. `.repeat(6),
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string" },
        limit: { type: "number", description: "Max items to return" },
      },
    },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    icons: null,
    riskLevel: index % 3 === 0 ? "write" : "read",
    isReadOnly: index % 3 !== 0,
    isWrite: index % 3 === 0,
    isDestructive: false,
    status: "active",
    addedAt: now,
    version: "1.0.0",
    versionHash: `${hex}a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c`,
    schemaHash: `${hex}f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b`,
    firstSeenAt: now,
    lastSeenAt: now,
    reviewedAt: null,
    reviewedByAgentId: null,
    reviewedByUserId: null,
    quarantinedAt: null,
    quarantineReason: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe("tool profile effective summary projection", () => {
  it("selects only the UI-consumed catalog columns for summary hydration", () => {
    expect(Object.keys(profileEffectiveSummaryCatalogColumns).sort()).toEqual([
      "connectionId",
      "id",
      "isDestructive",
      "isReadOnly",
      "isWrite",
      "riskLevel",
      "title",
      "toolName",
    ]);
  });

  it("collapses 1,200 allowed tools and duplicated profile rules by >85% while preserving every UI-consumed field", () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000002";
    const applicationId = "00000000-0000-4000-8000-000000000003";
    const connectionId = "00000000-0000-4000-8000-000000000004";
    const profileId = "00000000-0000-4000-8000-000000000005";
    const now = new Date("2026-01-15T00:00:00.000Z");

    const fullTools = Array.from({ length: 1200 }, (_, i) =>
      makeFullCatalogEntry(i, companyId, applicationId, connectionId),
    );
    const catalogRuleEntries = fullTools.map((tool, i) => ({
      id: `00000000-0000-4000-9000-${i.toString(16).padStart(12, "0")}`,
      companyId,
      profileId,
      selectorType: "catalog_entry" as const,
      effect: "include" as const,
      applicationId: null,
      connectionId: null,
      catalogEntryId: tool.id,
      toolName: null,
      riskLevel: null,
      conditions: null,
      createdAt: now,
      updatedAt: now,
    }));
    const connectionIncludeEntry = {
      id: "00000000-0000-4000-9000-ffffffffffff",
      companyId,
      profileId,
      selectorType: "connection" as const,
      effect: "include" as const,
      applicationId: null,
      connectionId,
      catalogEntryId: null,
      toolName: null,
      riskLevel: null,
      conditions: null,
      createdAt: now,
      updatedAt: now,
    };
    const allEntries = [connectionIncludeEntry, ...catalogRuleEntries];
    const bindings = [
      {
        id: "00000000-0000-4000-a000-000000000001",
        companyId,
        profileId,
        targetType: "company" as const,
        targetId: companyId,
        priority: 0,
        metadata: null,
        createdByAgentId: null,
        createdByUserId: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const fullResult: ToolProfileEffectiveSummary = {
      agentId,
      profiles: [
        {
          id: profileId,
          companyId,
          profileKey: "default",
          name: "Organization default",
          description: null,
          status: "active",
          defaultAction: "deny",
          newToolsReviewedAt: null,
          metadata: null,
          createdAt: now,
          updatedAt: now,
          newToolsPendingCount: 0,
          entries: allEntries,
          bindings,
          summary: {
            accessMode: "selected",
            allowedToolCount: fullTools.length,
            allowedApplicationCount: 1,
            excludedToolCount: 0,
            totalToolCount: fullTools.length,
            assignmentCount: 1,
            appliesToAgentCount: 4,
            isCompanyDefault: true,
          },
        },
      ],
      entries: allEntries,
      bindings,
      allowedTools: fullTools,
      allowedToolNames: fullTools.map((tool) => tool.toolName),
      installedConnections: [],
    };

    const summaryTools = fullTools.map((tool) =>
      toSummaryCatalogEntry({
        id: tool.id,
        connectionId: tool.connectionId,
        toolName: tool.toolName,
        title: tool.title,
        riskLevel: tool.riskLevel,
        isReadOnly: tool.isReadOnly,
        isWrite: tool.isWrite,
        isDestructive: tool.isDestructive,
      }),
    );
    const projected = projectEffectiveToolProfileSummary({
      ...fullResult,
      allowedTools: summaryTools,
    });

    const fullJson = JSON.stringify(fullResult);
    const summaryJson = JSON.stringify(projected);
    const fullGzipBytes = gzipSync(fullJson).byteLength;
    const summaryGzipBytes = gzipSync(summaryJson).byteLength;

    expect(summaryJson.length).toBeLessThan(fullJson.length * 0.15);
    expect(summaryGzipBytes).toBeLessThan(fullGzipBytes * 0.3);

    // Every UI-consumed field is preserved
    expect(projected.allowedTools).toHaveLength(1200);
    expect(projected.allowedTools[0]).toEqual({
      id: fullTools[0]!.id,
      connectionId,
      toolName: fullTools[0]!.toolName,
      title: fullTools[0]!.title,
      riskLevel: fullTools[0]!.riskLevel,
      isReadOnly: fullTools[0]!.isReadOnly,
      isWrite: fullTools[0]!.isWrite,
      isDestructive: fullTools[0]!.isDestructive,
    });
    expect("versionHash" in projected.allowedTools[0]!).toBe(false);
    expect("schemaHash" in projected.allowedTools[0]!).toBe(false);
    expect("inputSchema" in projected.allowedTools[0]!).toBe(false);

    // Duplicated profile entries/bindings are stripped while profile summary is preserved
    expect(projected.profiles[0]!.entries).toEqual([]);
    expect(projected.profiles[0]!.bindings).toEqual([]);
    expect(projected.profiles[0]!.summary.isCompanyDefault).toBe(true);
    expect(projected.profiles[0]!.summary.allowedToolCount).toBe(1200);

    // Top-level entries retains connection-level include entries for AgentToolsTab
    expect(projected.entries).toEqual([connectionIncludeEntry]);
    expect(projected.allowedToolNames).toHaveLength(1200);
  });

  it("projects connections view with >95% JSON payload reduction over summary on 1,500 tools", () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000002";
    const applicationId = "00000000-0000-4000-8000-000000000003";
    const connectionIds = [
      "00000000-0000-4000-8000-000000000010",
      "00000000-0000-4000-8000-000000000011",
      "00000000-0000-4000-8000-000000000012",
    ];
    const profileId = "00000000-0000-4000-8000-000000000005";
    const now = new Date("2026-01-15T00:00:00.000Z");

    expect(Object.keys(profileEffectiveConnectionsCatalogColumns).sort()).toEqual([
      "applicationId",
      "connectionId",
      "id",
      "riskLevel",
      "toolName",
    ]);

    const fullTools = Array.from({ length: 1500 }, (_, i) =>
      makeFullCatalogEntry(i, companyId, applicationId, connectionIds[i % connectionIds.length]!),
    );
    const summaryTools = fullTools.map((tool) =>
      toSummaryCatalogEntry({
        id: tool.id,
        connectionId: tool.connectionId,
        toolName: tool.toolName,
        title: tool.title,
        riskLevel: tool.riskLevel,
        isReadOnly: tool.isReadOnly,
        isWrite: tool.isWrite,
        isDestructive: tool.isDestructive,
      }),
    );
    const summaryView = projectEffectiveToolProfileSummary({
      agentId,
      profiles: [
        {
          id: profileId,
          companyId,
          profileKey: "default",
          name: "Default",
          description: null,
          status: "active",
          defaultAction: "allow",
          newToolsReviewedAt: null,
          metadata: null,
          createdAt: now,
          updatedAt: now,
          newToolsPendingCount: 0,
          entries: [],
          bindings: [],
          summary: {
            accessMode: "all_except",
            allowedToolCount: fullTools.length,
            allowedApplicationCount: 1,
            excludedToolCount: 0,
            totalToolCount: fullTools.length,
            assignmentCount: 1,
            appliesToAgentCount: 4,
            isCompanyDefault: true,
          },
        },
      ],
      entries: [],
      bindings: [],
      allowedTools: summaryTools,
      allowedToolNames: fullTools.map((tool) => tool.toolName),
      installedConnections: [],
    });

    const connectionsView = projectEffectiveToolProfileConnections({
      agentId,
      profileIds: [profileId],
      allowedCatalogIds: new Set(fullTools.map((tool) => tool.id)),
      eligibleCatalog: fullTools.map((tool) => ({ id: tool.id, connectionId: tool.connectionId })),
      installedConnections: [],
    });

    const summaryJson = JSON.stringify(summaryView);
    const connectionsJson = JSON.stringify(connectionsView);
    expect(connectionsJson.length).toBeLessThan(summaryJson.length * 0.05);
    expect(connectionsView).toEqual({
      agentId,
      profileIds: [profileId],
      allowedConnectionIds: [...connectionIds].sort((a, b) => a.localeCompare(b)),
      installedConnections: [],
    });
  });
});
