import { describe, expect, it, vi } from "vitest";
import { readInboxMine } from "./inbox-mine-read.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
type Row = { id: string; parentId?: string; interruption?: string | { state?: string | null } | null };
const sourceError = (_error: unknown, source: string) => ({ status: 503, message: `${source} unavailable` });

describe("Mine read composition", () => {
  it("loads failure state before the primary list finishes and reveals one complete snapshot", async () => {
    const primary = deferred<Row[]>(), rich = deferred<Row[]>();
    const loadContext = vi.fn((ids: string[], projection: string) => projection === "rows"
      ? rich.promise : Promise.resolve(ids.map((id) => ({ id }))));
    const result = readInboxMine({
      loadIssues: () => primary.promise,
      loadFailures: async () => [{ id: "run", issueId: "failure" }],
      loadContext, sourceError,
    });
    await vi.waitFor(() => expect(loadContext).toHaveBeenCalledWith(["failure"], "rows"));
    primary.resolve([{ id: "child", parentId: "parent" }]);
    await vi.waitFor(() => expect(loadContext).toHaveBeenCalledWith(["parent"], "index"));
    const settled = vi.fn();
    void result.then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    rich.resolve([{ id: "failure", interruption: "current" }]);
    expect(await result).toMatchObject({
      issues: [{ id: "child", parentId: "parent" }],
      contextIssues: [{ id: "parent" }, { id: "failure", interruption: "current" }],
      failureIssueIds: ["failure"],
    });
  });

  it("reuses indexed parents, preserves rich overlap, and records known missing failures", async () => {
    const loadContext = vi.fn(async (ids: string[], projection: string) => ids.filter((id) => id !== "missing")
      .map((id) => ({ id, ...(projection === "rows" ? { interruption: "resolved" } : {}) })));
    const result = await readInboxMine({
      loadIssues: async () => [{ id: "indexed" }, { id: "a", parentId: "indexed" }, { id: "b", parentId: "overlap" }],
      loadFailures: async () => [{ id: "run-a", issueId: "overlap" }, { id: "run-b", contextSnapshot: { taskId: "missing" } }],
      loadContext, sourceError,
    });
    expect(loadContext.mock.calls.every(([ids]) => !ids.includes("indexed"))).toBe(true);
    expect(result.contextIssues).toEqual([{ id: "overlap", interruption: "resolved" }]);
    expect(result.failureIssueIds).toEqual(["missing", "overlap"]);
  });

  it("keeps tasks and captions when the optional run read fails", async () => {
    const result = await readInboxMine({
      loadIssues: async () => [{ id: "child", parentId: "parent" }],
      loadFailures: async (): Promise<{ id: string }[]> => { throw new Error("private database detail"); },
      loadContext: async (ids) => ids.map((id) => ({ id })), sourceError,
    });
    expect(result.contextIssues).toEqual([{ id: "parent" }]);
    expect(result.failureRuns).toEqual([]);
    expect(result.failureError).toEqual({ status: 503, message: "failures unavailable" });
  });

  it("keeps parent captions when rich context fails without claiming verified failure state", async () => {
    const result = await readInboxMine({
      loadIssues: async () => [{ id: "child", parentId: "parent" }],
      loadFailures: async () => [{ id: "run", issueId: "failure" }],
      loadContext: async (ids, projection) => {
        if (projection === "rows") throw new Error("read failed");
        return ids.map((id) => ({ id }));
      }, sourceError,
    });
    expect(result.contextIssues).toEqual([{ id: "parent" }]);
    expect(result.failureIssueIds).toEqual([]);
    expect(result.contextError).toEqual({ status: 503, message: "context unavailable" });
  });

  it("bounds context batches even with a full failed-run window", async () => {
    const loadContext = vi.fn(async (ids: string[]) => ids.map((id) => ({ id })));
    const result = await readInboxMine({
      loadIssues: async (): Promise<Row[]> => [],
      loadFailures: async () => Array.from({ length: 200 }, (_, i) => ({ id: `run-${i}`, issueId: `issue-${i}` })),
      loadContext, sourceError,
    });
    expect(loadContext.mock.calls.map(([ids]) => ids.length)).toEqual([100, 100]);
    expect(result.failureIssueIds).toHaveLength(200);
  });

  it("reads context batches concurrently and keeps their order", async () => {
    const batches = [deferred<Row[]>(), deferred<Row[]>()];
    const loadContext = vi.fn((_ids: string[]) => batches[loadContext.mock.calls.length - 1]!.promise);
    const result = readInboxMine({
      loadIssues: async (): Promise<Row[]> => [],
      loadFailures: async () => Array.from({ length: 150 }, (_, i) => ({ id: `run-${i}`, issueId: `issue-${String(i).padStart(3, "0")}` })),
      loadContext, sourceError,
    });
    await vi.waitFor(() => expect(loadContext).toHaveBeenCalledTimes(2));
    batches[1]!.resolve([{ id: "issue-149" }]);
    batches[0]!.resolve([{ id: "issue-000" }]);
    expect((await result).contextIssues).toEqual([{ id: "issue-000" }, { id: "issue-149" }]);
  });

  it("starts rich failure context from candidate runs before run authorization and redaction finish", async () => {
    const authorized = deferred<Array<{ id: string; issueId?: string }>>();
    const loadContext = vi.fn(async (ids: string[], projection: string) =>
      ids.map((id) => ({ id, ...(projection === "rows" ? { interruption: "failed" } : {}) })));
    const result = readInboxMine({
      loadIssues: async (): Promise<Row[]> => [],
      loadFailures: async (opts) => {
        opts?.onCandidateRuns?.([
          { id: "run-a", issueId: "issue-a" }, { id: "run-b", issueId: "issue-b" }, { id: "run-c", contextSnapshot: { issueId: "issue-c" } },
        ]);
        return authorized.promise;
      },
      loadContext, sourceError,
    });
    await vi.waitFor(() => expect(loadContext).toHaveBeenCalledWith(["issue-a", "issue-b", "issue-c"], "rows"));
    authorized.resolve([{ id: "run-a", issueId: "issue-a" }, { id: "run-b" }, { id: "run-c", issueId: "issue-c" }]);
    const snapshot = await result;
    expect(loadContext.mock.calls.filter(([, projection]) => projection === "rows")).toHaveLength(1);
    expect(snapshot.contextIssues).toEqual([{ id: "issue-a", interruption: "failed" }, { id: "issue-c", interruption: "failed" }]);
    expect(snapshot.failureIssueIds).toEqual(["issue-a", "issue-c"]);
  });

  it("reads the exact failure context when final runs name a task outside the candidates", async () => {
    const loadContext = vi.fn(async (ids: string[]) => ids.map((id) => ({ id })));
    const snapshot = await readInboxMine({
      loadIssues: async (): Promise<Row[]> => [],
      loadFailures: async (opts) => {
        opts?.onCandidateRuns?.([{ id: "run-a", issueId: "issue-a" }]);
        return [{ id: "run-a", issueId: "issue-b" }];
      },
      loadContext, sourceError,
    });
    expect(loadContext.mock.calls).toEqual([[["issue-a"], "rows"], [["issue-b"], "rows"]]);
    expect(snapshot.contextIssues).toEqual([{ id: "issue-b" }]);
    expect(snapshot.failureIssueIds).toEqual(["issue-b"]);
  });

  it("retries the exact failure context when the early candidate read fails", async () => {
    let attempts = 0;
    const loadContext = vi.fn(async (ids: string[]) => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient");
      return ids.map((id) => ({ id }));
    });
    const snapshot = await readInboxMine({
      loadIssues: async (): Promise<Row[]> => [],
      loadFailures: async (opts) => {
        opts?.onCandidateRuns?.([{ id: "run-a", issueId: "issue-a" }]);
        return [{ id: "run-a", issueId: "issue-a" }];
      },
      loadContext, sourceError,
    });
    expect(loadContext).toHaveBeenCalledTimes(2);
    expect(snapshot.contextIssues).toEqual([{ id: "issue-a" }]);
    expect(snapshot).not.toHaveProperty("contextError");
  });

  it("drops early candidate context when the run read fails after listing candidates", async () => {
    const loadContext = vi.fn(async (ids: string[]) => ids.map((id) => ({ id })));
    const snapshot = await readInboxMine({
      loadIssues: async (): Promise<Row[]> => [],
      loadFailures: async (opts): Promise<Array<{ id: string }>> => {
        opts?.onCandidateRuns?.([{ id: "run-a", issueId: "issue-a" }]);
        throw new Error("redaction unavailable");
      },
      loadContext, sourceError,
    });
    expect(snapshot.contextIssues).toEqual([]);
    expect(snapshot.failureIssueIds).toEqual([]);
    expect(snapshot.failureError).toEqual({ status: 503, message: "failures unavailable" });
  });

  it("does not release the read while another started branch still runs after a primary error", async () => {
    const rich = deferred<Row[]>();
    const loadContext = vi.fn(() => rich.promise);
    const result = readInboxMine({
      loadIssues: async (): Promise<Row[]> => { throw new Error("primary unavailable"); },
      loadFailures: async () => [{ id: "run", issueId: "failure" }],
      loadContext, sourceError,
    });
    const rejected = vi.fn();
    const observed = result.catch(rejected);
    await vi.waitFor(() => expect(loadContext).toHaveBeenCalled());
    expect(rejected).not.toHaveBeenCalled();
    rich.resolve([]);
    await observed;
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: "primary unavailable" }));
  });

  it("starts parent caption reads as soon as onPageRows fires while primary enrichment is still in flight", async () => {
    const primary = deferred<Row[]>(), parents = deferred<Row[]>();
    const loadContext = vi.fn((_ids: string[], projection: string) =>
      projection === "index" ? parents.promise : Promise.resolve([]),
    );
    const result = readInboxMine({
      loadIssues: async (opts) => {
        opts?.onPageRows?.([{ id: "child", parentId: "parent-1" }]);
        return primary.promise;
      },
      loadFailures: async () => [],
      loadContext,
      sourceError,
    });
    await vi.waitFor(() => expect(loadContext).toHaveBeenCalledWith(["parent-1"], "index"));
    parents.resolve([{ id: "parent-1" }]);
    primary.resolve([{ id: "child", parentId: "parent-1" }]);
    expect(await result).toMatchObject({
      issues: [{ id: "child", parentId: "parent-1" }],
      contextIssues: [{ id: "parent-1" }],
      failureIssueIds: [],
    });
  });

  it("excludes failureRuns whose target issue has a resolved interruption", async () => {
    const result = await readInboxMine({
      loadIssues: async () => [{ id: "primary-resolved", interruption: { state: "resolved" } }],
      loadFailures: async () => [
        { id: "run-resolved-primary", issueId: "primary-resolved" },
        { id: "run-resolved-context", issueId: "context-resolved" },
        { id: "run-active", issueId: "active-issue" },
        { id: "run-no-issue" },
      ],
      loadContext: async () => [
        { id: "context-resolved", interruption: { state: "resolved" } },
        { id: "active-issue", interruption: { state: "waiting_human" } },
      ],
      sourceError,
    });
    expect(result.failureRuns.map((run) => run.id)).toEqual(["run-active", "run-no-issue"]);
  });
});
