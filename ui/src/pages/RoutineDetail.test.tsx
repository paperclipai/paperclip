// @vitest-environment jsdom

import type { AnchorHTMLAttributes, ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, RoutineDetail as RoutineDetailData, RoutineTrigger } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { routinesApi } from "../api/routines";
import { issuesApi } from "../api/issues";
import { responsibilitiesApi } from "../api/responsibilities";
import { instanceSettingsApi } from "../api/instanceSettings";
import { accessApi } from "../api/access";
import { RoutineDetail } from "./RoutineDetail";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const route = vi.hoisted(() => ({ params: { routineId: "routine-1" } as { routineId: string; section?: string }, search: "", hash: "" }));
const navigateMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/router", () => ({
  Navigate: ({ to }: { to: string }) => <a data-redirect href={to}>Redirect</a>,
  Link: ({ to, children, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; children: ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
  useNavigate: () => navigateMock,
  useParams: () => route.params,
  useLocation: () => ({ pathname: "/routines/routine-1", search: route.search, hash: route.hash }),
  useSearchParams: () => [new URLSearchParams(route.search), vi.fn()],
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn(), setBreadcrumbToolbar: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: false, loaded: true }) }));
vi.mock("../api/routines", () => ({
  routinesApi: {
    get: vi.fn(),
    update: vi.fn(),
    run: vi.fn(),
    createTrigger: vi.fn(),
    updateTrigger: vi.fn(),
    listRevisions: vi.fn(async () => []),
    rotateTriggerSecret: vi.fn(),
  },
}));
vi.mock("../api/issues", () => ({ issuesApi: { list: vi.fn() } }));
vi.mock("../api/agents", () => ({
  agentsApi: { list: vi.fn(async () => [{ id: "agent-1", name: "Digest Bot", status: "active", role: "engineer", title: null }]) },
}));
vi.mock("../api/projects", () => ({ projectsApi: { list: vi.fn(async () => []) } }));
vi.mock("../api/access", () => ({
  accessApi: {
    listUserDirectory: vi.fn(async () => ({
      users: [{ principalId: "user-1", status: "active", user: { name: "Riley Board", email: "riley@example.com", image: null } }],
    })),
  },
}));
vi.mock("../api/secrets", () => ({ secretsApi: { list: vi.fn(async () => []), create: vi.fn() } }));
vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: vi.fn(async () => ({ enableResponsibilities: false })) },
}));
vi.mock("../api/responsibilities", () => ({
  responsibilitiesApi: {
    overview: vi.fn(async () => ({ areas: [], responsibilities: [], proposed: [] })),
    lookupRoutineLinks: vi.fn(async () => ({ responsibilities: [] })),
    link: vi.fn(),
    unlink: vi.fn(),
    get: vi.fn(),
  },
}));
vi.mock("@/components/MarkdownEditor", () => ({ MarkdownEditor: () => <div data-testid="markdown-editor" /> }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/TaskSummaryList", () => ({
  TaskSummaryList: ({ issues }: { issues: Issue[] }) => (
    <ul aria-label="Tasks created by this routine">{issues.map((issue) => <li key={issue.id}>{issue.title}</li>)}</ul>
  ),
}));
vi.mock("@/components/IssueDocumentAnnotations", () => ({
  IssueDocumentAnnotations: ({ children, panelOpen }: { children: ReactNode; panelOpen: boolean }) => (
    <div data-testid="instruction-comments" data-open={panelOpen}>{children}</div>
  ),
}));
vi.mock("@/components/RoutineRunVariablesDialog", () => ({ RoutineRunVariablesDialog: () => null }));
vi.mock("@/components/RoutineHistoryTab", () => ({ RoutineHistoryTab: () => <div>Revision list</div> }));
vi.mock("@/pages/audit/RoutineAuditActivity", () => ({ RoutineAuditActivity: () => <div>Routine activity feed</div> }));

function trigger(overrides: Partial<RoutineTrigger>): RoutineTrigger {
  return {
    id: "trigger-1",
    companyId: "company-1",
    routineId: "routine-1",
    kind: "schedule",
    label: null,
    enabled: true,
    cronExpression: "0 9 * * 1-5",
    timezone: "America/Chicago",
    nextRunAt: new Date(Date.now() + 3_600_000),
    lastFiredAt: null,
    publicId: null,
    secretId: null,
    signingMode: null,
    replayWindowSec: null,
    lastRotatedAt: null,
    lastResult: null,
    createdByAgentId: null,
    createdByUserId: null,
    updatedByAgentId: null,
    updatedByUserId: null,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    updatedAt: new Date("2026-11-01T00:00:00Z"),
    ...overrides,
  };
}

