import { describe, expect, it } from "vitest";
import {
  DEFAULT_TASK_VIEW,
  TASK_LAST_VIEW_KEY,
  TASKS_BARE_ROUTE_CONTEXT_KEY,
  TASK_VIEW_GROUPS,
  TASK_VIEW_KEYS,
  extractLikelyMineCompanyPrefix,
  isLikelyMineRoute,
  isTaskViewKey,
  normalizeTaskViewKey,
  resolveInitialTaskView,
  resolveStoredBareIssuesView,
  taskView,
  taskViewForInboxTab,
  taskViewPath,
  writeTaskLinkFilters,
  writeTaskStatusParams,
} from "./task-views";

function makeStorage(entries: Record<string, string> = {}): Pick<Storage, "getItem" | "length" | "key"> {
  const keys = Object.keys(entries);
  return {
    length: keys.length,
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => (Object.prototype.hasOwnProperty.call(entries, key) ? entries[key]! : null),
  };
}

describe("task views registry (PAP-670)", () => {
  it("replaces or clears shareable statuses without dropping other filters", () => {
    const params = new URLSearchParams("view=active&status=in_progress&q=deploy");
    writeTaskStatusParams(params, ["blocked", "todo"]);
    expect(params.toString()).toBe("view=all&q=deploy&status=blocked&status=todo");
    writeTaskStatusParams(params, []);
    expect(params.toString()).toBe("view=all&q=deploy");
  });

  it("keeps the archived collection when its statuses change", () => {
    const params = new URLSearchParams("view=archived");
    writeTaskStatusParams(params, ["done"]);
    expect(params.toString()).toBe("view=archived&status=done");
  });

  it("edits and clears scopes supplied by a task link together with its statuses", () => {
    const params = new URLSearchParams("view=active&assignee=a&workspace=w&status=todo&q=deploy");
    writeTaskLinkFilters(params, { assignees: ["a", "b"] });
    expect(params.getAll("assignee")).toEqual(["a", "b"]);
    expect(params.get("view")).toBe("active");
    writeTaskLinkFilters(params, { statuses: ["blocked"] });
    expect(params.getAll("assignee")).toEqual(["a", "b"]);
    expect(params.get("workspace")).toBe("w");
    writeTaskLinkFilters(params, { statuses: [], assignees: [], workspaces: [] });
    expect(params.toString()).toBe("view=all&q=deploy");
  });

  it("leaves local assignee and workspace preferences out of unscoped links", () => {
    const params = new URLSearchParams("view=all");
    writeTaskLinkFilters(params, { assignees: ["a"], workspaces: ["w"] });
    expect(params.toString()).toBe("view=all");
  });

  it("covers every legacy Inbox tab and task status preset exactly once", () => {
    const keys = TASK_VIEW_GROUPS.flatMap((group) => group.views.map((view) => view.key));
    expect(keys).toEqual([...TASK_VIEW_KEYS]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("renders the archived collection and organization views in the task list", () => {
    const [myWork, organization] = TASK_VIEW_GROUPS;

    const inboxViews = myWork.views.filter(view => view.surface === "inbox");
    expect(inboxViews.map(view => view.inboxTab)).toEqual(["mine", "unread", "blocked", "recent", "all"]);
    for (const view of inboxViews) expect(view.statuses).toBeUndefined();

    expect(myWork.views.find(view => view.key === "archived")).toMatchObject({ surface: "issues", statuses: [] });
    expect(taskViewPath("archived")).toBe("/issues?view=archived");
    for (const view of organization.views) {
      expect(view.surface).toBe("issues");
      expect(view.inboxTab).toBeUndefined();
      expect(Array.isArray(view.statuses)).toBe(true);
    }
    expect(taskView("all").statuses).toEqual([]);
    expect(taskView("active").statuses).toEqual(["todo", "in_progress", "monitoring", "in_review", "blocked"]);
    expect(taskView("backlog").statuses).toEqual(["backlog"]);
    expect(taskView("done").statuses).toEqual(["done", "cancelled"]);
  });

  it("every view carries a label and a hint for the Views menu", () => {
    for (const key of TASK_VIEW_KEYS) {
      expect(taskView(key).label.length).toBeGreaterThan(0);
      expect(taskView(key).hint.length).toBeGreaterThan(0);
    }
  });

  it("normalizes unknown view keys to null rather than guessing", () => {
    expect(normalizeTaskViewKey("blocked")).toBe("blocked");
    expect(normalizeTaskViewKey("everything")).toBe("everything");
    expect(normalizeTaskViewKey("nonsense")).toBeNull();
    expect(normalizeTaskViewKey(null)).toBeNull();
    expect(normalizeTaskViewKey("")).toBeNull();
    expect(isTaskViewKey("mine")).toBe(true);
    expect(isTaskViewKey("Mine")).toBe(false);
  });

  it("maps the retired /inbox/* tabs onto views — /inbox/all becomes Everything, not All tasks", () => {
    expect(taskViewForInboxTab("mine")).toBe("mine");
    expect(taskViewForInboxTab("recent")).toBe("recent");
    expect(taskViewForInboxTab("unread")).toBe("unread");
    expect(taskViewForInboxTab("blocked")).toBe("blocked");
    expect(taskViewForInboxTab("all")).toBe("everything");
    expect(taskViewForInboxTab("requests")).toBe(DEFAULT_TASK_VIEW);
    expect(taskViewForInboxTab(null)).toBe(DEFAULT_TASK_VIEW);
  });

  it("addresses views on the Tasks route", () => {
    expect(taskViewPath("everything")).toBe("/issues?view=everything");
  });
});

describe("resolveInitialTaskView", () => {
  it("prefers an explicit ?view=", () => {
    expect(resolveInitialTaskView("blocked", false, "done")).toBe("blocked");
    expect(resolveInitialTaskView("backlog", true, "done")).toBe("backlog");
  });

  it("falls back to the last-used view on a bare /issues", () => {
    expect(resolveInitialTaskView(null, false, "backlog")).toBe("backlog");
    expect(resolveInitialTaskView("nonsense", false, "backlog")).toBe("backlog");
    expect(resolveInitialTaskView(null, false, DEFAULT_TASK_VIEW)).toBe("all");
  });

  it("opens All tasks when an explicit inbox view carries an organization filter", () => {
    // Inbox views can't apply ?participantAgentId= and friends.
    expect(resolveInitialTaskView("mine", true, "mine")).toBe("all");
    expect(resolveInitialTaskView("everything", true, "mine")).toBe("all");
  });

  it("opens All tasks for an organization-scoped deep link so its filter is not silently dropped", () => {
    // /issues?assignee=… and friends mean the org task list; landing them on a
    // My-work view would drop the filter they carry.
    expect(resolveInitialTaskView(null, true, "mine")).toBe("all");
    expect(resolveInitialTaskView(null, true, "blocked")).toBe("all");
  });
});

describe("resolveStoredBareIssuesView & Mine route detection", () => {
  it("defaults bare /issues to All tasks when storage is empty or unset", () => {
    const empty = makeStorage();
    expect(resolveStoredBareIssuesView({ storage: empty })).toBe("all");
    expect(extractLikelyMineCompanyPrefix("/ACME/issues", "", { storage: empty })).toBeNull();
    expect(extractLikelyMineCompanyPrefix("/ACME/tasks", "", { storage: empty })).toBeNull();
    expect(isLikelyMineRoute("/ACME/issues", "", { storage: empty })).toBe(false);
  });

  it("treats explicit Mine routes as Mine regardless of stored view", () => {
    const allStored = makeStorage({ [TASK_LAST_VIEW_KEY]: "all" });
    expect(extractLikelyMineCompanyPrefix("/ACME/issues", "?view=mine", { storage: allStored })).toBe("ACME");
    expect(extractLikelyMineCompanyPrefix("/ACME/issues", "?view=inbox", { storage: allStored })).toBe("ACME");
    expect(extractLikelyMineCompanyPrefix("/ACME/inbox", "", { storage: allStored })).toBe("ACME");
    expect(extractLikelyMineCompanyPrefix("/ACME/inbox/mine", "", { storage: allStored })).toBe("ACME");
    expect(isLikelyMineRoute("/ACME/issues", "?view=mine", { storage: allStored })).toBe(true);
  });

  it("resolves coordinator v2 and legacy coordinator v1 views only for the active workspace and viewer", () => {
    const v2Key = JSON.stringify(["paperclip:coordinator-task-view:v2", "comp-1", "user-1"]);
    const coordinatorContext = JSON.stringify({ userId: "user-1", mode: "coordinator" });
    const mineStorage = makeStorage({
      "paperclip.selectedCompanyId": "comp-1",
      [TASKS_BARE_ROUTE_CONTEXT_KEY]: coordinatorContext,
      [v2Key]: "mine",
      [TASK_LAST_VIEW_KEY]: "all",
    });
    expect(resolveStoredBareIssuesView({ storage: mineStorage, companyId: "comp-1", userId: "user-1", coordinatorEnabled: true })).toBe("mine");
    expect(resolveStoredBareIssuesView({ storage: mineStorage })).toBe("mine");
    expect(isLikelyMineRoute("/ACME/issues", "", { storage: mineStorage, companyId: "comp-1", userId: "user-1", coordinatorEnabled: true })).toBe(true);
    expect(isLikelyMineRoute("/ACME/issues", "?assignee=agent-1", { storage: mineStorage, companyId: "comp-1", userId: "user-1", coordinatorEnabled: true })).toBe(false);
    expect(isLikelyMineRoute("/ACME/issues", "?status=todo", { storage: mineStorage, companyId: "comp-1", userId: "user-1", coordinatorEnabled: true })).toBe(false);
    expect(isLikelyMineRoute("/ACME/issues", "?workspaceId=ws-1", { storage: mineStorage })).toBe(false);
    expect(isLikelyMineRoute("/ACME/issues", "?label=urgent", { storage: mineStorage })).toBe(false);
    expect(isLikelyMineRoute("/ACME/issues", "?sortField=updated", { storage: mineStorage })).toBe(false);
    expect(isLikelyMineRoute("/ACME/issues", "?sortDir=asc", { storage: mineStorage })).toBe(false);

    // Switching from coordinator (where Mine was saved) to classic/organization or streamlined All must NOT report Mine.
    const switchedToClassic = makeStorage({
      "paperclip.selectedCompanyId": "comp-1",
      [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "organization" }),
      [v2Key]: "mine",
      [TASK_LAST_VIEW_KEY]: "mine",
    });
    expect(resolveStoredBareIssuesView({ storage: switchedToClassic })).toBe("all");
    expect(isLikelyMineRoute("/ACME/issues", "", { storage: switchedToClassic })).toBe(false);

    const switchedToStreamlinedAll = makeStorage({
      "paperclip.selectedCompanyId": "comp-1",
      [TASKS_BARE_ROUTE_CONTEXT_KEY]: JSON.stringify({ userId: "user-1", mode: "streamlined" }),
      [v2Key]: "mine",
      [TASK_LAST_VIEW_KEY]: "all",
    });
    expect(resolveStoredBareIssuesView({ storage: switchedToStreamlinedAll })).toBe("all");
    expect(isLikelyMineRoute("/ACME/issues", "", { storage: switchedToStreamlinedAll })).toBe(false);

    // Without a known workspace mode, fail closed to All even if stale coordinator or streamlined keys exist.
    const unknownWorkspaceMode = makeStorage({
      "paperclip.selectedCompanyId": "comp-1",
      [v2Key]: "mine",
      [TASK_LAST_VIEW_KEY]: "mine",
    });
    expect(resolveStoredBareIssuesView({ storage: unknownWorkspaceMode })).toBe("all");

    const allV2WithStaleLastView = makeStorage({
      "paperclip.selectedCompanyId": "comp-1",
      [TASKS_BARE_ROUTE_CONTEXT_KEY]: coordinatorContext,
      [v2Key]: "all",
      [TASK_LAST_VIEW_KEY]: "mine",
    });
    expect(resolveStoredBareIssuesView({ storage: allV2WithStaleLastView, companyId: "comp-1", userId: "user-1", coordinatorEnabled: true })).toBe("all");
    expect(resolveStoredBareIssuesView({ storage: allV2WithStaleLastView })).toBe("all");
    expect(isLikelyMineRoute("/ACME/issues", "", { storage: allV2WithStaleLastView })).toBe(false);

    const legacyV1Inbox = makeStorage({
      [TASKS_BARE_ROUTE_CONTEXT_KEY]: coordinatorContext,
      "paperclip:task-list-view:v1:coordinator:user-1": "inbox",
    });
    expect(resolveStoredBareIssuesView({ storage: legacyV1Inbox, companyId: "comp-1", userId: "user-1", coordinatorEnabled: true })).toBe("mine");
    expect(resolveStoredBareIssuesView({ storage: legacyV1Inbox })).toBe("mine");
    // Another user's legacy key must not bleed into user-2.
    expect(resolveStoredBareIssuesView({ storage: legacyV1Inbox, companyId: "comp-1", userId: "user-2", coordinatorEnabled: true })).toBe("all");
  });

  it("respects streamlined tasks last-view only when combinedInboxTasksEnabled is explicitly enabled", () => {
    const streamlinedMine = makeStorage({ [TASK_LAST_VIEW_KEY]: "mine" });
    expect(resolveStoredBareIssuesView({ storage: streamlinedMine, coordinatorEnabled: false, combinedInboxTasksEnabled: true })).toBe("mine");
    expect(resolveStoredBareIssuesView({ storage: streamlinedMine, coordinatorEnabled: false, combinedInboxTasksEnabled: false })).toBe("all");
    expect(resolveStoredBareIssuesView({ storage: streamlinedMine, coordinatorEnabled: false })).toBe("all");
  });
});
