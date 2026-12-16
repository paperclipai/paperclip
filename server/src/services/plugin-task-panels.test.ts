import { describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { readIssuePluginChatEmbeds, readTaskPanelActivations, runtimeActivity } from "./plugin-task-panels.js";

describe("structured runtime activity", () => {
  it("counts Unicode code points and matches the schema's control-character rules", () => {
    for (const activityKey of ["视".repeat(60), "😀".repeat(160), "view-0", "\u0085"]) {
      const panel = { namespace: "example.runtime", activityKey };
      expect(runtimeActivity(panel)).toEqual(panel);
    }
    for (const activityKey of ["😀".repeat(161), "\u001f", "\u007f"]) {
      expect(runtimeActivity({ namespace: "example.runtime", activityKey })).toBeNull();
    }
  });
  it("accepts only bounded panel identifiers without caller run identity", () => {
    const panel = { namespace: "example.runtime", activityKey: "screen" };
    expect(runtimeActivity(panel)).toEqual(panel);
    for (const payload of [null, { output: "[paperclip-task-panel:example.runtime:screen]" },
      { ...panel, runId: "caller-run" }, { ...panel, activityKey: "" }, { ...panel, activityKey: "x".repeat(161) },
      { ...panel, namespace: "invalid\nkey" }]) expect(runtimeActivity(payload)).toBeNull();
  });
});

describe("plugin task panels and chat embeds query short-circuiting", () => {
  function createMockDb(installedPlugins: Array<{ pluginKey: string; manifestJson: unknown }>) {
    const queriedTables: string[] = [];
    const makeBuilder = (tableName: string, rows: unknown[]) => {
      const builder: Record<string, unknown> = {
        where: () => builder,
        innerJoin: () => builder,
        groupBy: () => builder,
        orderBy: () => builder,
        limit: () => builder,
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return builder;
    };

    const db = {
      select: vi.fn(() => ({
        from: (table: Parameters<typeof getTableName>[0]) => {
          const tableName = getTableName(table);
          queriedTables.push(tableName);
          return makeBuilder(tableName, tableName === "plugins" ? installedPlugins : []);
        },
      })),
      selectDistinct: vi.fn(() => ({
        from: (table: Parameters<typeof getTableName>[0]) => {
          const tableName = getTableName(table);
          queriedTables.push(tableName);
          return makeBuilder(tableName, []);
        },
      })),
    } as unknown as Db;

    return { db, queriedTables };
  }

  it("skips heartbeat_runs and heartbeat_run_events when no plugin declares chatEmbed", async () => {
    const { db, queriedTables } = createMockDb([
      {
        pluginKey: "example.no-chat-embed",
        manifestJson: { ui: { slots: [{ type: "detailTab", id: "screen", entityTypes: ["agent"] }] } },
      },
    ]);

    expect(await readIssuePluginChatEmbeds(db, "company-1", "issue-1")).toEqual([]);
    expect(queriedTables).toEqual(["plugins"]);
  });

  it("skips heartbeat_run_events when no plugin declares taskSidePanel", async () => {
    const { db, queriedTables } = createMockDb([
      {
        pluginKey: "example.no-panel",
        manifestJson: { ui: { slots: [{ type: "detailTab", id: "desktop", entityTypes: ["agent"], chatEmbed: { activation: { namespace: "ns", activityKey: "k" } } }] } },
      },
    ]);

    expect(await readTaskPanelActivations(db, "company-1", "run-1")).toEqual([]);
    expect(queriedTables).toEqual(["plugins"]);
  });
});
