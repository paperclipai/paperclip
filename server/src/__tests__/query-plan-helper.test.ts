import { describe, expect, it } from "vitest";
import type { createDb } from "@paperclipai/db";
import {
  captureClientQueries,
  explainGenericPlanTree,
  flattenPlan,
  isPlanInspectionUtilityQuery,
} from "./helpers/query-plan.js";

describe("query-plan test helpers", () => {
  it("filters plan-inspection utility queries out of captureClientQueries", async () => {
    const fakeDb = {
      $client: {
        unsafe(query: string) {
          return Promise.resolve([query]);
        },
      },
    } as unknown as ReturnType<typeof createDb>;

    const captured = await captureClientQueries(fakeDb, async () => {
      await fakeDb.$client.unsafe("SET plan_cache_mode = force_generic_plan");
      await fakeDb.$client.unsafe("PREPARE plan_abcdef012345 AS SELECT 1");
      await fakeDb.$client.unsafe("EXECUTE plan_abcdef012345");
      await fakeDb.$client.unsafe("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE plan_abcdef012345");
      await fakeDb.$client.unsafe("DEALLOCATE plan_abcdef012345");
      await fakeDb.$client.unsafe("RESET plan_cache_mode");
      await fakeDb.$client.unsafe("select id from issues where company_id = $1", ["c1"]);
    });

    expect(isPlanInspectionUtilityQuery("PREPARE plan_abcdef012345 AS SELECT 1")).toBe(true);
    expect(isPlanInspectionUtilityQuery("select id from issues where company_id = $1")).toBe(false);
    expect(captured.queries).toEqual([
      { query: "select id from issues where company_id = $1", params: ["c1"] },
    ]);
  });

  it("refuses to nest PREPARE on a plan-inspection utility query", async () => {
    const fakeDb = {
      $client: {
        unsafe() {
          throw new Error("should not execute");
        },
      },
    } as unknown as ReturnType<typeof createDb>;

    await expect(
      explainGenericPlanTree(fakeDb, { query: "PREPARE plan_abcdef012345 AS SELECT 1", params: [] }),
    ).rejects.toThrow(/Refusing to prepare plan-inspection utility statement/);
  });

  it("flattens nested query plan trees without re-executing EXPLAIN", () => {
    const nodes = flattenPlan({
      "Node Type": "Sort",
      "Sort Key": ["id"],
      "Actual Loops": 1,
      Plans: [
        {
          "Node Type": "Index Scan",
          "Index Name": "issues_company_checkout_run_idx",
          "Relation Name": "issues",
          "Actual Loops": 2,
          "Rows Removed by Filter": 3,
        },
      ],
    });

    expect(nodes).toEqual([
      {
        type: "Sort",
        index: undefined,
        relation: undefined,
        sortKey: ["id"],
        loops: 1,
        removed: 0,
      },
      {
        type: "Index Scan",
        index: "issues_company_checkout_run_idx",
        relation: "issues",
        sortKey: undefined,
        loops: 2,
        removed: 3,
      },
    ]);
  });
});
