import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { BudgetOverview, Project } from "@paperclipai/shared";
import { ProjectDetail } from "@/pages/ProjectDetail";
import { ProjectSettingsMobileNav, ProjectSettingsSidebar } from "@/components/ProjectSettingsSidebar";
import { SecondarySidebar } from "@/components/SecondarySidebar";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { classifyShellRoute } from "@/lib/shell-navigation";
import {
  projectDetailHref,
  type ProjectDetailView,
} from "@/pages/project-detail/project-settings-navigation";
import {
  projectIssuesQueryOptions,
  projectWorkspaceIssuesQueryOptions,
} from "@/pages/project-detail/project-issues-query";
import {
  storybookAgents,
  storybookAuthSession,
  storybookBudgetSummaries,
  storybookCompanies,
  storybookExecutionWorkspaces,
  storybookIssues,
  storybookProjects,
  storybookSecrets,
} from "../../fixtures/paperclipData";

const COMPANY_ID = storybookCompanies[0]!.id;
const COMPANY_PREFIX = storybookCompanies[0]!.issuePrefix;
const BASE_PROJECT: Project = storybookProjects.find((p) => p.id === "project-board-ui") ?? storybookProjects[0]!;
const PROJECT_REF = BASE_PROJECT.urlKey;

const PROJECT_ISSUES = storybookIssues.map((issue) => ({
  ...issue,
  projectId: BASE_PROJECT.id,
}));

const PROJECT_BUDGET_SUMMARY =
  storybookBudgetSummaries.find((s) => s.scopeType === "project" && s.scopeId === BASE_PROJECT.id) ?? {
    ...storybookBudgetSummaries[0]!,
    policyId: "policy-project-board-ui",
    companyId: COMPANY_ID,
    scopeType: "project" as const,
    scopeId: BASE_PROJECT.id,
    scopeName: BASE_PROJECT.name,
    windowKind: "lifetime" as const,
    amount: 25000,
    observedAmount: 11420,
    remainingAmount: 13580,
    utilizationPercent: 46,
  };

const PROJECT_BUDGET_OVERVIEW: BudgetOverview = {
  companyId: COMPANY_ID,
  policies: [PROJECT_BUDGET_SUMMARY],
  activeIncidents: [],
  pausedAgentCount: 0,
  pausedProjectCount: 0,
  pendingApprovalCount: 0,
};

