// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutineDetail as RoutineDetailType } from "@paperclipai/shared";
import { ApprovalDetail } from "./ApprovalDetail";
import { RoutineDetail } from "./RoutineDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const APPROVAL_ID = "appr-1";
const ROUTINE_ID = "routine-1";

const mocks = vi.hoisted(() => ({
  getApproval: vi.fn(),
  listApprovalComments: vi.fn(),
  listApprovalIssues: vi.fn(),
  approveApproval: vi.fn(),
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  listUserDirectory: vi.fn(),
  listSecrets: vi.fn(),
  getRoutine: vi.fn(),
  updateRoutine: vi.fn(),
  listIssues: vi.fn(),
  listAnnotations: vi.fn(),
}));

vi.mock("../api/approvals", () => ({
  approvalsApi: {
    get: mocks.getApproval,
    listComments: mocks.listApprovalComments,
    listIssues: mocks.listApprovalIssues,
    approve: mocks.approveApproval,
    reject: vi.fn(),
    requestRevision: vi.fn(),
    resubmit: vi.fn(),
    addComment: vi.fn(),
  },
}));
vi.mock("../api/agents", () => ({ agentsApi: { list: mocks.listAgents, remove: vi.fn() } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: mocks.listAgents, remove: vi.fn() } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: mocks.listProjects } }));
vi.mock("../api/access", () => ({ accessApi: { listUserDirectory: mocks.listUserDirectory } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: mocks.listUserDirectory } }));
vi.mock("@/api/secrets", () => ({ secretsApi: { list: mocks.listSecrets, create: vi.fn() } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: mocks.listIssues } }));
vi.mock("@/api/document-annotations", () => ({ documentAnnotationsApi: { listForTarget: mocks.listAnnotations } }));
vi.mock("@/api/routines", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/routines")>();
  return { ...actual, routinesApi: { ...actual.routinesApi, get: mocks.getRoutine, update: mocks.updateRoutine } };
});
vi.mock("../hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: COMPANY_ID, setSelectedCompanyId: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: COMPANY_ID, setSelectedCompanyId: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn(), setBreadcrumbToolbar: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn(), setBreadcrumbToolbar: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }), useOptionalToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({ useResponsibilitiesEnabled: () => ({ enabled: false, loaded: true, error: null, retry: vi.fn() }) }));
vi.mock("@/hooks/useResolvedViewerId", () => ({ useResolvedViewerId: () => ({ userId: "user-1" }) }));
vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({ useRecordRoutineRunInRecents: () => vi.fn() }));
vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a> };
});
vi.mock("../components/ApprovalPayload", () => ({ approvalLabel: () => "Hire Agent", typeIcon: {}, defaultTypeIcon: () => null, ApprovalPayloadRenderer: () => null }));
vi.mock("../components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));
vi.mock("@/components/IssueDocumentAnnotations", () => ({ IssueDocumentAnnotations: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/RoutineHistoryTab", () => ({ RoutineHistoryTab: () => null }));
vi.mock("@/pages/audit/RoutineAuditActivity", () => ({ RoutineAuditActivity: () => null }));
vi.mock("@/components/RoutineRunVariablesDialog", () => ({ RoutineRunVariablesDialog: () => null }));
vi.mock("@/components/routine-page/RoutineEditDialog", () => ({ RoutineEditDialog: () => null }));
vi.mock("@/components/routine-page/RoutineWebhookDialog", () => ({ RoutineWebhookDialog: () => null }));
vi.mock("@/components/routine-page/RoutinePage", () => ({
  RoutinePage: ({ onToggleActive }: { onToggleActive: (active: boolean) => void }) => (
    <div data-testid="routine-page">
      <button type="button" onClick={() => onToggleActive(false)}>Pause routine</button>
    </div>
  ),
  RoutinePageActions: () => null,
  RoutineSubpage: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const sampleRoutine: RoutineDetailType = {
  id: ROUTINE_ID, companyId: COMPANY_ID, projectId: null, goalId: null, parentIssueId: null,
  title: "Daily digest", description: "Summarize updates", assigneeAgentId: "agent-1", responsibleUserId: null,
  priority: "medium", status: "active", concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed",
  activityGatePolicy: "always", activityGateScope: "company", variables: [],
  createdByAgentId: null, createdByUserId: "user-1", updatedByAgentId: null, updatedByUserId: "user-1",
  lastTriggeredAt: null, lastEnqueuedAt: null,
  createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z"),
  triggers: [], recentRuns: [], activeIssue: null, parentIssue: null,
  latestRevisionId: "rev-1", latestRevisionNumber: 1,
  assignee: { id: "agent-1", name: "Writer", urlKey: "writer", role: "engineer", title: null }, project: null,
  descriptionDocument: { id: "doc-1", companyId: COMPANY_ID, routineId: ROUTINE_ID, key: "description", title: null, format: "markdown", body: "Summarize updates", latestRevisionId: "drev-1", latestRevisionNumber: 1, createdByAgentId: null, createdByUserId: "user-1", updatedByAgentId: null, updatedByUserId: "user-1", createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z") },
};

async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("ApprovalDetail and RoutineDetail cache behavior", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.getApproval.mockResolvedValue({ id: APPROVAL_ID, companyId: COMPANY_ID, type: "hire_agent", status: "pending", payload: {}, requestedByAgentId: null, decisionNote: null });
    mocks.listApprovalComments.mockResolvedValue([{ id: "c-1", approvalId: APPROVAL_ID, authorAgentId: null, authorUserId: "user-1", body: "Looks good", createdAt: "2026-01-01T00:00:00Z" }]);
    mocks.listApprovalIssues.mockResolvedValue([]);
    mocks.approveApproval.mockResolvedValue({ id: APPROVAL_ID, status: "approved" });
    mocks.listAgents.mockResolvedValue([]);
    mocks.listProjects.mockResolvedValue([]);
    mocks.listUserDirectory.mockResolvedValue({ users: [] });
    mocks.listSecrets.mockResolvedValue([]);
    mocks.getRoutine.mockResolvedValue(sampleRoutine);
    mocks.updateRoutine.mockResolvedValue({ ...sampleRoutine, status: "paused" });
    mocks.listIssues.mockResolvedValue([]);
    mocks.listAnnotations.mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it("caches ApprovalDetail across window focus and immediate revisit, refetches after staleTime, and invalidates on mutation", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mount = () =>
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[`/approvals/${APPROVAL_ID}`]}>
              <Routes><Route path="/approvals/:approvalId" element={<ApprovalDetail />} /></Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    const expectCounts = (n: number) => {
      expect(mocks.getApproval).toHaveBeenCalledTimes(n);
      expect(mocks.listApprovalComments).toHaveBeenCalledTimes(n);
      expect(mocks.listApprovalIssues).toHaveBeenCalledTimes(n);
      expect(mocks.listUserDirectory).toHaveBeenCalledTimes(n);
      expect(mocks.listAgents).toHaveBeenCalledTimes(n);
    };

    mount();
    await flushMicrotasks();
    expectCounts(1);
    expect(mocks.listUserDirectory).toHaveBeenCalledWith(COMPANY_ID, expect.objectContaining({ signal: expect.any(AbortSignal) }));

    act(() => { root.render(null); });
    mount();
    await flushMicrotasks();
    expectCounts(1);

    now += 120_000;
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await flushMicrotasks();
    expectCounts(1);

    act(() => { root.render(null); });
    mount();
    await flushMicrotasks();
    expectCounts(2);

    const approveButton = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Approve");
    expect(approveButton).toBeDefined();
    await act(async () => { approveButton!.click(); });
    await flushMicrotasks();

    expect(mocks.approveApproval).toHaveBeenCalledTimes(1);
    expect(mocks.getApproval).toHaveBeenCalledTimes(3);
    expect(mocks.listApprovalComments).toHaveBeenCalledTimes(3);
    expect(mocks.listApprovalIssues).toHaveBeenCalledTimes(3);
  });

  it("prevents RoutineDetail window-focus and immediate revisit refetch, refetches after staleTime, and preserves mutation refresh", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mount = () =>
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[`/routines/${ROUTINE_ID}`]}>
              <Routes><Route path="/routines/:routineId/:section?" element={<RoutineDetail />} /></Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    const expectCounts = (n: number) => {
      expect(mocks.getRoutine).toHaveBeenCalledTimes(n);
      expect(mocks.listIssues).toHaveBeenCalledTimes(n);
      expect(mocks.listAnnotations).toHaveBeenCalledTimes(n);
    };

    mount();
    await flushMicrotasks();
    expectCounts(1);

    act(() => { root.render(null); });
    mount();
    await flushMicrotasks();
    expectCounts(1);

    now += 120_000;
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await flushMicrotasks();
    expectCounts(1);

    act(() => { root.render(null); });
    mount();
    await flushMicrotasks();
    expectCounts(2);

    const pauseButton = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Pause routine");
    expect(pauseButton).toBeDefined();
    await act(async () => { pauseButton!.click(); });
    await flushMicrotasks();

    expect(mocks.updateRoutine).toHaveBeenCalledTimes(1);
    expect(mocks.getRoutine).toHaveBeenCalledTimes(3);
  });
});
