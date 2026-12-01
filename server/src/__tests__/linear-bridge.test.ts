import { describe, expect, it, vi } from "vitest";
import { LINEAR_BRIDGE_ORIGIN_KIND, type IssueStatus } from "@paperclipai/shared";
import {
  FROM_PAPERCLIP_PREFIX,
  runLinearBridgeSync,
  type BridgeLink,
  type BridgeStore,
  type BridgeTask,
  type BridgeTaskComment,
  type IssueSyncState,
} from "../services/linear-bridge/engine.js";
import {
  createLinearBridgeClient,
  LINEAR_BRIDGE_QUERIES,
  type LinearBridgeClient,
  type LinearBridgeIssue,
} from "../services/linear-bridge/linear-client.js";
import { fakeLinear, linearIssue, state, STATES } from "./helpers/linear-bridge-fakes.js";
import {
  linearStateForPaperclip,
  paperclipPriorityForLinear,
  paperclipStatusForLinear,
  parseLinearProjectRef,
  referencesLinearIdentifier,
  type LinearWorkflowState,
} from "../services/linear-bridge/mapping.js";
import { linearBridgeIntervalMs } from "../services/linear-bridge/scheduler.js";

// Every Linear response here is invented. Nothing talks to Linear.

const LINKED_AT = new Date("2026-11-01T00:00:00.000Z");
const LINK: BridgeLink = {
  companyId: "company-1",
  projectId: "project-falcon",
  linearProjectId: "lin-project-falcon",
  linearTeamId: "lin-team-acme",
  linearTeamKey: "ACME",
  linkedAt: LINKED_AT,
};

function task(id: string, overrides: Partial<BridgeTask> = {}): BridgeTask {
  return {
    id,
    identifier: `VET-${id}`,
    title: `Task ${id}`,
    description: null,
    status: "todo",
    priority: "medium",
    parentId: null,
    originKind: "manual",
    hasAssignee: false,
    createdAt: new Date("2026-10-15T00:00:00.000Z"),
    refsText: "",
    ...overrides,
  };
}

/** One clock for the fake Paperclip side and the engine, so "before" and "after" a sync are real. */
let clock = Date.parse("2026-11-04T00:00:00.000Z");

/** An in-memory Paperclip side. It has no delete or move operation at all. */
function memoryStore(initialTasks: BridgeTask[] = [], labelNames: string[] = []) {
  const tasks = new Map(initialTasks.map((t) => [t.id, { ...t }]));
  const syncs = new Map<string, IssueSyncState>();
  const comments = new Map<string, BridgeTaskComment[]>();
  const commentSyncs: Array<{ issueId: string; linearIssueId: string; linearCommentId: string; paperclipCommentId: string; direction: string }> = [];
  const taskLabels = new Map<string, Set<string>>();
  let n = 0;
  const writes: string[] = [];
  const store: BridgeStore = {
    async listProjectTasks() { return [...tasks.values()].map((t) => ({ ...t })); },
    async getTask(id) { const t = tasks.get(id); return t ? { ...t } : null; },
    async listIssueSyncs() { return [...syncs.values()].map((s) => structuredClone(s)); },
    async saveIssueSync(s) { writes.push("saveIssueSync"); syncs.set(s.issueId, structuredClone(s)); },
    async createTask(input) {
      writes.push("createTask");
      const id = `new-${++n}`;
      const t = task(id, {
        title: input.title, description: input.description, status: input.status, priority: input.priority,
        originKind: LINEAR_BRIDGE_ORIGIN_KIND, createdAt: new Date(clock += 1000),
      });
      tasks.set(id, t);
      return { ...t };
    },
    async updateTask(id, patch) {
      writes.push("updateTask");
      const t = tasks.get(id)!;
      Object.assign(t, patch);
    },
    async addLabelsByName(id, names) {
      writes.push("addLabelsByName");
      const set = taskLabels.get(id) ?? new Set<string>();
      for (const name of names) {
        const match = labelNames.find((l) => l.toLowerCase() === name.toLowerCase());
        if (match) set.add(match);
      }
      taskLabels.set(id, set);
    },
    async addSystemComment(id, body) {
      writes.push("addSystemComment");
      const c: BridgeTaskComment = { id: `pc-comment-${++n}`, body, authorType: "system", authorName: null, createdAt: new Date(clock += 1000) };
      comments.set(id, [...(comments.get(id) ?? []), c]);
      return { id: c.id };
    },
    async listTaskComments(id) { return [...(comments.get(id) ?? [])]; },
    async listCommentSyncs(id) { return commentSyncs.filter((c) => c.issueId === id); },
    async saveCommentSync(row) { writes.push("saveCommentSync"); commentSyncs.push(row); },
  };
  const userComment = (issueId: string, body: string, authorName = "Sam Rivera", authorType: BridgeTaskComment["authorType"] = "user") => {
    const c: BridgeTaskComment = { id: `pc-comment-${++n}`, body, authorType, authorName, createdAt: new Date(clock += 1000) };
    comments.set(issueId, [...(comments.get(issueId) ?? []), c]);
    return c;
  };
  return { store, tasks, syncs, comments, commentSyncs, taskLabels, writes, userComment };
}