function ProjectPageShell({
  initialView = "tasks",
  mobile = false,
}: {
  initialView?: Exclude<ProjectDetailView, `plugin:${string}`>;
  mobile?: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { selectedCompanyId, setSelectedCompanyId } = useCompany();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const projectWithBudget = { ...BASE_PROJECT };
    queryClient.setQueryData(queryKeys.auth.session, storybookAuthSession);
    queryClient.setQueryData(queryKeys.companies.all, {
      companies: storybookCompanies,
      unauthorized: false,
    });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), storybookAgents);
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID), storybookProjects);
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), storybookProjects);
    queryClient.setQueryData(
      [...queryKeys.projects.detail(PROJECT_REF), COMPANY_ID],
      projectWithBudget,
    );
    queryClient.setQueryData(
      [...queryKeys.projects.detail(BASE_PROJECT.id), COMPANY_ID],
      projectWithBudget,
    );
    queryClient.setQueryData(
      projectIssuesQueryOptions(COMPANY_ID, BASE_PROJECT.id, false).queryKey,
      PROJECT_ISSUES,
    );
    queryClient.setQueryData(
      projectIssuesQueryOptions(COMPANY_ID, BASE_PROJECT.id, true).queryKey,
      PROJECT_ISSUES,
    );
    queryClient.setQueryData(
      projectWorkspaceIssuesQueryOptions(COMPANY_ID, BASE_PROJECT.id).queryKey,
      PROJECT_ISSUES,
    );
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableIsolatedWorkspaces: true,
      enableRoutineTriggers: true,
    });
    queryClient.setQueryData(
      queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: BASE_PROJECT.id }),
      storybookExecutionWorkspaces,
    );
    queryClient.setQueryData(
      [...queryKeys.executionWorkspaces.list(COMPANY_ID, { projectId: BASE_PROJECT.id }), "summary"],
      storybookExecutionWorkspaces.map((ws) => ({
        id: ws.id,
        projectWorkspaceId: ws.projectWorkspaceId,
        mode: ws.mode,
        name: ws.name,
        status: ws.status,
        cwd: ws.cwd,
        branchName: ws.branchName,
        lastUsedAt: ws.lastUsedAt,
      })),
    );
    queryClient.setQueryData(
      [...queryKeys.budgets.overview(COMPANY_ID), "project", BASE_PROJECT.id],
      PROJECT_BUDGET_OVERVIEW,
    );
    queryClient.setQueryData(queryKeys.secrets.list(COMPANY_ID), storybookSecrets);
    queryClient.setQueryData(queryKeys.secrets.userDefinitions(COMPANY_ID), []);
    queryClient.setQueryData(queryKeys.access.companyMembers(COMPANY_ID), { members: [] });
    queryClient.setQueryData(queryKeys.access.currentBoardAccess, {
      isInstanceAdmin: true,
      companyRole: "owner",
    });

    setSelectedCompanyId(COMPANY_ID);
    const targetPath = `/${COMPANY_PREFIX}${projectDetailHref(PROJECT_REF, initialView)}`;
    navigate(targetPath, { replace: true });
    setReady(true);
  }, [initialView, navigate, queryClient, setSelectedCompanyId]);

  if (!ready || selectedCompanyId !== COMPANY_ID) return null;

  const shellRoute = classifyShellRoute(location.pathname, COMPANY_PREFIX, location.search);
  const isSettingsRoute = shellRoute.builtInContextualSurface === "project-settings";

  return (
    <PluginLauncherProvider>
      <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
        {mobile && isSettingsRoute ? (
          <ProjectSettingsMobileNav
            projectRef={PROJECT_REF}
            project={BASE_PROJECT}
            showWorkspaces
          />
        ) : null}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {!mobile && isSettingsRoute ? (
            <SecondarySidebar className="w-60 shrink-0 bg-background">
              <ProjectSettingsSidebar
                projectRef={PROJECT_REF}
                project={BASE_PROJECT}
                showWorkspaces
              />
            </SecondarySidebar>
          ) : null}
          <main className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 md:p-6">
            <Routes>
              <Route path="/:companyPrefix/projects/:projectId" element={<ProjectDetail />} />
              <Route path="/:companyPrefix/projects/:projectId/issues" element={<ProjectDetail />} />
              <Route path="/:companyPrefix/projects/:projectId/settings" element={<ProjectDetail />} />
              <Route path="/:companyPrefix/projects/:projectId/configuration" element={<ProjectDetail />} />
              <Route path="/:companyPrefix/projects/:projectId/repositories" element={<ProjectDetail />} />
              <Route path="/:companyPrefix/projects/:projectId/workspaces" element={<ProjectDetail />} />
              <Route path="/:companyPrefix/projects/:projectId/budget" element={<ProjectDetail />} />
            </Routes>
          </main>
        </div>
      </div>
    </PluginLauncherProvider>
  );
}

const meta = {
  id: "projects-page-and-settings",
  title: "Projects and execution/Projects and repositories/Project page and settings",
  component: ProjectPageShell,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production ProjectDetail and ProjectSettingsSidebar. Going to a project page opens directly to its task list with a gear icon on the top right. Clicking the gear opens the sidebar-driven Project Settings view modeled after Agent Configuration, with General and Codebase & env under Settings and Workspaces and Budgets at the bottom under Resources.",
      },
    },
    paperclip: {
      capabilities: ["projects/repositories"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production ProjectDetail and ProjectSettingsSidebar rendered with hydrated Storybook fixtures.",
    },
  },
  argTypes: {
    initialView: {
      control: "select",
      options: ["tasks", "general", "repositories", "workspaces", "budget"],
    },
    mobile: { control: "boolean" },
  },
  render: (args) => <ProjectPageShell key={JSON.stringify(args)} {...args} />,
} satisfies Meta<typeof ProjectPageShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ProjectTasksPage: Story = {
  name: "01 · Main project page (Tasks)",
  args: { initialView: "tasks" },
};

export const SettingsGeneral: Story = {
  name: "02 · Settings · General",
  args: { initialView: "general" },
};

export const SettingsCodebaseAndEnv: Story = {
  name: "03 · Settings · Codebase & env",
  args: { initialView: "repositories" },
};

export const SettingsWorkspaces: Story = {
  name: "04 · Settings · Workspaces",
  args: { initialView: "workspaces" },
};

export const SettingsBudgets: Story = {
  name: "05 · Settings · Budgets",
  args: { initialView: "budget" },
};

export const SettingsMobile: Story = {
  name: "06 · Settings · Mobile",
  args: { initialView: "general", mobile: true },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
