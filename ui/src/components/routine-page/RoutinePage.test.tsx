import type { Agent, RoutineDetail } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { RoutinePage, RoutinePageActions, type RoutinePageProject } from "./RoutinePage";
import type { ResourceAccessEntity } from "@/components/teams/types";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "ACME" } }),
}));
vi.mock("@/hooks/useCloudHarnessPolicy", () => ({
  useCloudHarnessPolicy: () => ({ isCloudHarnessAllowed: () => true }),
}));

const routine: RoutineDetail = {
  id: "routine-1", companyId: "company-1", projectId: "project-1",
  title: "Weekly review", description: null, status: "active", priority: "medium",
  goalId: null, parentIssueId: null, assigneeAgentId: null, responsibleUserId: null,
  concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed",
  activityGatePolicy: "always", activityGateScope: "company", variables: [],
  latestRevisionId: null, latestRevisionNumber: 1,
  createdByAgentId: null, createdByUserId: null, updatedByAgentId: null, updatedByUserId: null,
  lastTriggeredAt: null, lastEnqueuedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0),
  project: null, assignee: null, parentIssue: null, activeIssue: null,
  triggers: [], recentRuns: [],
};

function renderPage(project: RoutinePageProject | null) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={["/ACME/routines/routine-1"]}>
      <QueryClientProvider client={new QueryClient()}>
        <RoutinePage
          routine={{ ...routine, projectId: project?.id ?? null }}
          project={project}
          agent={null}
          responsibleUser={null}
          history={[]}
          onToggleActive={vi.fn()}
          onEdit={vi.fn()}
          onSaveSchedule={vi.fn()}
          onRemoveSchedule={vi.fn()}
          onOpenWebhook={vi.fn()}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("routine project navigation", () => {
  it("keeps the linked project ID when its name and URL key change", () => {
    for (const name of ["Operations", "Renamed operations"]) {
      const html = renderPage({ id: routine.projectId!, name, urlKey: name.toLowerCase().replaceAll(" ", "-") });
      expect(html).toContain(`href="/ACME/projects/${routine.projectId}"`);
      expect(html).toContain(name);
    }
  });

  it("keeps same-name projects distinct", () => {
    for (const id of ["project-1", "project-2"]) {
      const html = renderPage({ id, name: "Operations", urlKey: "operations" });
      expect(html).toContain(`href="/ACME/projects/${id}"`);
    }
  });

  it("shows an unassigned routine without a project link", () => {
    const html = renderPage(null);
    expect(html).toContain("No project");
    expect(html).not.toContain("/projects/");
  });
});

describe("routine default agent, model, and effort selection", () => {
  const codexAgent = {
    id: "agent-codex",
    companyId: "company-1",
    name: "CodexCoder",
    urlKey: "codexcoder",
    role: "engineer",
    title: "Engineer",
    icon: "code",
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: { model: "gpt-5.3-codex" },
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as Agent;

  it("renders the composer-style agent, model, and effort picker when editable", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/ACME/routines/routine-1"]}>
        <QueryClientProvider client={new QueryClient()}>
          <RoutinePage
            routine={{
              ...routine,
              assigneeAgentId: codexAgent.id,
              assigneeAdapterOverrides: {
                adapterConfig: {
                  model: "gpt-5.4",
                  modelReasoningEffort: "high",
                },
              },
            }}
            project={null}
            agent={codexAgent}
            agents={[codexAgent]}
            onChangeAgentSettings={vi.fn()}
            modelOptionsOverride={[
              { id: "gpt-5.4", label: "GPT-5.4" },
              { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
            ]}
            responsibleUser={null}
            history={[]}
            onToggleActive={vi.fn()}
            onEdit={vi.fn()}
            onSaveSchedule={vi.fn()}
            onRemoveSchedule={vi.fn()}
            onOpenWebhook={vi.fn()}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html).toContain("task-chat-composer-selection");
    expect(html).toContain("CodexCoder");
    expect(html).toContain("GPT-5.4");
    expect(html).toContain("High");
  });

  it("shows read-only agent and model/effort summary when archived", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/ACME/routines/routine-1"]}>
        <QueryClientProvider client={new QueryClient()}>
          <RoutinePage
            routine={{
              ...routine,
              status: "archived",
              assigneeAgentId: codexAgent.id,
              assigneeAdapterOverrides: {
                adapterConfig: {
                  model: "gpt-5.4",
                  modelReasoningEffort: "high",
                },
              },
            }}
            project={null}
            agent={codexAgent}
            agents={[codexAgent]}
            onChangeAgentSettings={vi.fn()}
            responsibleUser={null}
            history={[]}
            onToggleActive={vi.fn()}
            onEdit={vi.fn()}
            onSaveSchedule={vi.fn()}
            onRemoveSchedule={vi.fn()}
            onOpenWebhook={vi.fn()}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html).not.toContain("task-chat-composer-selection");
    expect(html).toContain("CodexCoder");
    expect(html).toContain("gpt-5.4 · High");
  });
});