async function sync(store: BridgeStore, client: LinearBridgeClient, dryRun = false) {
  return runLinearBridgeSync({ link: LINK, store, client, dryRun, now: () => new Date(clock += 1000) });
}

describe("status mapping", () => {
  it("maps every Linear state type to a Paperclip status", () => {
    expect(paperclipStatusForLinear(state("st-triage"))).toBe("backlog");
    expect(paperclipStatusForLinear(state("st-backlog"))).toBe("backlog");
    expect(paperclipStatusForLinear(state("st-todo"))).toBe("todo");
    expect(paperclipStatusForLinear(state("st-progress"), { hasAssignee: true })).toBe("in_progress");
    expect(paperclipStatusForLinear(state("st-review"))).toBe("in_review");
    expect(paperclipStatusForLinear({ name: "Blocked", type: "started" })).toBe("blocked");
    expect(paperclipStatusForLinear(state("st-done"))).toBe("done");
    expect(paperclipStatusForLinear(state("st-canceled"))).toBe("cancelled");
    expect(paperclipStatusForLinear(state("st-duplicate"))).toBe("cancelled");
    expect(paperclipStatusForLinear(state("st-done"), { archived: true })).toBe("cancelled");
  });

  it("uses todo for a started Linear issue whose task has no assignee", () => {
    expect(paperclipStatusForLinear(state("st-progress"), { hasAssignee: false })).toBe("todo");
  });

  it("maps every Paperclip status back to a Linear state of the team", () => {
    const pick = (s: IssueStatus) => linearStateForPaperclip(s, STATES)?.id ?? null;
    expect(pick("backlog")).toBe("st-backlog");
    expect(pick("todo")).toBe("st-todo");
    expect(pick("in_progress")).toBe("st-progress");
    expect(pick("in_review")).toBe("st-review");
    expect(pick("blocked")).toBeNull();
    expect(pick("done")).toBe("st-done");
    expect(pick("cancelled")).toBe("st-canceled");
  });

  it("maps Linear priority to Paperclip priority", () => {
    expect([0, 1, 2, 3, 4, null].map(paperclipPriorityForLinear)).toEqual(["medium", "critical", "high", "medium", "low", "medium"]);
  });
});

describe("parsing and matching", () => {
  it("reads a Linear project URL, slug id or UUID", () => {
    expect(parseLinearProjectRef("https://linear.app/acme/project/falcon-launch-0a1b2c3d4e5f/overview")).toBe("0a1b2c3d4e5f");
    expect(parseLinearProjectRef("falcon-launch-0a1b2c3d4e5f")).toBe("0a1b2c3d4e5f");
    expect(parseLinearProjectRef("11111111-2222-4333-8444-555555555555")).toBe("11111111-2222-4333-8444-555555555555");
    expect(parseLinearProjectRef("https://example.com/project/x")).toBeNull();
    expect(parseLinearProjectRef("")).toBeNull();
  });

  it("matches whole Linear identifiers only", () => {
    expect(referencesLinearIdentifier("Fix ACME-12 crash", "ACME-12")).toBe(true);
    expect(referencesLinearIdentifier("see https://linear.app/acme/issue/ACME-12/crash", "ACME-12")).toBe(true);
    expect(referencesLinearIdentifier("Fix ACME-123 crash", "ACME-12")).toBe(false);
    expect(referencesLinearIdentifier("XACME-12", "ACME-12")).toBe(false);
  });

  it("clamps the poll interval to 2-5 minutes", () => {
    expect(linearBridgeIntervalMs(undefined)).toBe(180_000);
    expect(linearBridgeIntervalMs("1000")).toBe(120_000);
    expect(linearBridgeIntervalMs("9999999")).toBe(300_000);
    expect(linearBridgeIntervalMs("240000")).toBe(240_000);
  });
});

