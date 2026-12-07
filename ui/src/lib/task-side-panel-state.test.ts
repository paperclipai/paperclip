// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import {
  readTaskSidePanelDismissals,
  readTaskSidePanelState,
  taskPanelDocumentTab,
  taskPanelPluginTab,
  taskPanelFilesTab,
  taskPanelPropertiesTab,
  taskPanelSkillTab,
  taskPanelSubtasksTab,
  writeTaskSidePanelState,
  shouldSuppressTaskPanelUntilPlan,
  openSkillPanelState,
} from "./task-side-panel-state";

describe("task side-panel persistence", () => {
  beforeEach(() => window.localStorage.clear());

  it("keeps explicit dismissals scoped and preserves them during ordinary tab and scroll writes", () => {
    const tabId = "plugin:fixture:view:agent";
    const entry = {
      state: { tabs: [taskPanelPropertiesTab()], activeTabId: "properties" },
      launcherOpen: false, userInteracted: true, autoPlanHandled: false, updatedAt: 1,
    };
    writeTaskSidePanelState("person", "company", "task", entry, dismissals => {
      dismissals.subtasks = true;
      dismissals.pluginRuns = { [tabId]: "run", unrelated: "run" };
    });
    writeTaskSidePanelState("person", "company", "task", { ...entry, updatedAt: 2 });
    expect(readTaskSidePanelState("person", "company", "task", true)?.dismissals).toEqual({
      subtasks: true, pluginRuns: { [tabId]: "run" },
    });
    expect(readTaskSidePanelDismissals("person", "company", "task").pluginRuns).toEqual({ [tabId]: "run" });
    expect(readTaskSidePanelDismissals("other", "company", "task")).toEqual({});
    expect(readTaskSidePanelDismissals("person", "other", "task")).toEqual({});
    expect(readTaskSidePanelDismissals("person", "company", "other")).toEqual({});
    writeTaskSidePanelState("person", "company", "task", entry, dismissals => {
      delete dismissals.subtasks;
      delete dismissals.pluginRuns?.[tabId];
    });
    expect(readTaskSidePanelState("person", "company", "task", true)?.dismissals).toBeUndefined();
  });

  it("preserves a reviewed document owner separately from the task conversation", () => {
    const remote = taskPanelDocumentTab("plan", "Reviewed plan", "v1", "task-b");
    const local = taskPanelDocumentTab("plan", "Local plan", "v1");
    expect(remote.id).not.toBe(local.id);
    writeTaskSidePanelState("user-1", "company-1", "task-a", {
      state: { tabs: [remote, local], activeTabId: remote.id }, launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-a", true)?.state.tabs[0]?.payload).toEqual({ kind: "issue-document", documentKey: "plan", revisionId: "v1", documentIssueId: "task-b" });
  });
  it("round-trips a plugin panel identity", () => {
    const entityId = "33333333-3333-4333-8333-333333333333";
    const panel = { entityId, slot: { pluginKey: "example.live-view", id: "screen", displayName: "Live view" } };
    const id = `plugin:example.live-view:screen:${entityId}`;
    writeTaskSidePanelState("user-1", "company-1", "task-1", {
      state: { tabs: [taskPanelPluginTab(panel)], activeTabId: id },
      launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-1", true)?.state).toMatchObject({
      tabs: [{ payload: { kind: "plugin-panel", pluginKey: "example.live-view", slotId: "screen", entityId } }], activeTabId: id,
    });
  });

  it("round-trips an intentionally empty task state", () => {
    writeTaskSidePanelState("user-1", "company-1", "task-1", {
      state: { tabs: [], activeTabId: null },
      launcherOpen: false,
      userInteracted: true,
      autoPlanHandled: true,
      updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-1", true)).toMatchObject({
      state: { tabs: [], activeTabId: null },
      userInteracted: true,
    });
  });

  it("persists and restores a skill tab", () => {
    writeTaskSidePanelState("user-1", "company-1", "task-skill", {
      state: { tabs: [taskPanelPropertiesTab(), taskPanelSkillTab("skill-1", "Release helper")], activeTabId: "skill:skill-1" },
      launcherOpen: false,
      userInteracted: true,
      autoPlanHandled: false,
      updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-skill", true)?.state).toMatchObject({
      activeTabId: "skill:skill-1",
      tabs: [{ id: "properties" }, { id: "skill:skill-1", payload: { kind: "skill", skillId: "skill-1" } }],
    });
  });

  it("keeps an onboarding panel open after skill acknowledgement", () => {
    const before = { panelBeforePlanOverrideIssueId: null };
    const opened = openSkillPanelState(before, { id: "skill-1", name: "Release helper" }, "task-1", true);
    expect(opened.panelBeforePlanOverrideIssueId).toBe("task-1");
    const acknowledged = { ...opened, skill: null };
    expect(shouldSuppressTaskPanelUntilPlan({ deferredPlanAvailable: false, panelBeforePlanOverride: acknowledged.panelBeforePlanOverrideIssueId === "task-1" })).toBe(false);
  });

  it("isolates account and company state", () => {
    writeTaskSidePanelState("user-1", "company-1", "task-1", {
      state: { tabs: [taskPanelPropertiesTab()], activeTabId: "properties" },
      launcherOpen: false,
      userInteracted: false,
      autoPlanHandled: false,
      updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-2", "company-1", "task-1", true)).toBeNull();
    expect(readTaskSidePanelState("user-1", "company-2", "task-1", true)).toBeNull();
  });

  it("drops file tabs when the experiment is disabled while keeping documents", () => {
    writeTaskSidePanelState("user-1", "company-1", "task-1", {
      state: {
        tabs: [taskPanelPropertiesTab(), taskPanelFilesTab(), taskPanelDocumentTab("plan", "Plan")],
        activeTabId: "files",
      },
      launcherOpen: false,
      userInteracted: true,
      autoPlanHandled: true,
      updatedAt: 1,
    });
    const restored = readTaskSidePanelState("user-1", "company-1", "task-1", false);
    expect(restored?.state.tabs.map((tab) => tab.id)).toEqual(["properties", "document:plan"]);
    expect(restored?.state.activeTabId).toBe("properties");
  });

  it("round-trips the Streamlined UI subtasks tab", () => {
    writeTaskSidePanelState("user-1", "company-1", "task-1", {
      state: {
        tabs: [taskPanelPropertiesTab(), taskPanelSubtasksTab()],
        activeTabId: "subtasks",
      },
      launcherOpen: false,
      userInteracted: true,
      autoPlanHandled: true,
      updatedAt: 1,
    });

    const restored = readTaskSidePanelState("user-1", "company-1", "task-1", false);
    expect(restored?.state.tabs.map((tab) => tab.id)).toEqual(["properties", "subtasks"]);
    expect(restored?.state.activeTabId).toBe("subtasks");
  });

  it("retains only the 50 most recently written tasks", () => {
    for (let index = 0; index < 52; index += 1) {
      writeTaskSidePanelState("user-1", "company-1", `task-${index}`, {
        state: { tabs: [taskPanelPropertiesTab()], activeTabId: "properties" },
        launcherOpen: false,
        userInteracted: false,
        autoPlanHandled: false,
        updatedAt: index,
      });
    }
    expect(readTaskSidePanelState("user-1", "company-1", "task-0", true)).toBeNull();
    expect(readTaskSidePanelState("user-1", "company-1", "task-51", true)).not.toBeNull();
  });
});
