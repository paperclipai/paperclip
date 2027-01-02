export type ProjectSettingsSection =
  | "general"
  | "repositories"
  | "workspaces"
  | "budget"
  | "plugin-operations";

export type ProjectPluginTab = `plugin:${string}`;
export type ProjectSettingsView = ProjectSettingsSection | ProjectPluginTab;
export type ProjectDetailView = "tasks" | ProjectSettingsView;

export interface ProjectSettingsNavItem {
  value: Exclude<ProjectSettingsSection, "plugin-operations">;
  label: string;
  description: string;
}

export const PROJECT_SETTINGS_NAVIGATION: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<ProjectSettingsNavItem>;
}> = [
  {
    label: "Settings",
    items: [
      {
        value: "general",
        label: "General",
        description: "Project name, description, visibility, access, and archive controls.",
      },
      {
        value: "repositories",
        label: "Context",
        description: "Source repositories, environment, variables, and checkout policy.",
      },
    ],
  },
  {
    label: "Resources",
    items: [
      {
        value: "workspaces",
        label: "Workspaces",
        description: "Active project checkouts, isolated workspaces, and runtime services.",
      },
      {
        value: "budget",
        label: "Budgets",
        description: "Spend limit, utilization, and hard-stop policy for this project.",
      },
    ],
  },
] as const;

const EXTRA_VIEW_META: Partial<Record<ProjectSettingsSection, { label: string; description: string }>> = {
  "plugin-operations": {
    label: "Plugin operations",
    description: "Tasks created and managed by this project's plugin integration.",
  },
};

export const PROJECT_SETTINGS_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  "settings",
  "configuration",
  "overview",
  "context",
  "repositories",
  "workspaces",
  "budget",
  "plugin-operations",
]);

export function isProjectPluginTab(value: string | null | undefined): value is ProjectPluginTab {
  return typeof value === "string" && value.startsWith("plugin:");
}

export function isProjectSettingsView(view: ProjectDetailView | null): view is ProjectSettingsView {
  return view !== null && view !== "tasks";
}

export function resolveProjectDetailView(
  pathname: string,
  search: string,
  projectId: string,
): ProjectDetailView | null {
  const segments = pathname.split("/").filter(Boolean);
  const projectsIdx = segments.indexOf("projects");
  if (projectsIdx === -1 || segments[projectsIdx + 1] !== projectId) return null;

  const tab = segments[projectsIdx + 2]?.toLowerCase();
  if (tab === "settings" || tab === "configuration" || tab === "overview") return "general";
  if (tab === "repositories" || tab === "context") return "repositories";
  if (tab === "workspaces") return "workspaces";
  if (tab === "budget") return "budget";
  if (tab === "plugin-operations") return "plugin-operations";
  if (tab === "issues") return "tasks";

  if (!tab) {
    const searchTab = new URLSearchParams(search).get("tab");
    if (isProjectPluginTab(searchTab)) return searchTab;
    return "tasks";
  }

  return null;
}

export function projectDetailHref(projectRef: string, view: ProjectDetailView = "tasks"): string {
  if (view === "tasks") return `/projects/${projectRef}`;
  if (isProjectPluginTab(view)) return `/projects/${projectRef}?tab=${encodeURIComponent(view)}`;
  if (view === "general") return `/projects/${projectRef}/configuration`;
  return `/projects/${projectRef}/${view}`;
}

export function projectTasksListHref(projectRef: string): string {
  return `/projects/${projectRef}/issues/all`;
}

export function projectSettingsViewLabel(view: ProjectSettingsSection): string {
  const item = PROJECT_SETTINGS_NAVIGATION.flatMap((section) => section.items).find(
    (entry) => entry.value === view,
  );
  return item?.label ?? EXTRA_VIEW_META[view]?.label ?? "Settings";
}

export function projectSettingsViewDescription(view: ProjectSettingsSection): string | null {
  const item = PROJECT_SETTINGS_NAVIGATION.flatMap((section) => section.items).find(
    (entry) => entry.value === view,
  );
  return item?.description ?? EXTRA_VIEW_META[view]?.description ?? null;
}