describe("initial import", () => {
  function fixture() {
    const linear = fakeLinear([
      linearIssue(1, { labels: ["Bug", "Customer"], comments: [{ id: "lc-1", body: "First note", createdAt: "2026-10-02T00:00:00.000Z", authorName: "Avery Chen" }] }),
      linearIssue(2, { title: "Checkout flow", description: "Linear's description", priority: 1, state: state("st-done") }),
      linearIssue(3, { state: state("st-canceled") }),
      linearIssue(4, { archivedAt: "2026-10-20T00:00:00.000Z" }),
    ]);
    const mem = memoryStore([
      task("t-existing", { title: "Old checkout task", description: "Tracked in ACME-2 already" }),
      task("t-unrelated", { title: "Something else" }),
    ], ["bug"]);
    return { linear, mem };
  }

  it("dry run reports create, match and update counts and writes nothing", async () => {
    const { linear, mem } = fixture();
    const summary = await sync(mem.store, linear.client, true);
    expect(summary).toMatchObject({ dryRun: true, create: 1, match: 1, update: 0, skipped: 2, createInLinear: 0 });
    expect(summary.samples.create).toEqual(["ACME-1"]);
    expect(summary.samples.match).toEqual(["ACME-2 = VET-t-existing"]);
    expect(mem.writes).toEqual([]);
    expect(linear.mutations()).toEqual([]);
  });

  it("creates tasks for new issues, matches a task that names the ORG id, and skips closed issues", async () => {
    const { linear, mem } = fixture();
    const summary = await sync(mem.store, linear.client);
    expect(summary).toMatchObject({ create: 1, match: 1, skipped: 2, errors: [] });

    const created = [...mem.tasks.values()].find((t) => t.originKind === LINEAR_BRIDGE_ORIGIN_KIND)!;
    expect(created).toMatchObject({ title: "Linear issue 1", description: "Body of 1", status: "todo", priority: "medium" });
    expect(mem.syncs.get(created.id)).toMatchObject({ linearIssueId: "lin-issue-1", linearIdentifier: "ACME-1" });
    expect([...(mem.taskLabels.get(created.id) ?? [])]).toEqual(["bug"]);
    expect(mem.comments.get(created.id)?.map((c) => c.body)).toEqual(["**Avery Chen in Linear:**\n\nFirst note"]);

    // Matched, not duplicated. Linear wins and the Paperclip version is kept.
    expect(mem.tasks.size).toBe(3);
    const matched = mem.tasks.get("t-existing")!;
    expect(matched).toMatchObject({ title: "Checkout flow", description: "Linear's description", status: "done", priority: "critical" });
    expect(mem.syncs.get("t-existing")).toMatchObject({ linearIssueId: "lin-issue-2" });
    const kept = mem.comments.get("t-existing")!.at(-1)!.body;
    expect(kept).toContain("Linked to ACME-2");
    expect(kept).toContain("> Old checkout task");
    expect(kept).toContain("> Tracked in ACME-2 already");

    // The import never wrote to Linear: existing tasks stay out of Linear, pre-link tasks aren't pushed.
    expect(linear.mutations()).toEqual([]);
  });

  it("a second pass is a no-op", async () => {
    const { linear, mem } = fixture();
    await sync(mem.store, linear.client);
    const writes = mem.writes.length;
    const summary = await sync(mem.store, linear.client);
    expect(summary).toMatchObject({ create: 0, match: 0, update: 0, conflicts: 0, commentsFromLinear: 0, commentsToLinear: 0 });
    expect(mem.writes.slice(writes).filter((w) => w !== "saveIssueSync")).toEqual([]);
    expect(linear.mutations()).toEqual([]);
  });
});

