import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { BudgetOverview, Project } from "@paperclipai/shared";
import { ProjectDetail } from "@/pages/ProjectDetail";
import { ProjectSettingsMobileNav, ProjectSettingsSidebar } from "@/components/ProjectSettingsSidebar";
import { repositoryOptionsKey } from "@/components/ProjectRepositoryInput";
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
  storybookIssueLabels,
  storybookIssues,
  storybookProjects,
  storybookSecrets,
} from "../../fixtures/paperclipData";
import { prepareFixtureApi } from "../../support/capability-gaps/api";

const COMPANY_ID = storybookCompanies[0]!.id;
const COMPANY_PREFIX = storybookCompanies[0]!.issuePrefix;
const BASE_PROJECT_SOURCE: Project = storybookProjects.find((p) => p.id === "project-board-ui") ?? storybookProjects[0]!;
const BASE_PROJECT: Project = {
  ...BASE_PROJECT_SOURCE,
  description: "Operator dashboard, task list, and contextual settings surfaces for the Paperclip control plane.",
  env: {
    NODE_ENV: { type: "plain", value: "development" },
    PUBLIC_APP_URL: { type: "plain", value: "https://app.paperclip.local" },
  },
  workspaces: BASE_PROJECT_SOURCE.workspaces.slice(0, 1).map((ws) => ({
    ...ws,
    name: "paperclipai/paperclip",
    repoUrl: "https://github.com/paperclipai/paperclip",
    isPrimary: true,
    metadata: {
      ...ws.metadata,
      githubRepositoryId: "repo-paperclip-main",
      githubRepositoryPrivate: false,
    },
  })),
  executionWorkspacePolicy: {
    enabled: true,
    defaultMode: "isolated_workspace",
    sharedWorkspaceConcurrency: "auto",
    storageProviderPluginId: "daytona-cloud",
    workspaceStrategy: {
      type: "git_worktree",
      baseRef: "origin/master",
      branchTemplate: "{{issue.identifier}}-{{slug}}",
      worktreeParentDir: ".paperclip/worktrees",
    },
  },
  workspaceProvider: {
    source: "project",
    pluginId: "daytona-cloud",
    displayName: "Cloud sandbox",
    requiresGitAuthorization: false,
    providers: [{ id: "daytona-cloud", displayName: "Cloud sandbox", isDefault: true }],
    effectivePolicy: {
      enabled: true,
      defaultMode: "isolated_workspace",
      sharedWorkspaceConcurrency: "auto",
      storageProviderPluginId: "daytona-cloud",
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "origin/master",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
        worktreeParentDir: ".paperclip/worktrees",
      },
    },
    error: null,
  },
};
const PROJECT_REF = BASE_PROJECT.urlKey;

const PROJECT_ISSUES = storybookIssues.map((issue) => ({
  ...issue,
  projectId: BASE_PROJECT.id,
}));

