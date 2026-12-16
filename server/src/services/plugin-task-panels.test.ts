import { describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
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
  function createMockDb(opts: {
    installedPlugins: Array<{ pluginKey: string; manifest: unknown }>;
    eventRows?: unknown[];
  }) {
    const queriedTables: string[] = [];
    const capturedEventWhereSql: string[] = [];
    const dialect = new PgDialect();

    const makeBuilder = (tableName: string, rows: unknown[]) => {
      const builder: Record<string, unknown> = {
        where: (condition: unknown) => {
          if (tableName === "heartbeat_run_events" && condition) {
            const compiled = dialect.sqlToQuery(condition as Parameters<PgDialect["sqlToQuery"]>[0]);
            capturedEventWhereSql.push(compiled.sql);
          }
          return builder;
        },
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
          if (tableName === "plugins") return makeBuilder(tableName, opts.installedPlugins);
          if (tableName === "heartbeat_run_events") return makeBuilder(tableName, opts.eventRows ?? []);
          return makeBuilder(tableName, []);
        },
      })),
      selectDistinct: vi.fn(() => ({
        from: (table: Parameters<typeof getTableName>[0]) => {
          const tableName = getTableName(table);
          queriedTables.push(tableName);
          return makeBuilder(tableName, opts.eventRows ?? []);
        },
      })),
    } as unknown as Db;

    return { db, queriedTables, capturedEventWhereSql };
  }

  it("skips heartbeat_runs and heartbeat_run_events when no plugin declares chatEmbed", async () => {
    const { db, queriedTables } = createMockDb({
      installedPlugins: [
        {
          pluginKey: "example.panel-only",
          manifest: {
            ui: {
              slots: [
                {
                  type: "detailTab",
                  id: "screen",
                  entityTypes: ["agent"],
                  taskSidePanel: { activation: { namespace: "ns", activityKey: "panel.used" } },
                },
              ],
            },
          },
        },
      ],
    });

    expect(await readIssuePluginChatEmbeds(db, "company-1", "issue-1")).toEqual([]);
    expect(queriedTables).toEqual(["plugins"]);
  });

  it("skips heartbeat_run_events when no plugin declares taskSidePanel", async () => {
    const { db, queriedTables } = createMockDb({
      installedPlugins: [
        {
          pluginKey: "example.embed-only",
          manifest: {
            ui: {
              slots: [
                {
                  type: "detailTab",
                  id: "desktop",
                  entityTypes: ["agent"],
                  chatEmbed: { activation: { namespace: "ns", activityKey: "desktop.used" } },
                },
              ],
            },
          },
        },
      ],
    });

    expect(await readTaskPanelActivations(db, "company-1", "run-1")).toEqual([]);
    expect(queriedTables).toEqual(["plugins"]);
  });

  it("queries heartbeat_run_events with declared activation predicates when a plugin declares taskSidePanel", async () => {
    const { db, queriedTables, capturedEventWhereSql } = createMockDb({
      installedPlugins: [
        {
          pluginKey: "example.panel",
          manifest: {
            ui: {
              slots: [
                {
                  type: "detailTab",
                  id: "screen",
                  entityTypes: ["agent"],
                  taskSidePanel: { activation: { namespace: "example.runtime", activityKey: "desktop.used" } },
                },
              ],
            },
          },
        },
      ],
      eventRows: [{ payload: { namespace: "example.runtime", activityKey: "desktop.used" } }],
    });

    expect(await readTaskPanelActivations(db, "company-1", "run-1")).toEqual([
      { pluginKey: "example.panel", slotId: "screen" },
    ]);
    expect(queriedTables).toEqual(["plugins", "heartbeat_run_events"]);
    expect(capturedEventWhereSql).toHaveLength(1);
    expect(capturedEventWhereSql[0]).toContain("::jsonb");
  });
});