describe("ongoing sync", () => {
  async function linked(issue: LinearBridgeIssue, taskOverrides: Partial<BridgeTask> = {}) {
    const linear = fakeLinear([issue]);
    const mem = memoryStore([task("t-1", { title: "x", description: `About ${issue.identifier}`, ...taskOverrides })]);
    await sync(mem.store, linear.client);
    expect(mem.syncs.get("t-1")?.linearIssueId).toBe(issue.id);
    linear.calls.length = 0;
    return { linear, mem };
  }

  it("applies Linear-side changes to the task", async () => {
    const { linear, mem } = await linked(linearIssue(1));
    const issue = linear.issues.get("lin-issue-1")!;
    issue.title = "Renamed in Linear";
    issue.state = state("st-review");
    issue.priority = 2;
    const summary = await sync(mem.store, linear.client);
    expect(summary.update).toBe(1);
    expect(mem.tasks.get("t-1")).toMatchObject({ title: "Renamed in Linear", status: "in_review", priority: "high" });
    expect(linear.mutations()).toEqual([]);
  });

  it("marks the task cancelled when the Linear issue is cancelled or archived", async () => {
    const { linear, mem } = await linked(linearIssue(1));
    linear.issues.get("lin-issue-1")!.archivedAt = "2026-11-06T00:00:00.000Z";
    await sync(mem.store, linear.client);
    expect(mem.tasks.get("t-1")!.status).toBe("cancelled");
    expect(mem.tasks.has("t-1")).toBe(true);
    expect(linear.mutations()).toEqual([]);
  });

  it("pushes Paperclip status, title and description edits, and only those fields", async () => {
    const { linear, mem } = await linked(linearIssue(1));
    Object.assign(mem.tasks.get("t-1")!, { title: "  Sharper title ", description: "New plan", status: "done", priority: "low" });
    const summary = await sync(mem.store, linear.client);
    expect(summary.update).toBe(1);
    const updates = linear.calls.filter((c) => c.method === "updateIssue");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args).toEqual(["lin-issue-1", { title: "  Sharper title ", description: "New plan", stateId: "st-done" }]);
    expect(linear.issues.get("lin-issue-1")).toMatchObject({ title: "Sharper title", description: "New plan", state: { id: "st-done" } });
  });

  it("loop guard: the bridge's own writes don't come back as changes", async () => {
    const { linear, mem } = await linked(linearIssue(1));
    // Linear trims the title it stores, so what comes back differs from what was sent.
    Object.assign(mem.tasks.get("t-1")!, { title: "  Sharper title ", status: "in_review" });
    await sync(mem.store, linear.client);
    linear.calls.length = 0;
    const writes = mem.writes.length;
    const summary = await sync(mem.store, linear.client);
    expect(summary).toMatchObject({ update: 0, unchanged: 1, conflicts: 0 });
    expect(linear.mutations()).toEqual([]);
    expect(mem.writes.slice(writes).filter((w) => w !== "saveIssueSync")).toEqual([]);
    expect(mem.tasks.get("t-1")).toMatchObject({ title: "  Sharper title ", status: "in_review" });
  });

  it("loop guard holds when Linear has no matching state (in_review lands on In Progress)", async () => {
    const noReview = STATES.filter((s) => s.id !== "st-review");
    const linear = fakeLinear([linearIssue(1)], noReview);
    const mem = memoryStore([task("t-1", { description: "ACME-1", hasAssignee: true })]);
    await sync(mem.store, linear.client);
    mem.tasks.get("t-1")!.status = "in_review";
    await sync(mem.store, linear.client);
    expect(linear.issues.get("lin-issue-1")!.state?.id).toBe("st-progress");
    linear.calls.length = 0;
    await sync(mem.store, linear.client);
    expect(mem.tasks.get("t-1")!.status).toBe("in_review");
    expect(linear.mutations()).toEqual([]);
  });

  it("conflict: Linear wins and the Paperclip version is kept as a comment", async () => {
    const { linear, mem } = await linked(linearIssue(1));
    linear.issues.get("lin-issue-1")!.title = "Linear's title";
    linear.issues.get("lin-issue-1")!.state = state("st-done");
    Object.assign(mem.tasks.get("t-1")!, { title: "Paperclip's title", status: "blocked" });
    const summary = await sync(mem.store, linear.client);
    expect(summary.conflicts).toBe(2);
    expect(mem.tasks.get("t-1")).toMatchObject({ title: "Linear's title", status: "done" });
    const note = mem.comments.get("t-1")!.at(-1)!;
    expect(note.authorType).toBe("system");
    expect(note.body).toContain("Linear is the record");
    expect(note.body).toContain("> Paperclip's title");
    expect(note.body).toContain("> blocked");
    expect(linear.calls.filter((c) => c.method === "updateIssue")).toEqual([]);
    // The conflict note stays in Paperclip.
    expect(linear.calls.filter((c) => c.method === "createComment")).toEqual([]);
  });

  it("copies comments once each way, with the From Paperclip prefix and author", async () => {
    const { linear, mem } = await linked(linearIssue(1));
    mem.userComment("t-1", "Shipped the fix", "Sam Rivera");
    mem.userComment("t-1", "Agent progress", "Builder", "agent");
    linear.issues.get("lin-issue-1")!.comments.push({ id: "lc-9", body: "Thanks!", createdAt: "2026-11-06T00:00:00.000Z", authorName: "Avery Chen" });

    const first = await sync(mem.store, linear.client);
    expect(first).toMatchObject({ commentsToLinear: 2, commentsFromLinear: 1 });
    const pushed = linear.calls.filter((c) => c.method === "createComment").map((c) => c.args[1]);
    expect(pushed).toEqual([
      `${FROM_PAPERCLIP_PREFIX}Sam Rivera\n\nShipped the fix`,
      `${FROM_PAPERCLIP_PREFIX}Builder\n\nAgent progress`,
    ]);
    expect(mem.comments.get("t-1")!.filter((c) => c.body.includes("in Linear:")).map((c) => c.body))
      .toEqual(["**Avery Chen in Linear:**\n\nThanks!"]);

    // Linear now holds the pushed comments too; none of them come back, and nothing is sent twice.
    linear.calls.length = 0;
    const second = await sync(mem.store, linear.client);
    expect(second).toMatchObject({ commentsToLinear: 0, commentsFromLinear: 0, update: 0 });
    expect(linear.mutations()).toEqual([]);
  });

  it("doesn't push comments written before the task was linked", async () => {
    const linear = fakeLinear([linearIssue(1)]);
    const mem = memoryStore([task("t-1", { description: "ACME-1" })]);
    mem.userComment("t-1", "Old discussion");
    await sync(mem.store, linear.client);
    await sync(mem.store, linear.client);
    expect(linear.calls.filter((c) => c.method === "createComment")).toEqual([]);
  });
});