describe("routine visibility summary and menu actions", () => {
  const principals: ResourceAccessEntity[] = [
    { id: "owner:user:u1", entityType: "user", entityId: "u1", displayName: "Dotta B", isOwner: true, accessLevel: "manage" },
    { id: "member:user:u2", entityType: "user", entityId: "u2", displayName: "Maya Lin", accessLevel: "edit" },
    { id: "member:agent:a1", entityType: "agent", entityId: "a1", displayName: "Community Manager", accessLevel: "edit" },
    { id: "member:team:t1", entityType: "team", entityId: "t1", displayName: "Community Ops", memberCount: 5, accessLevel: "edit" },
    { id: "member:user:u3", entityType: "user", entityId: "u3", displayName: "Sam Patel", accessLevel: "edit" },
  ];

  it("hides the Visibility field when the routine is open", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/ACME/routines/routine-1"]}>
        <QueryClientProvider client={new QueryClient()}>
          <RoutinePage
            routine={{ ...routine, visibility: "open" }}
            project={{ id: "project-1", name: "Paperclip" }}
            agent={null}
            responsibleUser={null}
            accessPrincipals={principals}
            history={[]}
            onToggleActive={vi.fn()}
            onEdit={vi.fn()}
            onSaveSchedule={vi.fn()}
            onRemoveSchedule={vi.fn()}
            onOpenWebhook={vi.fn()}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html).not.toContain("routine-visibility-row");
  });

  it("shows Private visibility below Project with stacked avatars and overflow badge when private", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/ACME/routines/routine-1"]}>
        <QueryClientProvider client={new QueryClient()}>
          <RoutinePage
            routine={{ ...routine, visibility: "private" }}
            project={{ id: "project-1", name: "Paperclip" }}
            agent={null}
            responsibleUser={null}
            accessPrincipals={principals}
            onManageAccess={vi.fn()}
            history={[]}
            onToggleActive={vi.fn()}
            onEdit={vi.fn()}
            onSaveSchedule={vi.fn()}
            onRemoveSchedule={vi.fn()}
            onOpenWebhook={vi.fn()}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html).toContain("routine-visibility-row");
    expect(html).toContain("Private");
    expect(html).toContain("5 with access");
    expect(html).toContain("+1");
    expect(html.indexOf("Paperclip")).toBeLessThan(html.indexOf("routine-visibility-row"));
  });

  it("renders RoutinePageActions with privacy callbacks cleanly", () => {
    const html = renderToStaticMarkup(
      <RoutinePageActions
        visibility="open"
        onEdit={vi.fn()}
        onRunNow={vi.fn()}
        onOpenVersionHistory={vi.fn()}
        onOpenAuditLog={vi.fn()}
        onMakePrivate={vi.fn()}
        onRequestMakePublic={vi.fn()}
        onArchive={vi.fn()}
      />,
    );
    expect(html).toContain("More routine actions");
  });
});
