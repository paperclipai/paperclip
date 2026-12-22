// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  carryableTaskPanelState,
  carryTaskPanelStateTo,
  readCarriedTaskPanelState,
  resetCarriedTaskPanelStateForTests,
  retireCarriedTaskPanelState,
  taskPanelAttachmentTab,
  taskPanelBrowserTab,
  readTaskSidePanelState,
  taskPanelDocumentTab,
  taskPanelPluginTab,
  taskPanelFilesTab,
  taskPanelPropertiesTab,
  taskPanelRecordTab,
  taskPanelSkillTab,
  taskPanelSubtasksTab,
  taskPanelTaskTab,
  writeTaskSidePanelState,
  shouldSuppressTaskPanelUntilPlan,
  openSkillPanelState,
} from "./task-side-panel-state";

describe("task side-panel persistence", () => {
  beforeEach(() => window.localStorage.clear());

  it("preserves a reviewed document owner separately from the task conversation", () => {
    const remote = taskPanelDocumentTab("plan", "Reviewed plan", "v1", "task-b");
    const local = taskPanelDocumentTab("plan", "Local plan", "v1");
    expect(remote.id).not.toBe(local.id);
    writeTaskSidePanelState("user-1", "company-1", "task-a", {
      state: { tabs: [remote, local], activeTabId: remote.id }, launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-a", true)?.state.tabs[0]?.payload).toEqual({ kind: "issue-document", documentKey: "plan", revisionId: "v1", documentIssueId: "task-b" });
  });
  it("round-trips a task read in the panel and keys it by its path id", () => {
    const tab = taskPanelTaskTab("PAP-12", "Ship the billing page");
    expect(tab).toMatchObject({ id: "task:PAP-12", label: "PAP-12", ariaLabel: "PAP-12: Ship the billing page", contentMode: "padded" });
    const byId = taskPanelTaskTab("33333333-3333-4333-8333-333333333333", "Untracked task");
    expect(byId.label).toBe("Untracked task");
    writeTaskSidePanelState("user-1", "company-1", "task-1", {
      state: { tabs: [tab, { ...tab, id: "task:bad", payload: { kind: "task", taskRef: "" } }], activeTabId: tab.id },
      launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: 1,
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-1", true)?.state).toMatchObject({
      tabs: [{ id: "task:PAP-12", payload: { kind: "task", taskRef: "PAP-12" } }], activeTabId: "task:PAP-12",
    });
    expect(readTaskSidePanelState("user-1", "company-1", "task-1", true)?.state.tabs).toHaveLength(1);
  });
  it("carries to another task only the tabs that mean something beside it", () => {
    const plan = taskPanelDocumentTab("plan", "Plan");
    const remote = taskPanelDocumentTab("spec", "Spec", undefined, "task-z");
    const state = {
      tabs: [
        taskPanelPropertiesTab(), taskPanelSubtasksTab(), taskPanelTaskTab("PAP-12", "Ship it"), taskPanelSkillTab("skill-1", "Review"),
        plan, remote, taskPanelFilesTab(), taskPanelAttachmentTab("file-1", "notes.txt"),
        taskPanelBrowserTab("33333333-3333-4333-8333-333333333333"),
      ],
      activeTabId: plan.id,
    };
    const carried = carryableTaskPanelState(state, { id: "task-a" });
    expect(carried.tabs.map((tab) => tab.id)).toEqual([
      "properties", "subtasks", "task:PAP-12", "skill:skill-1", "document:task-a:plan", "document:task-z:spec",
    ]);
    expect(carried.activeTabId).toBe("document:task-a:plan");
    expect(carried.tabs[4]?.payload).toEqual({ kind: "issue-document", documentKey: "plan", documentIssueId: "task-a" });
    expect(carryableTaskPanelState({ ...state, activeTabId: "files" }, { id: "task-a" }).activeTabId).toBeNull();
  });
  it("hands carried tabs only to the task that was opened, briefly, and never the task's own tab", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
    resetCarriedTaskPanelStateForTests();
    carryTaskPanelStateTo("PAP-12", {
      tabs: [taskPanelSubtasksTab(), taskPanelTaskTab("PAP-12", "Ship it"), taskPanelTaskTab("PAP-13", "Next")],
      activeTabId: "task:PAP-12",
    }, { id: "task-a" });
    expect(readCarriedTaskPanelState({ id: "uuid-9", identifier: "PAP-9" })).toBeNull();
    expect(readCarriedTaskPanelState({ id: "uuid-12", identifier: "PAP-12" })).toMatchObject({
      tabs: [{ id: "subtasks" }, { id: "task:PAP-13" }], activeTabId: "subtasks",
    });
    retireCarriedTaskPanelState({ id: "uuid-9", identifier: "PAP-9" });
    expect(readCarriedTaskPanelState({ id: "uuid-12", identifier: "PAP-12" })).not.toBeNull();
    retireCarriedTaskPanelState({ id: "uuid-12", identifier: "PAP-12" });
    expect(readCarriedTaskPanelState({ id: "uuid-12", identifier: "PAP-12" })).toBeNull();
    carryTaskPanelStateTo("PAP-12", { tabs: [taskPanelSubtasksTab()], activeTabId: "subtasks" }, { id: "task-a" });
    vi.setSystemTime(new Date("2026-12-18T12:00:11Z"));
    expect(readCarriedTaskPanelState({ id: "uuid-12", identifier: "PAP-12" })).toBeNull();
    vi.useRealTimers();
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

  it("persists and carries record tabs", () => {
    const recId = "11111111-1111-4111-8111-111111111111";
    const recordTab = taskPanelRecordTab(recId, "T-170: Diagnostics");
    writeTaskSidePanelState("user-1", "company-1", "task-rec", {
      state: {
        tabs: [taskPanelPropertiesTab(), recordTab],
        activeTabId: recordTab.id,
      },
      launcherOpen: false,
      userInteracted: true,
      autoPlanHandled: true,
      updatedAt: 10,
    });

    const restored = readTaskSidePanelState("user-1", "company-1", "task-rec", false);
    expect(restored?.state.tabs.map((tab) => tab.id)).toEqual(["properties", `record:${recId}`]);
    expect(restored?.state.activeTabId).toBe(`record:${recId}`);
    expect(restored?.state.tabs[1]?.payload).toEqual({ kind: "record", recordId: recId });
  });
});