describe("tasks created in Paperclip", () => {
  it("creates the Linear issue in the linked team and project, with its comments", async () => {
    const linear = fakeLinear([]);
    const mem = memoryStore([
      task("t-new", { title: "New idea", description: "Details", status: "todo", priority: "high", createdAt: new Date("2026-11-03T00:00:00.000Z") }),
      task("t-sub", { parentId: "t-new", createdAt: new Date("2026-11-03T00:00:00.000Z") }),
      task("t-old", { createdAt: new Date("2026-10-01T00:00:00.000Z") }),
      task("t-from-linear", { originKind: LINEAR_BRIDGE_ORIGIN_KIND, createdAt: new Date("2026-11-03T00:00:00.000Z") }),
      task("t-cancelled", { status: "cancelled", createdAt: new Date("2026-11-03T00:00:00.000Z") }),
    ]);
    mem.userComment("t-new", "Kickoff note");

    const dry = await sync(mem.store, linear.client, true);
    expect(dry).toMatchObject({ createInLinear: 1 });
    expect(linear.mutations()).toEqual([]);

    const summary = await sync(mem.store, linear.client);
    expect(summary).toMatchObject({ createInLinear: 1, errors: [] });
    const creates = linear.calls.filter((c) => c.method === "createIssue");
    expect(creates).toHaveLength(1);
    expect(creates[0]!.args[0]).toEqual({
      teamId: "lin-team-acme", projectId: "lin-project-falcon", title: "New idea", description: "Details", priority: 2, stateId: "st-todo",
    });
    expect(mem.syncs.get("t-new")).toMatchObject({ linearIssueId: "lin-issue-100", linearIdentifier: "ACME-100" });
    expect(linear.calls.filter((c) => c.method === "createComment").map((c) => c.args)).toEqual([
      ["lin-issue-100", `${FROM_PAPERCLIP_PREFIX}Sam Rivera\n\nKickoff note`],
    ]);

    // Next pass: the new Linear issue is already linked, so no duplicate task and no echo.
    linear.calls.length = 0;
    const again = await sync(mem.store, linear.client);
    expect(again).toMatchObject({ create: 0, match: 0, createInLinear: 0, update: 0 });
    expect(linear.mutations()).toEqual([]);
    expect(mem.tasks.size).toBe(5);
  });
});

