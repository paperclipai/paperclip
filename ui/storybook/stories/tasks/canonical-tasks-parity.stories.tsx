import { useLayoutEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { CanonicalTasksView } from "@/components/CanonicalTasksView";
import { CoordinatorTasks } from "@/pages/CoordinatorTasks";
import { queryKeys } from "@/lib/queryKeys";
import {
  storybookAgents,
  storybookAuthSession,
  storybookCompanies,
  storybookIssueLabels,
  storybookIssues,
  storybookProjects,
} from "../../fixtures/paperclipData";
import { DesignProposalAccess } from "../../support/design-proposals/DesignProposalAccess";
import { prepareFixtureApi } from "../../support/capability-gaps/api";

const COMPANY_ID = "company-storybook";
const PRIMARY_PROJECT = storybookProjects[0]!;
const PROJECT_ISSUES = storybookIssues.map((issue, index) => ({
  ...issue,
  projectId: index % 2 === 0 ? PRIMARY_PROJECT.id : (storybookProjects[1]?.id ?? PRIMARY_PROJECT.id),
  createdByUserId: index % 2 === 0 ? "user-board" : "user-teammate",
  assigneeUserId: index % 2 === 0 ? "user-board" : null,
}));

function CanonicalTasksStoryFrame({
  mode,
  eyebrow,
  title,
  description,
  initialLayout,
}: {
  mode: "company" | "project";
  eyebrow: string;
  title: string;
  description: string;
  initialLayout?: "list" | "board";
}) {
  const queryClient = useQueryClient();
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    queryClient.setQueryData(queryKeys.auth.session, storybookAuthSession);
    queryClient.setQueryData(queryKeys.companies.all, { companies: storybookCompanies, unauthorized: false });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), storybookAgents);
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID), storybookProjects);
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), storybookProjects);
    queryClient.setQueryData(queryKeys.issues.labels(COMPANY_ID), storybookIssueLabels);
    queryClient.setQueryData(queryKeys.access.companyUserDirectory(COMPANY_ID), {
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
        {
          principalId: "user-teammate",
          status: "active",
          user: {
            id: "user-teammate",
            name: "Alex Rivera",
            email: "alex@paperclip.ing",
            image: null,
          },
        },
      ],
    });
    if (initialLayout) {
      try {
        const scope = mode === "project" ? "paperclip:project-task-layout:v1" : "paperclip:coordinator-task-layout:v1";
        localStorage.setItem(JSON.stringify([scope, COMPANY_ID, "user-board"]), initialLayout);
      } catch {}
    }
    setReady(true);
  }, [initialLayout, mode, queryClient]);

  if (!ready) return null;

  return (
    <DesignProposalAccess>
      <div className="coordinator-workspace min-h-screen bg-background p-6 text-foreground">
        <div className="mx-auto max-w-6xl space-y-5">
          <header className="space-y-1 border-b border-border pb-4">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{eyebrow}</div>
            <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
            <p className="text-sm text-muted-foreground">{description}</p>
          </header>
          {mode === "company" ? (
            <CoordinatorTasks />
          ) : (
            <CanonicalTasksView
              companyId={COMPANY_ID}
              projectId={PRIMARY_PROJECT.id}
              projectName={PRIMARY_PROJECT.name}
            />
          )}
        </div>
      </div>
    </DesignProposalAccess>
  );
}

const meta = {
  id: "product-canonical-tasks-parity",
  title: "Tasks and conversations/Task creation and lifecycle/Product/Canonical tasks parity",
  component: CanonicalTasksStoryFrame,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["tasks/organize", "tasks/create", "projects/repositories"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Visual parity comparison between company-wide /issues (CoordinatorTasks) and project-scoped /:company/projects/:project/issues (CanonicalTasksView). Both render the exact same canonical toolbar (view switcher, search, list/board toggle, expand/collapse, filters, New Task) and TaskList/KanbanBoard.",
    },
  },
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
            {
              principalId: "user-teammate",
              status: "active",
              user: {
                id: "user-teammate",
                name: "Alex Rivera",
                email: "alex@paperclip.ing",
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
          const projectId = url.searchParams.get("projectId");
          const q = (url.searchParams.get("q") ?? "").toLowerCase();
          return PROJECT_ISSUES.filter((issue) => (!projectId || issue.projectId === projectId))
            .filter((issue) => `${issue.title} ${issue.identifier}`.toLowerCase().includes(q));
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
  args: {
    mode: "project",
    eyebrow: "Project · /:company/projects/:project/issues",
    title: `${PRIMARY_PROJECT.name} — Canonical Tasks`,
    description: "Project-scoped CanonicalTasksView extracted from CoordinatorTasks, showing the exact /issues toolbar, view switcher, filters (without redundant Project filter), sortable columns, and list/board toggle.",
  },
} satisfies Meta<typeof CanonicalTasksStoryFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IssuesAllTasks: Story = {
  parameters: { initialEntries: ["/PAP/issues?view=everything"] },
  args: {
    mode: "company",
    eyebrow: "Organization · /:company/issues?view=everything",
    title: "Tasks — All organization tasks",
    description: "Gold-standard CoordinatorTasks (/issues) view with full toolbar, view switcher, filters, and sortable columns.",
  },
};

export const ProjectTasksAll: Story = {
  parameters: { initialEntries: [`/PAP/projects/${PRIMARY_PROJECT.urlKey}/issues?view=everything`] },
  args: {
    mode: "project",
    eyebrow: "Project · /:company/projects/:project/issues?view=everything",
    title: `${PRIMARY_PROJECT.name} — All project tasks`,
    description: "Project-scoped CanonicalTasksView rendering the exact same canonical component scoped to one project.",
  },
};

export const ProjectTasksMine: Story = {
  parameters: { initialEntries: [`/PAP/projects/${PRIMARY_PROJECT.urlKey}/issues?view=mine`] },
  args: {
    mode: "project",
    eyebrow: "Project · /:company/projects/:project/issues?view=mine",
    title: `${PRIMARY_PROJECT.name} — Mine`,
    description: "Project-scoped CanonicalTasksView switched to the Mine view.",
  },
};

export const ProjectTasksBoard: Story = {
  parameters: { initialEntries: [`/PAP/projects/${PRIMARY_PROJECT.urlKey}/issues?view=everything`] },
  args: {
    mode: "project",
    initialLayout: "board",
    eyebrow: "Project · /:company/projects/:project/issues (Board)",
    title: `${PRIMARY_PROJECT.name} — Board view`,
    description: "Project-scoped CanonicalTasksView switched to Kanban board layout.",
  },
};