function routine(overrides: Partial<RoutineDetailData> = {}): RoutineDetailData {
  return {
    id: "routine-1",
    companyId: "company-1",
    projectId: null,
    goalId: null,
    parentIssueId: null,
    title: "Send the weekly digest",
    description: "Summarize the week.",
    assigneeAgentId: "agent-1",
    priority: "high",
    status: "active",
    concurrencyPolicy: "always_enqueue",
    catchUpPolicy: "skip_missed",
    activityGatePolicy: "always",
    activityGateScope: "company",
    variables: [],
    env: null,
    latestRevisionId: "revision-1",
    latestRevisionNumber: 1,
    createdByAgentId: null,
    createdByUserId: "user-1",
    responsibleUserId: "user-1",
    updatedByAgentId: null,
    updatedByUserId: null,
    lastTriggeredAt: null,
    lastEnqueuedAt: null,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    updatedAt: new Date("2026-11-01T00:00:00Z"),
    canChangeResponsibleUser: true,
    project: null,
    assignee: { id: "agent-1", name: "Digest Bot", role: "engineer", title: null },
    parentIssue: null,
    descriptionDocument: null,
    triggers: [trigger({})],
    recentRuns: [],
    activeIssue: null,
    ...overrides,
  };
}

function task(index: number): Issue {
  return { id: `task-${index}`, title: `Digest ${index}`, status: "done" } as Issue;
}

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flush() {
  for (let index = 0; index < 4; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
}

function button(name: string, scope: ParentNode = document) {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (element) => element.textContent?.trim() === name || element.getAttribute("aria-label") === name,
  );
}

describe("RoutineDetail (routed routine page)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  async function render() {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><RoutineDetail /></QueryClientProvider>);
      await flush();
    });
  }

  beforeEach(() => {
    route.params = { routineId: "routine-1" };
    route.search = "";
    route.hash = "";
    navigateMock.mockReset();
    vi.mocked(routinesApi.get).mockReset().mockResolvedValue(routine());
    vi.mocked(routinesApi.update).mockReset();
    vi.mocked(routinesApi.updateTrigger).mockReset().mockResolvedValue(trigger({}));
    vi.mocked(issuesApi.list).mockReset().mockResolvedValue([task(1)]);
    vi.mocked(responsibilitiesApi.lookupRoutineLinks).mockReset().mockResolvedValue({ responsibilities: [] });
    vi.mocked(responsibilitiesApi.link).mockClear();
    vi.mocked(responsibilitiesApi.unlink).mockClear();
    vi.mocked(responsibilitiesApi.overview).mockClear();
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableResponsibilities: false } as never);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(() => root.unmount());
    queryClient.clear();
    container.remove();
    document.body.innerHTML = "";
  });

  function section(name: string) {
    return Array.from(container.querySelectorAll("section")).find((element) => element.querySelector("h2")?.textContent === name) ?? null;
  }

  it("lists webhooks in their own section instead of under Repeats", async () => {
    const hook = trigger({ id: "webhook-1", kind: "webhook", cronExpression: null, timezone: null, nextRunAt: null, signingMode: "app_webhook" });
    vi.mocked(routinesApi.get).mockResolvedValue(routine({ triggers: [trigger({}), hook] }));
    await render();
    expect(section("Repeats")?.textContent).toContain("Weekdays at 9:00 AM");
    expect(button("Open Webhook", section("Repeats")!)).toBeUndefined();
    expect(button("Open Webhook", section("Webhooks")!)).toBeDefined();
  });

  it("shows an empty Webhooks section", async () => {
    vi.mocked(routinesApi.get).mockResolvedValue(routine({ triggers: [] }));
    await render();
    expect(section("Repeats")?.textContent).toContain("Doesn’t repeat");
    expect(section("Webhooks")?.textContent).toContain("No webhooks");
  });

  it("shows an empty Secrets section", async () => {
    vi.mocked(routinesApi.get).mockResolvedValue(routine({ env: null }));
    await render();
    expect(section("Secrets")?.textContent).toContain("No secrets");
  });

  it("shows an API trigger in its own section", async () => {
    vi.mocked(routinesApi.get).mockResolvedValue(routine({
      triggers: [trigger({ id: "api-1", kind: "api", cronExpression: null, timezone: null, nextRunAt: null })],
    }));
    await render();
    expect(section("Repeats")?.textContent).not.toContain("Started by an API call");
    expect(section("API")?.textContent).toContain("Started by an API call");
  });

  it("opens the editor on Instructions from Add instructions", async () => {
    vi.mocked(routinesApi.get).mockResolvedValue(routine({ description: "" }));
    await render();
    await act(async () => { button("Add instructions")!.click(); await flush(); });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(document.querySelector('[role="dialog"] input'));
  });

});