describe("what the bridge can never do", () => {
  it("has no delete, archive, project move or assignment in any Linear call", () => {
    const all = Object.values(LINEAR_BRIDGE_QUERIES).join("\n");
    expect(all).not.toMatch(/[dD]elete|issueArchive|Unarchive|projectUpdate|assignee|subscriber/);
    const mutationKeys = Object.entries(LINEAR_BRIDGE_QUERIES)
      .filter(([, query]) => query.trimStart().startsWith("mutation"))
      .map(([key]) => key);
    expect(mutationKeys).toEqual(["issueCreate", "issueUpdate", "commentCreate"]);
  });

  it("issueUpdate only ever sends title, description and state; never projectId, teamId or assigneeId", async () => {
    const request = vi.fn(async (body: { query: string; variables?: Record<string, unknown> }, _key: string) => {
      if (body.query.includes("issueUpdate")) {
        return { issueUpdate: { success: true, issue: { id: "i", identifier: "ACME-1", url: "u", title: "t", description: null, updatedAt: "x", state: null } } };
      }
      throw new Error("unexpected");
    });
    const client = createLinearBridgeClient("lin_fake_key", request);
    await client.updateIssue("i", { title: "t", stateId: "s", ...({ projectId: "elsewhere", assigneeId: "someone", teamId: "other" } as object) });
    const sent = request.mock.calls[0]![0].variables!.input as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["stateId", "title"]);
    expect(request.mock.calls[0]![1]).toBe("lin_fake_key");
  });

  it("issueCreate always targets the linked team and project", async () => {
    const request = vi.fn(async () => ({
      issueCreate: { success: true, issue: { id: "i", identifier: "ACME-1", url: "u", title: "t", description: null, updatedAt: "x", state: null } },
    }));
    const client = createLinearBridgeClient("k", request);
    await client.createIssue({ teamId: "team", projectId: "proj", title: "t", description: null, priority: 3, stateId: null });
    expect((request.mock.calls[0] as unknown as [{ variables: { input: unknown } }])[0].variables.input)
      .toEqual({ teamId: "team", projectId: "proj", title: "t", priority: 3 });
  });

  it("pages through a project's issues, archived ones included", async () => {
    const request = vi.fn(async (body: { query: string; variables?: Record<string, unknown> }) => {
      const after = body.variables?.after;
      const node = (id: string) => ({ id, identifier: id, title: id, url: "u", updatedAt: "x", createdAt: "x", state: null });
      return after
        ? { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node("b")] } }
        : { issues: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [node("a")] } };
    });
    const client = createLinearBridgeClient("k", request);
    const issues = await client.listProjectIssues("proj");
    expect(issues.map((i) => i.id)).toEqual(["a", "b"]);
    expect(request.mock.calls[0]![0].query).toContain("includeArchived: true");
    expect(request.mock.calls[0]![0].variables).toEqual({ projectId: "proj", after: null });
  });

  it("never moves a Linear issue: one that leaves the project leaves its task alone", async () => {
    const linear = fakeLinear([linearIssue(1)]);
    const mem = memoryStore([task("t-1", { description: "ACME-1" })]);
    await sync(mem.store, linear.client);
    linear.issues.delete("lin-issue-1");
    linear.calls.length = 0;
    const summary = await sync(mem.store, linear.client);
    expect(summary.errors).toEqual([]);
    expect(mem.tasks.get("t-1")).toBeDefined();
    expect(linear.mutations()).toEqual([]);
  });

  it("reports a failing issue without stopping the rest", async () => {
    const linear = fakeLinear([linearIssue(1), linearIssue(2)]);
    const mem = memoryStore();
    const original = mem.store.createTask;
    mem.store.createTask = async (input) => {
      if (input.linearIssueId === "lin-issue-1") throw new Error("in_progress issues require an assignee");
      return original(input);
    };
    const summary = await sync(mem.store, linear.client);
    expect(summary.errors).toEqual(["ACME-1: in_progress issues require an assignee"]);
    expect(mem.tasks.size).toBe(1);
  });
});
