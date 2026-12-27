import { useLayoutEffect, useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { TaskCollection, type TaskCollectionProps } from "@/components/TaskCollection";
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
const primaryProject = storybookProjects[0]!;
const projectIssues = storybookIssues.filter((issue) => issue.projectId === primaryProject.id);
const routineRunIssues: Issue[] = storybookIssues.slice(0, 4).map((issue, index) => ({
  ...issue,
  id: `routine-run-issue-${index + 1}`,
  identifier: `PAP-${900 + index}`,
  originKind: "routine_execution",
  originId: "routine-weekly-digest",
  title: [
    "Weekly engineering digest — Dec 26",
    "Nightly staging health & slow-query check",
    "PR gardening sweep across active branches",
    "Release readiness checklist verification",
  ][index] ?? issue.title,
}));

function SurfaceFrame({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="space-y-1 border-b border-border pb-4">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{eyebrow}</div>
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </header>
        {children}
      </div>
    </div>
  );
}

function HydratedTaskCollection({
  eyebrow,
  title,
  description,
  initialLayout,
  ...props
}: TaskCollectionProps & {
  eyebrow: string;
  title: string;
  description: string;
  initialLayout?: "list" | "board";
}) {
  const queryClient = useQueryClient();
  const [issues, setIssues] = useState<Issue[]>(props.issues);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    queryClient.setQueryData(queryKeys.auth.session, storybookAuthSession);
    queryClient.setQueryData(queryKeys.companies.all, { companies: storybookCompanies, unauthorized: false });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), storybookAgents);
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID), storybookProjects);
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
      ],
    });
    if (initialLayout && props.companyId) {
      try {
        localStorage.setItem(
          JSON.stringify(["paperclip:task-collection-layout:v1", props.collectionKey, props.companyId, "user-board"]),
          initialLayout,
        );
      } catch {}
    }
    setReady(true);
  }, [initialLayout, props.collectionKey, props.companyId, queryClient]);

  if (!ready) return null;

  return (
    <DesignProposalAccess>
      <SurfaceFrame eyebrow={eyebrow} title={title} description={description}>
        <TaskCollection
          {...props}
          issues={issues}
          onUpdateIssue={(id, data) => {
            setIssues((current) =>
              current.map((issue) => (issue.id === id ? { ...issue, ...(data as Partial<Issue>) } : issue)),
            );
          }}
        />
      </SurfaceFrame>
    </DesignProposalAccess>
  );
}

const meta = {
  id: "product-task-collection-surfaces",
  title: "Tasks and conversations/Task creation and lifecycle/Product/Task collection surfaces",
  component: HydratedTaskCollection,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["tasks/organize", "tasks/create"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts the shipped TaskCollection component configured for every scoped task list surface migrated off legacy IssuesList: Project Tasks (list and board), Execution Workspace Tasks, Routines Recent Runs, Plugin Operations Tasks, and empty state. Uses fixture data and local state updates; live API persistence and cross-page navigation require the running app.",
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
          ],
        }),
      },
      { path: /\/api\/issues\/[^/]+$/, method: "GET", read: ({ url }) => storybookIssues.find((issue) => issue.id === url.pathname.split("/").at(-1)) ?? storybookIssues[0] },
    ]).cleanup,
  args: {
    companyId: COMPANY_ID,
    issues: projectIssues.length ? projectIssues : storybookIssues,
    agents: storybookAgents,
    projects: storybookProjects,
    liveIssueIds: new Set([storybookIssues[0]!.id]),
    projectId: primaryProject.id,
    collectionKey: "storybook-project-issues",
    ariaLabel: `${primaryProject.name} tasks`,
    enableAgentCreatedVisibilityFilter: true,
    eyebrow: "Project · /:company/projects/:project/issues",
    title: `${primaryProject.name} — Tasks`,
    description:
      "Project-scoped TaskCollection sharing the exact TaskListToolbar, TaskList, and KanbanBoard primitives as /:company/issues, with the Project filter hidden and New Task pre-scoped to this project.",
    onUpdateIssue: () => undefined,
  },
} satisfies Meta<typeof HydratedTaskCollection>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ProjectTasks: Story = {};

export const ProjectTasksBoard: Story = {
  args: {
    collectionKey: "storybook-project-issues-board",
    initialLayout: "board",
    eyebrow: "Project · /:company/projects/:project/issues (Board layout)",
    title: `${primaryProject.name} — Tasks (Board)`,
    description: "Project-scoped TaskCollection switched to the shared KanbanBoard layout.",
  },
};

export const ExecutionWorkspaceTasks: Story = {
  args: {
    issues: storybookIssues.slice(0, 4),
    collectionKey: "storybook-execution-workspace-issues",
    ariaLabel: "Primary workspace tasks",
    enableAgentCreatedVisibilityFilter: false,
    emptyMessage: "No tasks in this workspace.",
    eyebrow: "Execution Workspace · /:company/execution-workspaces/:workspaceId",
    title: "Primary workspace — Tasks",
    description:
      "Execution-workspace-scoped TaskCollection with project filter hidden and New Task pre-bound to this execution workspace.",
  },
};

export const RoutineRecentRuns: Story = {
  args: {
    issues: routineRunIssues,
    projectId: undefined,
    collectionKey: "storybook-routine-recent-runs",
    ariaLabel: "Recent routine runs",
    enableAgentCreatedVisibilityFilter: false,
    enableRoutineTasksFilter: false,
    showNewTask: false,
    emptyMessage: "No routine runs yet.",
    eyebrow: "Routines · /:company/routines (Recent Runs tab)",
    title: "Recent routine runs",
    description:
      "Routine execution history rendered with TaskCollection (routine-tasks toggle and New Task button omitted for run history context).",
  },
};

export const PluginOperationsTasks: Story = {
  args: {
    issues: storybookIssues.slice(0, 3),
    collectionKey: "storybook-plugin-operations",
    ariaLabel: "Plugin operations tasks",
    enableAgentCreatedVisibilityFilter: false,
    newTaskLabel: "New Operation",
    eyebrow: "Plugin SDK · PluginSdkIssuesList / Project Operations",
    title: "Operations — Tasks",
    description:
      "Plugin SDK host IssuesList slot backed by TaskCollection with custom create-action label and project scoping.",
  },
};

export const EmptyProjectTasks: Story = {
  args: {
    issues: [],
    collectionKey: "storybook-empty-project-issues",
    ariaLabel: "Empty project tasks",
    emptyMessage: "No tasks in this project yet.",
    eyebrow: "Project · Empty state",
    title: `${primaryProject.name} — Empty`,
    description: "Empty state rendered by TaskCollection with the contextual New Task call to action.",
  },
};
