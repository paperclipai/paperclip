import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useParams } from "@/lib/router";
import {
  ArrowLeft,
  FolderGit2,
  Gauge,
  GitBranch,
  SlidersHorizontal,
  Wrench,
} from "lucide-react";
import { isUuidLike, type Project } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { projectRouteRef } from "@/lib/utils";
import { usePluginSlots } from "@/plugins/slots";
import { ContextualSidebarFrame } from "./ContextualSidebarFrame";
import { MobileContextualNav, type MobileContextualNavGroup } from "./MobileContextualNav";
import { SidebarNavItem } from "./SidebarNavItem";
import { contextualSidebarStyles } from "./contextual-sidebar-styles";
import {
  PROJECT_SETTINGS_NAVIGATION,
  projectDetailHref,
  resolveProjectDetailView,
  type ProjectSettingsSection,
} from "@/pages/project-detail/project-settings-navigation";
import { useProjectWorkspacesVisibility } from "@/pages/project-detail/useProjectWorkspacesVisibility";

const sectionIcons = {
  general: SlidersHorizontal,
  repositories: GitBranch,
  workspaces: FolderGit2,
  budget: Gauge,
  "plugin-operations": Wrench,
} satisfies Record<ProjectSettingsSection, typeof SlidersHorizontal>;

interface ProjectSettingsNavigationProps {
  projectRef: string;
  project?: Project | null;
  projectName?: string;
  /** Optional override for Storybook previews or tests. */
  showWorkspaces?: boolean;
}

function findCachedProject(
  queryClient: ReturnType<typeof useQueryClient>,
  lookupCompanyId: string | undefined,
  projectRef: string,
): Project | undefined {
  if (!lookupCompanyId) return undefined;
  for (const includeArchived of [true, false]) {
    const list = queryClient.getQueryData<Project[]>(
      queryKeys.projects.list(lookupCompanyId, { includeArchived }),
    );
    const match = list?.find(
      (item) => item.id === projectRef || projectRouteRef(item) === projectRef,
    );
    if (match) return match;
  }
  return undefined;
}

