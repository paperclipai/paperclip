import { describe, expect, it } from "vitest";
import {
  PROJECT_SETTINGS_NAVIGATION,
  isProjectSettingsView,
  projectDetailHref,
  projectSettingsViewDescription,
  projectSettingsViewLabel,
  projectTasksListHref,
  resolveProjectDetailView,
} from "./project-settings-navigation";

describe("project settings navigation", () => {
  it("groups Settings above Resources with Workspaces and Budgets at the bottom", () => {
    expect(PROJECT_SETTINGS_NAVIGATION.map((section) => section.label)).toEqual([
      "Settings",
      "Resources",
    ]);
    expect(PROJECT_SETTINGS_NAVIGATION[0]?.items.map((item) => item.value)).toEqual([
      "general",
      "repositories",
    ]);
    expect(PROJECT_SETTINGS_NAVIGATION[1]?.items.map((item) => item.value)).toEqual([
      "workspaces",
      "budget",
    ]);
  });

  it("resolves bare project URLs and issue routes directly to tasks", () => {
    expect(resolveProjectDetailView("/ACME/projects/platform-core", "", "platform-core")).toBe("tasks");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/issues", "", "platform-core")).toBe("tasks");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/issues/active", "", "platform-core")).toBe("tasks");
    expect(isProjectSettingsView("tasks")).toBe(false);
  });

  it("resolves settings routes and legacy aliases to their settings sections", () => {
    expect(resolveProjectDetailView("/ACME/projects/platform-core/settings", "", "platform-core")).toBe("general");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/configuration", "", "platform-core")).toBe("general");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/overview", "", "platform-core")).toBe("general");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/repositories", "", "platform-core")).toBe("repositories");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/context", "", "platform-core")).toBe("repositories");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/workspaces", "", "platform-core")).toBe("workspaces");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/budget", "", "platform-core")).toBe("budget");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/plugin-operations", "", "platform-core")).toBe("plugin-operations");
    expect(resolveProjectDetailView("/ACME/projects/platform-core", "?tab=plugin:acme:panel", "platform-core")).toBe("plugin:acme:panel");
    expect(isProjectSettingsView("general")).toBe(true);
    expect(isProjectSettingsView("repositories")).toBe(true);
    expect(isProjectSettingsView("workspaces")).toBe(true);
    expect(isProjectSettingsView("budget")).toBe(true);
  });

  it("builds canonical hrefs and labels for each view", () => {
    expect(projectDetailHref("platform-core", "tasks")).toBe("/projects/platform-core");
    expect(projectTasksListHref("platform-core")).toBe("/projects/platform-core/issues/all");
    expect(resolveProjectDetailView("/ACME/projects/platform-core/issues/all", "", "platform-core")).toBe("tasks");
    expect(projectDetailHref("platform-core", "general")).toBe("/projects/platform-core/configuration");
    expect(projectDetailHref("platform-core", "repositories")).toBe("/projects/platform-core/repositories");
    expect(projectDetailHref("platform-core", "workspaces")).toBe("/projects/platform-core/workspaces");
    expect(projectDetailHref("platform-core", "budget")).toBe("/projects/platform-core/budget");
    expect(projectDetailHref("platform-core", "plugin:acme:panel")).toBe(
      "/projects/platform-core?tab=plugin%3Aacme%3Apanel",
    );
    expect(projectSettingsViewLabel("general")).toBe("General");
    expect(projectSettingsViewLabel("repositories")).toBe("Context");
    expect(projectSettingsViewLabel("workspaces")).toBe("Workspaces");
    expect(projectSettingsViewLabel("budget")).toBe("Budgets");
    expect(projectSettingsViewDescription("general")).toBeTruthy();
    expect(projectSettingsViewDescription("repositories")).toBeTruthy();
  });
});