const PROJECT_BUDGET_SUMMARY = {
  ...(storybookBudgetSummaries.find((s) => s.scopeType === "project" && s.scopeId === BASE_PROJECT.id) ?? {
    ...storybookBudgetSummaries[0]!,
    policyId: "policy-project-board-ui",
    companyId: COMPANY_ID,
    scopeType: "project" as const,
    scopeId: BASE_PROJECT.id,
    windowKind: "lifetime" as const,
    amount: 25000,
    observedAmount: 11420,
    remainingAmount: 13580,
    utilizationPercent: 46,
  }),
  scopeName: BASE_PROJECT.name,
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
    queryClient.setQueryData(queryKeys.projects.context(BASE_PROJECT.id), {
      pages: [
        {
          items: [
            {
              id: "ctx-folder-1",
              companyId: COMPANY_ID,
              projectId: BASE_PROJECT.id,
              kind: "file",
              title: "wireframes.md",
              assetId: "asset-wireframes",
              relativePath: "design-docs/wireframes.md",
              contentType: "text/markdown",
              byteSize: 4096,
              contentPath: "/api/assets/asset-wireframes/content",
              issueId: null,
              issueIdentifier: null,
              issueScope: null,
              artifactSource: null,
              artifactSourceId: null,
              mediaKind: null,
              href: null,
              metadata: { folderName: "design-docs" },
              createdByUserId: "user-dotta",
              createdByAgentId: null,
              createdAt: "2026-12-26T10:00:00.000Z",
              updatedAt: "2026-12-26T10:00:00.000Z",
            },
            {
              id: "ctx-folder-2",
              companyId: COMPANY_ID,
              projectId: BASE_PROJECT.id,
              kind: "file",
              title: "tokens.json",
              assetId: "asset-tokens",
              relativePath: "design-docs/tokens.json",
              contentType: "application/json",
              byteSize: 2048,
              contentPath: "/api/assets/asset-tokens/content",
              issueId: null,
              issueIdentifier: null,
              issueScope: null,
              artifactSource: null,
              artifactSourceId: null,
              mediaKind: null,
              href: null,
              metadata: { folderName: "design-docs" },
              createdByUserId: "user-dotta",
              createdByAgentId: null,
              createdAt: "2026-12-26T10:01:00.000Z",
              updatedAt: "2026-12-26T10:01:00.000Z",
            },
            {
              id: "ctx-file-1",
              companyId: COMPANY_ID,
              projectId: BASE_PROJECT.id,
              kind: "file",
              title: "launch-brief.md",
              assetId: "asset-brief",
              relativePath: "launch-brief.md",
              contentType: "text/markdown",
              byteSize: 1840,
              contentPath: "/api/assets/asset-brief/content",
              issueId: null,
              issueIdentifier: null,
              issueScope: null,
              artifactSource: null,
              artifactSourceId: null,
              mediaKind: null,
              href: null,
              metadata: null,
              createdByUserId: "user-dotta",
              createdByAgentId: null,
              createdAt: "2026-12-26T10:05:00.000Z",
              updatedAt: "2026-12-26T10:05:00.000Z",
            },
            {
              id: "ctx-chat-1",
              companyId: COMPANY_ID,
              projectId: BASE_PROJECT.id,
              kind: "chat",
              title: "Architecture review: context panel & repo settings",
              assetId: null,
              relativePath: null,
              contentType: null,
              byteSize: null,
              contentPath: null,
              issueId: PROJECT_ISSUES[0]?.id ?? "issue-1",
              issueIdentifier: PROJECT_ISSUES[0]?.identifier ?? "PAP-101",
              issueScope: "chat",
              artifactSource: null,
              artifactSourceId: null,
              mediaKind: null,
              href: null,
              metadata: null,
              createdByUserId: "user-dotta",
              createdByAgentId: null,
              createdAt: "2026-12-26T10:10:00.000Z",
              updatedAt: "2026-12-26T10:10:00.000Z",
            },
            {
              id: "ctx-artifact-1",
              companyId: COMPANY_ID,
              projectId: BASE_PROJECT.id,
              kind: "artifact",
              title: "Rollout checklist & metrics spec",
              assetId: null,
              relativePath: null,
              contentType: null,
              byteSize: null,
              contentPath: null,
              issueId: PROJECT_ISSUES[0]?.id ?? "issue-1",
              issueIdentifier: PROJECT_ISSUES[0]?.identifier ?? "PAP-101",
              issueScope: "board",
              artifactSource: "document",
              artifactSourceId: "doc-rollout-checklist",
              mediaKind: "document",
              href: `/issues/${PROJECT_ISSUES[0]?.identifier ?? "PAP-101"}`,
              metadata: null,
              createdByUserId: "user-dotta",
              createdByAgentId: null,
              createdAt: "2026-12-26T10:12:00.000Z",
              updatedAt: "2026-12-26T10:12:00.000Z",
            },
          ],
          hasMore: false,
          nextOffset: null,
        },
      ],
      pageParams: [0],
    });
    queryClient.setQueryData(repositoryOptionsKey(COMPANY_ID), {
      connectionCount: 1,
      failedConnectionCount: 0,
      connections: [{ id: "gh-conn-1", name: "GitHub · paperclipai" }],
      repositories: [
        {
          id: "repo-paperclip-main",
          fullName: "paperclipai/paperclip",
          url: "https://github.com/paperclipai/paperclip",
          private: false,
          connections: ["GitHub · paperclipai"],
        },
        {
          id: "repo-paperclip-docs",
          fullName: "paperclipai/docs",
          url: "https://github.com/paperclipai/docs",
          private: false,
          connections: ["GitHub · paperclipai"],
        },
      ],
    });
    queryClient.setQueryData(queryKeys.projects.environments(COMPANY_ID), {
      defaultEnvironmentId: "env-cloud-us",
      groups: [
        {
          storageProviderPluginId: "daytona-cloud",
          requiresGitAuthorization: false,
          environments: [
            { id: "env-cloud-us", name: "Cloud US" },
            { id: "env-cloud-eu", name: "Cloud EU" },
          ],
        },
      ],
    });
    queryClient.setQueryData(queryKeys.access.companyMembers(COMPANY_ID), {
      members: [
        {
          id: "member-1",
          user: { id: "user-dotta", name: "Dotta", email: "dotta@paperclip.ing" },
        },
        {
          id: "member-2",
          user: { id: "user-alex", name: "Alex Rivera", email: "alex@paperclip.ing" },
        },
      ],
    });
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
              <Route path="/:companyPrefix/projects/:projectId/context" element={<ProjectDetail />} />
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
  beforeEach: () =>
    prepareFixtureApi([
      { path: /\/api\/companies\/[^/]+\/labels$/, method: "GET", read: () => storybookIssueLabels },
      {
        path: /\/api\/companies\/[^/]+\/users\/directory$/,
        method: "GET",
        read: () => ({
          users: [
            {
              principalId: "user-board",
              status: "active",
              user: {
                id: "user-board",
                name: storybookAuthSession.user.name,
                email: storybookAuthSession.user.email,
                image: null,
              },
            },
          ],
        }),
      },
      {
        path: /\/api\/companies\/[^/]+\/issues$/,
        method: "GET",
        read: ({ url }) => {
          const q = (url.searchParams.get("q") ?? "").toLowerCase();
          return PROJECT_ISSUES.filter((issue) => `${issue.title} ${issue.identifier}`.toLowerCase().includes(q));
        },
      },
      {
        path: /\/api\/issues\/[^/]+$/,
        method: "GET",
        read: ({ url }) => PROJECT_ISSUES.find((issue) => issue.id === url.pathname.split("/").at(-1)) ?? PROJECT_ISSUES[0],
      },
      {
        path: /\/api\/companies\/[^/]+\/attention\/tasks$/,
        method: "GET",
        read: () => ({ taskIds: PROJECT_ISSUES.slice(0, 2).map((issue) => issue.id) }),
      },
    ]).cleanup,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production ProjectDetail and ProjectSettingsSidebar. Going to a project page opens directly to its task list with a gear icon on the top right. Clicking the gear opens the sidebar-driven Project Settings view modeled after Agent Configuration, with General and Context under Settings and Workspaces and Budgets at the bottom under Resources.",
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

export const SettingsContext: Story = {
  name: "03 · Settings · Context",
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

export const ProjectTasksMobile: Story = {
  name: "07 · Main project page (Tasks · Mobile)",
  args: { initialView: "tasks", mobile: true },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