function useProjectSettingsNavigation({
  projectRef,
  project: providedProject,
  projectName,
  showWorkspaces: showWorkspacesOverride,
}: ProjectSettingsNavigationProps) {
  const queryClient = useQueryClient();
  const location = useLocation();
  const { companyPrefix } = useParams<{ companyPrefix?: string }>();
  const { companies, selectedCompanyId } = useCompany();
  const routeCompanyId = useMemo(() => {
    if (!companyPrefix || !Array.isArray(companies)) return null;
    const requestedPrefix = companyPrefix.toUpperCase();
    return companies.find((company) => company.issuePrefix.toUpperCase() === requestedPrefix)?.id ?? null;
  }, [companies, companyPrefix]);
  const lookupCompanyId = routeCompanyId ?? selectedCompanyId ?? undefined;
  const canFetchProject =
    !providedProject && projectRef.length > 0 && (isUuidLike(projectRef) || Boolean(lookupCompanyId));

  const projectQuery = useQuery({
    queryKey: [...queryKeys.projects.detail(projectRef), lookupCompanyId ?? null],
    queryFn: () => projectsApi.get(projectRef, lookupCompanyId),
    enabled: canFetchProject,
    placeholderData: () => findCachedProject(queryClient, lookupCompanyId, projectRef),
  });
  const project = providedProject ?? projectQuery.data ?? null;
  const canonicalProjectRef = project ? projectRouteRef(project) : projectRef;
  const resolvedCompanyId = project?.companyId ?? lookupCompanyId;
  const resolvedProjectId = project?.id ?? (isUuidLike(projectRef) ? projectRef : null);
  const resolvedName = projectName ?? project?.name ?? "Project";
  const activeView = useMemo(
    () =>
      resolveProjectDetailView(location.pathname, location.search, projectRef) ??
      resolveProjectDetailView(location.pathname, location.search, canonicalProjectRef),
    [canonicalProjectRef, location.pathname, location.search, projectRef],
  );

  const { slots: pluginTabs } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "project",
    companyId: resolvedCompanyId,
    enabled: Boolean(resolvedCompanyId && showWorkspacesOverride === undefined),
  });

  const workspacesVisibility = useProjectWorkspacesVisibility({
    project,
    companyId: resolvedCompanyId,
    projectId: resolvedProjectId,
    mode: activeView === "workspaces" ? "full" : "probe",
    enabled: showWorkspacesOverride === undefined && Boolean(project && resolvedCompanyId && resolvedProjectId),
  });

  const showWorkspaces = showWorkspacesOverride ?? workspacesVisibility.showWorkspaces;

  const groups = useMemo<MobileContextualNavGroup[]>(() => {
    const result: MobileContextualNavGroup[] = [];
    for (const section of PROJECT_SETTINGS_NAVIGATION) {
      if (section.label === "Resources") {
        const appItems = [
          ...(project?.managedByPlugin
            ? [
                {
                  key: "plugin-operations",
                  to: projectDetailHref(canonicalProjectRef, "plugin-operations"),
                  label: "Plugin operations",
                  icon: sectionIcons["plugin-operations"],
                  active: activeView === "plugin-operations",
                },
              ]
            : []),
          ...pluginTabs.map((slot) => {
            const tabKey = `plugin:${slot.pluginKey}:${slot.id}` as const;
            return {
              key: tabKey,
              to: projectDetailHref(canonicalProjectRef, tabKey),
              label: slot.displayName,
              icon: Wrench,
              active: activeView === tabKey,
            };
          }),
        ];
        if (appItems.length > 0) {
          result.push({ key: "Apps", items: appItems });
        }
      }

      const items = section.items
        .filter((item) => item.value !== "workspaces" || showWorkspaces)
        .map((item) => ({
          key: item.value,
          to: projectDetailHref(canonicalProjectRef, item.value),
          label: item.label,
          icon: sectionIcons[item.value],
          active: activeView === item.value,
        }));

      if (items.length > 0) {
        result.push({
          key: section.label,
          items,
        });
      }
    }
    return result;
  }, [activeView, canonicalProjectRef, pluginTabs, project?.managedByPlugin, showWorkspaces]);

  return {
    resolvedName,
    tasksHref: projectDetailHref(canonicalProjectRef, "tasks"),
    groups,
  };
}

export function ProjectSettingsSidebar(props: ProjectSettingsNavigationProps) {
  const { resolvedName, tasksHref, groups } = useProjectSettingsNavigation(props);

  return (
    <ContextualSidebarFrame
      surface="project-settings"
      title={resolvedName}
      fallbackTo={tasksHref}
      showHeader={false}
      className="border-r border-border bg-background"
    >
      <div className="shrink-0 border-b border-border px-3 py-2.5">
        <Link
          to={tasksHref}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground no-underline transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">Back to {resolvedName}</span>
        </Link>
      </div>
      <nav
        aria-label={`${resolvedName} settings navigation`}
        data-slot="contextual-sidebar-nav"
        className={contextualSidebarStyles.nav}
      >
        {groups.map((section) => (
          <div key={section.key} data-slot="contextual-sidebar-section" className={contextualSidebarStyles.section}>
            <p data-slot="contextual-sidebar-section-label" className={contextualSidebarStyles.sectionLabel}>
              {section.key}
            </p>
            <div data-slot="contextual-sidebar-group" className={contextualSidebarStyles.group}>
              {section.items.map((item) => (
                <SidebarNavItem
                  key={item.key}
                  to={item.to}
                  label={item.label}
                  icon={item.icon ?? SlidersHorizontal}
                  active={item.active}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>
    </ContextualSidebarFrame>
  );
}

export function ProjectSettingsMobileNav(props: ProjectSettingsNavigationProps) {
  const { resolvedName, groups } = useProjectSettingsNavigation(props);

  return (
    <MobileContextualNav
      surface="project-settings"
      ariaLabel={`${resolvedName} settings navigation`}
      groups={groups}
    />
  );
}
