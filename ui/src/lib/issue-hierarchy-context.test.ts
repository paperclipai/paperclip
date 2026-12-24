import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { includeIssueHierarchyContext, loadIssueHierarchyAncestors, loadIssueHierarchyChildren } from "./issue-hierarchy-context";

const task = (id: string, parentId: string | null = null) => ({ id, parentId, companyId: "company" } as Issue);

describe("task hierarchy context", () => {
  it("retains ancestors and descendants without promoting siblings or orphans", () => {
    const match = task("human", "agent-parent");
    const context = [task("agent-parent", "grandparent"), task("grandparent"), task("agent-child", "human"), task("grandchild", "agent-child"), task("unrelated"), task("orphan", "missing"), task("sibling", "agent-parent")];
    expect(includeIssueHierarchyContext([match], context).map((issue) => issue.id)).toEqual([
      "human", "agent-parent", "grandparent", "agent-child", "grandchild",
    ]);
    expect(includeIssueHierarchyContext([], context)).toEqual([]);
  });
  it("deduplicates matches and terminates cycles", () => {
    const match = task("human", "parent");
    expect(includeIssueHierarchyContext([match], [match, task("parent", "human")]).map((issue) => issue.id)).toEqual(["human", "parent"]);
  });
});

describe("bounded hierarchy reads", () => {
  it("caps rows and requests, and shares overlapping matching subtrees", async () => {
    const root = task("root");
    const child = task("child", "root");
    const calls: string[][] = [];
    const read = async (ids: string[], limit: number, offset: number) => {
      calls.push(ids);
      const rows = [child, ...Array.from({ length: 500 }, (_, index) => task(`nested-${index}`, "child"))].filter((issue) => ids.includes(issue.parentId!));
      return rows.slice(offset, offset + limit);
    };
    const first = await loadIssueHierarchyChildren("company", [root, child], [], 5, read);
    expect(first.issues).toHaveLength(5);
    expect(first.hasMore).toBe(true);
    expect(calls).toEqual([["root", "child"]]);
    calls.length = 0;
    expect((await loadIssueHierarchyChildren("company", [root, child], [], 10, read)).issues).toHaveLength(10);
    expect(calls).toEqual([["root", "child"]]);
  });
  it("reads collapsed parents without traversing their tree and rejects foreign-company rows", async () => {
    const calls: Array<[string[], number]> = [];
    const rows = await loadIssueHierarchyChildren("company", [task("root")], ["root"], 5,
      async (id, limit) => { calls.push([id, limit]); return [task("child", "root")]; });
    expect(rows.issues.map((issue) => issue.id)).toEqual(["child"]);
    expect(calls).toEqual([[["root"], 1]]);
    expect(await loadIssueHierarchyChildren("company", [task("root")], [], 1,
      async () => [{ ...task("foreign", "root"), companyId: "other" }])).toEqual({ issues: [], hasMore: true });
  });
  it("keeps a large collapsed tree from spending an expanded sibling's budget", async () => {
    const hidden = Array.from({ length: 200 }, (_, index) => task(`hidden-${index}`, "collapsed"));
    const visible = task("visible", "expanded");
    const result = await loadIssueHierarchyChildren("company", [task("collapsed"), task("expanded")], ["collapsed"], 2,
      async (ids, limit, offset) => [...hidden, visible].filter((row) => ids.includes(row.parentId!)).slice(offset, offset + limit));
    expect(result.issues.map((row) => row.id)).toEqual(["hidden-0", "visible"]);
    expect(result.hasMore).toBe(false);
  });
  it("checks many collapsed parents in one bounded request", async () => {
    const parents = Array.from({ length: 30 }, (_, index) => task(`parent-${index}`));
    const calls: unknown[] = [];
    const result = await loadIssueHierarchyChildren("company", parents, parents.map((row) => row.id), 100,
      async (ids, limit, offset, oneChildPerParent) => {
        calls.push({ ids, limit, offset, oneChildPerParent });
        return ids.map((id) => task(`child-${id}`, id));
      });
    expect(calls).toEqual([{ ids: parents.map((row) => row.id), limit: 30, offset: 0, oneChildPerParent: true }]);
    expect(result.issues).toHaveLength(30);
    expect(result.hasMore).toBe(false);
  });

  it("halts BFS frontiers and forwards signal when aborted", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let calls = 0;
    await expect(
      loadIssueHierarchyChildren(
        "company",
        [task("root")],
        [],
        10,
        async () => {
          calls += 1;
          return [];
        },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(0);

    const midFlight = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    let wave = 0;
    await expect(
      loadIssueHierarchyChildren(
        "company",
        [task("root")],
        [],
        10,
        async (ids, _limit, _offset, _oneChildPerParent, options) => {
          wave += 1;
          seenSignals.push(options?.signal);
          midFlight.abort();
          return [task(`child-${wave}`, ids[0])];
        },
        { signal: midFlight.signal },
      ),
    ).rejects.toThrow();
    expect(wave).toBe(1);
    expect(seenSignals).toEqual([midFlight.signal]);
  });

  it("loads ancestors breadth-first, rejects foreign-company rows, and halts when aborted", async () => {
    const fetched: string[][] = [];
    const ancestors = await loadIssueHierarchyAncestors(
      "company",
      ["parent-1"],
      async (ids) => {
        fetched.push(ids);
        if (ids.includes("parent-1")) {
          return [
            task("parent-1", "grandparent-1"),
            { ...task("foreign-parent", "ignored"), companyId: "other" },
          ];
        }
        return [task("grandparent-1", null)];
      },
    );
    expect(fetched).toEqual([["parent-1"], ["grandparent-1"]]);
    expect(ancestors.map((row) => row.id)).toEqual(["parent-1", "grandparent-1"]);

    const midFlight = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    let wave = 0;
    await expect(
      loadIssueHierarchyAncestors(
        "company",
        ["parent-1"],
        async (_ids, options) => {
          wave += 1;
          seenSignals.push(options?.signal);
          midFlight.abort();
          return [task("parent-1", "grandparent-1")];
        },
        { signal: midFlight.signal },
      ),
    ).rejects.toThrow();
    expect(wave).toBe(1);
    expect(seenSignals).toEqual([midFlight.signal]);
  });

  it("dispatches 250-ID frontier chunks concurrently in one wave with deterministic order and bounded concurrency", async () => {
    const parents = Array.from({ length: 250 }, (_, index) => task(`p-${index}`));
    const pending: Array<{
      ids: string[];
      resolve: (rows: Issue[]) => void;
    }> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const promise = loadIssueHierarchyChildren("company", parents, [], 500, (ids) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<Issue[]>((resolve) => {
        pending.push({
          ids,
          resolve: (rows) => {
            inFlight -= 1;
            resolve(rows);
          },
        });
      });
    });

    await Promise.resolve();
    expect(pending).toHaveLength(3);
    expect(maxInFlight).toBe(3);
    expect(pending.map((entry) => entry.ids.length)).toEqual([100, 100, 50]);

    pending[2]!.resolve([task("child-2", "p-200")]);
    pending[0]!.resolve([task("child-0", "p-0")]);
    pending[1]!.resolve([task("child-1", "p-100")]);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pending).toHaveLength(4);
    expect(pending[3]!.ids).toEqual(["child-0", "child-1", "child-2"]);
    pending[3]!.resolve([]);

    const result = await promise;
    expect(result.issues.map((row) => row.id)).toEqual(["child-0", "child-1", "child-2"]);
    expect(result.hasMore).toBe(false);

    const fourHundredParents = Array.from({ length: 400 }, (_, index) => task(`q-${index}`));
    let boundedInFlight = 0;
    let boundedMaxInFlight = 0;
    const boundedCalls: number[] = [];
    const boundedResult = await loadIssueHierarchyChildren("company", fourHundredParents, [], 500, async (ids) => {
      boundedCalls.push(ids.length);
      boundedInFlight += 1;
      boundedMaxInFlight = Math.max(boundedMaxInFlight, boundedInFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      boundedInFlight -= 1;
      return [];
    });
    expect(boundedMaxInFlight).toBe(3);
    expect(boundedCalls).toEqual([100, 100, 100, 100]);
    expect(boundedResult).toEqual({ issues: [], hasMore: false });
  });

  it("dispatches 250-ID collapsed parent probes concurrently in one wave with deterministic order", async () => {
    const parents = Array.from({ length: 250 }, (_, index) => task(`c-${index}`));
    const pending: Array<{ ids: string[]; resolve: (rows: Issue[]) => void }> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const promise = loadIssueHierarchyChildren(
      "company",
      parents,
      parents.map((row) => row.id),
      500,
      (ids) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<Issue[]>((resolve) => {
          pending.push({
            ids,
            resolve: (rows) => {
              inFlight -= 1;
              resolve(rows);
            },
          });
        });
      },
    );

    await Promise.resolve();
    expect(pending).toHaveLength(3);
    expect(maxInFlight).toBe(3);
    pending[2]!.resolve([task("marker-2", "c-200")]);
    pending[1]!.resolve([task("marker-1", "c-100")]);
    pending[0]!.resolve([task("marker-0", "c-0")]);

    const result = await promise;
    expect(result.issues.map((row) => row.id)).toEqual(["marker-0", "marker-1", "marker-2"]);
    expect(result.hasMore).toBe(false);
  });

  it("truncates deterministically at rowBudget across concurrent chunks and skips further waves", async () => {
    const parents = Array.from({ length: 400 }, (_, index) => task(`b-${index}`));
    const rowsByChunk = new Map<string, Issue[]>([
      ["b-0", [task("c0-0", "b-0"), task("c0-1", "b-1"), task("c0-2", "b-2")]],
      ["b-100", [task("c1-0", "b-100"), task("c1-1", "b-101"), task("c1-2", "b-102"), task("c1-3", "b-103")]],
      ["b-200", [task("c2-0", "b-200"), task("c2-1", "b-201")]],
      ["b-300", [task("c3-0", "b-300")]],
    ]);
    const dispatchedFirstIds: string[] = [];
    const result = await loadIssueHierarchyChildren("company", parents, [], 5, async (ids, limit, offset) => {
      dispatchedFirstIds.push(ids[0]!);
      return (rowsByChunk.get(ids[0]!) ?? []).slice(offset, offset + limit);
    });

    expect(dispatchedFirstIds).not.toContain("b-300");
    expect(result.issues.map((row) => row.id)).toEqual(["c0-0", "c0-1", "c0-2", "c1-0", "c1-1"]);
    expect(result.hasMore).toBe(true);
  });

  it("caps total requested rows per wave to remaining rowBudget on 250-parent lists", async () => {
    const parents = Array.from({ length: 250 }, (_, index) => task(`cap-${index}`));
    const initialWaveLimits: number[] = [];
    const leafResult = await loadIssueHierarchyChildren("company", parents, [], 100, async (ids, limit) => {
      if (ids.length > 1) initialWaveLimits.push(limit);
      return ids[0] === "cap-0" ? [task("leaf-0", "cap-0")] : [];
    });

    expect(initialWaveLimits).toEqual([34, 33, 33]);
    expect(initialWaveLimits.reduce((sum, value) => sum + value, 0)).toBe(100);
    expect(leafResult.issues.map((row) => row.id)).toEqual(["leaf-0"]);
    expect(leafResult.hasMore).toBe(false);

    const denseCalls: Array<{ firstId: string; limit: number; offset: number }> = [];
    const denseChunk0 = Array.from({ length: 120 }, (_, index) => task(`d0-${index}`, "cap-0"));
    const denseChunk1 = Array.from({ length: 120 }, (_, index) => task(`d1-${index}`, "cap-100"));
    const denseChunk2 = Array.from({ length: 120 }, (_, index) => task(`d2-${index}`, "cap-200"));
    const denseResult = await loadIssueHierarchyChildren("company", parents, [], 100, async (ids, limit, offset) => {
      denseCalls.push({ firstId: ids[0]!, limit, offset });
      const source = ids[0] === "cap-0" ? denseChunk0 : ids[0] === "cap-100" ? denseChunk1 : denseChunk2;
      return source.slice(offset, offset + limit);
    });

    expect(denseResult.issues).toHaveLength(100);
    expect(denseResult.issues.map((row) => row.id)).toEqual(denseChunk0.slice(0, 100).map((row) => row.id));
    expect(denseResult.hasMore).toBe(true);
    expect(denseCalls).toEqual([
      { firstId: "cap-0", limit: 34, offset: 0 },
      { firstId: "cap-100", limit: 33, offset: 0 },
      { firstId: "cap-200", limit: 33, offset: 0 },
      { firstId: "cap-0", limit: 66, offset: 34 },
    ]);
  });

  it("loads large ancestor frontiers in bounded waves of 3 with deterministic order", async () => {
    const parentIds = Array.from({ length: 400 }, (_, index) => `anc-${index}`);
    let inFlight = 0;
    let maxInFlight = 0;
    const result = await loadIssueHierarchyAncestors("company", parentIds, async (ids) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const delay = ids[0] === "anc-0" ? 15 : ids[0] === "anc-100" ? 5 : 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
      inFlight -= 1;
      return [task(ids[0]!, null)];
    });

    expect(maxInFlight).toBe(3);
    expect(result.map((row) => row.id)).toEqual(["anc-0", "anc-100", "anc-200", "anc-300"]);
  });

  it("aborts cleanly mid-wave without dispatching subsequent chunk waves", async () => {
    const parents = Array.from({ length: 400 }, (_, index) => task(`a-${index}`));
    const controller = new AbortController();
    let calls = 0;

    await expect(
      loadIssueHierarchyChildren(
        "company",
        parents,
        [],
        500,
        async (ids) => {
          calls += 1;
          if (ids[0] === "a-100") {
            controller.abort();
          }
          return [task(`child-${ids[0]}`, ids[0])];
        },
        { signal: controller.signal },
      ),
    ).rejects.toThrow();

    expect(calls).toBe(3);
  });
});
