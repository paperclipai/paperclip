// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponsibilityCoordinationOverview } from "@paperclipai/shared";
import { ResponsibilityDetail } from "@/pages/ResponsibilityDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

const mockResponsibilitiesApi = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  listAreas: vi.fn(),
}));

const mockResponsibilityAreasApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockCoordinationApi = vi.hoisted(() => ({
  getResponsibilityOverview: vi.fn(),
  putResponsibilityStandards: vi.fn(),
  decideRecordReview: vi.fn(),
  putResponsibilityPermissions: vi.fn(),
  updateRequirement: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockRecordsApi = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  queryRecords: vi.fn(),
  getRecord: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  listUserDirectory: vi.fn(),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("@/api/responsibilities", () => ({
  responsibilitiesApi: mockResponsibilitiesApi,
  responsibilityAreasApi: mockResponsibilityAreasApi,
}));

vi.mock("@/api/coordination", () => ({
  coordinationApi: mockCoordinationApi,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
  useRecordDetailMutations: () => ({
    pending: false,
    uploadingFiles: false,
    error: null,
    conflictError: false,
  }),
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "comp-1",
    selectedCompany: { id: "comp-1", name: "Paperclip", issuePrefix: "PAP" },
    companies: [{ id: "comp-1", name: "Paperclip", issuePrefix: "PAP" }],
    loading: false,
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "comp-1",
    selectedCompany: { id: "comp-1", name: "Paperclip", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    breadcrumbs: [],
    setBreadcrumbs: vi.fn(),
  }),
}));

vi.mock("@/hooks/useResolvedViewerId", () => ({
  useResolvedViewerId: () => ({ userId: "user-1", isResolved: true }),
}));

vi.mock("@/components/primary-agent/PrimaryAgentPresentation", () => ({
  usePrimaryAgentPresentation: () => ({
    primaryAgent: { id: "agent-maia", name: "Maia", urlKey: "maia", status: "idle" },
  }),
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => (
    <div data-testid="markdown-body">{children}</div>
  ),
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (val: string) => void;
  }) => (
    <textarea
      data-testid="markdown-editor"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

vi.mock("@/components/responsibilities/ResponsibilityOneScreenV2", () => ({
  ResponsibilityOneScreenV2: ({ responsibility }: { responsibility: { title: string } }) => (
    <div data-testid="legacy-responsibility-view">Legacy view: {responsibility.title}</div>
  ),
}));

vi.mock("@/components/responsibilities/ResponsibilityOneScreen", () => ({
  ResponsibilityOneScreen: ({ responsibility }: { responsibility: { title: string } }) => (
    <div data-testid="legacy-responsibility-view">Legacy view: {responsibility.title}</div>
  ),
}));

vi.mock("@/components/responsibilities/ResponsibilityPageLayout", () => ({
  ResponsibilityPageLayout: ({ responsibility }: { responsibility: { title: string } }) => (
    <div data-testid="legacy-responsibility-view">Legacy view: {responsibility.title}</div>
  ),
}));

function buildOverviewFixture(
  overrides: Partial<ResponsibilityCoordinationOverview["responsibility"]> = {},
): ResponsibilityCoordinationOverview {
  return {
    responsibility: {
      id: "resp-1",
      companyId: "comp-1",
      areaId: "area-1",
      areaTitle: "Go-to-Market",
      ownerUserId: "user-1",
      title: "Feature Launches",
      description: null,
      status: "active",
      active: true,
      accessMode: "company_open",
      standardsMarkdown: "Every launch brief uses `/launch-copy` before production.",
      standardsDocumentId: "doc-1",
      standardsRevisionNumber: 2,
      evaluation: null,
      effectivePermissions: { read: true, edit: true, manage: true },
      ...overrides,
    },
    routines: [
      {
        id: "rtn-1",
        title: "Film approved demo script",
        description: "Run `/video-capture` when scripts enter approved.",
        status: "active",
        active: true,
        assigneeAgentId: "agent-maia",
        projectId: null,
        projectName: null,
        projectColor: null,
        triggerKind: "record_event",
        triggerSummary: "When Scripts enters Approved",
        whenThisRunsSegments: [
          { kind: "text", text: "Runs when" },
          { kind: "record", label: "Scripts", path: "marketing/scripts" },
          { kind: "text", text: "enters" },
          { kind: "stage", label: "Approved", tone: "done" },
        ],
        nextOrLastRunSummary: "Last ran 2h ago",
        skillSlugs: ["video-capture"],
        eventTriggers: [],
        recentTasks: [],
      },
    ],
    databases: [
      {
        id: "db-campaigns",
        name: "Campaigns",
        singularName: "Campaign",
        path: "marketing/campaigns",
        description: "Launch campaigns",
        recordCount: 3,
        sharedResponsibilityTitles: [],
        statusLanes: [],
        savedViews: [
          {
            id: "view-table",
            companyId: "comp-1",
            databaseId: "db-campaigns",
            name: "All Campaigns",
            layout: "table",
            groupByColumnId: null,
            filters: [],
            sorts: [],
            visibleColumnIds: null,
            settings: {},
            position: 0,
            isDefault: true,
            createdAt: "2026-12-14T00:00:00.000Z",
            updatedAt: "2026-12-14T00:00:00.000Z",
          },
        ],
        rows: [],
      },
    ],
    requirements: [
      {
        id: "req-1",
        companyId: "comp-1",
        scope: "reusable",
        ownerResponsibilityId: "resp-1",
        ownerResponsibilityTitle: "Feature Launches",
        ownerDatabaseId: "db-campaigns",
        ownerDatabaseName: "Campaigns",
        ownerDatabasePath: "marketing/campaigns",
        localRecordId: null,
        key: "brief_approved",
        title: "Messaging brief approved",
        description: "Human sign-off required.",
        kind: "quality",
        strength: "required",
        blocksWhenCel: "r.props.status == 'production'",
        predicate: null,
        reviewConfig: { reviewerKind: "human", invalidateOnChange: { body: true } },
        reviewerLabel: "Board review",
        humanRuleSummary: "Required before entering Production",
        structuredRule: {
          gateLine: [
            { kind: "emphasis", text: "Blocks" },
            { kind: "text", text: "entering" },
            { kind: "stage", label: "Production", tone: "active" },
          ],
          conditionLines: [[{ kind: "text", text: "Requires human sign-off" }]],
        },
        activeRecordCount: 3,
        metRecordCount: 2,
        archivedAt: null,
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      },
    ],
    skills: [
      {
        slug: "launch-copy",
        name: "launch-copy",
        description: "Draft positioning briefs",
        usedInRoutineIds: [],
        usedInRoutineTitles: [],
        inStandards: true,
      },
      {
        slug: "video-capture",
        name: "video-capture",
        description: "Record product demos",
        usedInRoutineIds: ["rtn-1"],
        usedInRoutineTitles: ["Film approved demo script"],
        inStandards: false,
      },
    ],
    pendingReviews: [
      {
        recordRequirementId: "rr-1",
        requirementId: "req-1",
        requirementTitle: "Messaging brief approved",
        recordId: "rec-1",
        recordTitle: "Slack Launch",
        databaseId: "db-campaigns",
        databasePath: "marketing/campaigns",
        reviewerKind: "human",
        reviewerUserId: null,
        reviewerAgentId: null,
        approvalId: "app-1",
        bodyRevision: 2,
        requestedAt: "2026-12-14T00:00:00.000Z",
        requestedByAgentId: "agent-maia",
        requestedByUserId: null,
        note: "Positioning hook ready",
        unblocksTaskIds: ["task-1"],
        unblocksRequirementCount: 1,
      },
    ],
    tasks: [
      {
        id: "task-1",
        identifier: "PAP-42",
        title: "Record Slack walkthrough video",
        status: "todo",
        assigneeAgentId: "agent-maia",
        updatedAt: "2026-12-14T00:00:00.000Z",
        linkedRecordIds: ["rec-1"],
        linkedRecordTitles: ["Slack Launch"],
        waitingReasons: ["Messaging brief approved"],
        isBlocked: true,
      },
    ],
  };
}

describe("ResponsibilityDetail experimental enableRecords gate & Workflow Coordination UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockAgentsApi.list.mockResolvedValue([
      { id: "agent-maia", name: "Maia", status: "idle", urlKey: "maia" },
    ]);
    mockResponsibilityAreasApi.list.mockResolvedValue([]);
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderResponsibilityPage() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/responsibilities/resp-1"]}>
            <Routes>
              <Route path="/responsibilities/:responsibilityId" element={<ResponsibilityDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }

  it("renders ResponsibilityCoordinationView without raw CEL or context subtext", async () => {
    mockCoordinationApi.getResponsibilityOverview.mockResolvedValue(buildOverviewFixture());

    await renderResponsibilityPage();

    expect(mockCoordinationApi.getResponsibilityOverview).toHaveBeenCalledWith("resp-1");
    expect(mockResponsibilitiesApi.get).not.toHaveBeenCalled();

    const text = container.textContent ?? "";
    expect(text).toContain("Feature Launches");
    expect(text).toContain("Needs your review");
    expect(text).toContain("Slack Launch · Messaging brief approved");
    expect(text).toContain("Standards");
    expect(text).toContain("Film approved demo script");
    expect(text).toContain("Campaigns");
    expect(text).toContain("launch-copy");
    expect(text).toContain("video-capture");
    expect(text).toContain("Record Slack walkthrough video");
    expect(text).not.toContain("Evaluation");
    expect(text).not.toContain("r.props.");
    expect(text).not.toContain("Sends to");
  });

  it("renders the optional Evaluation section with MetricGlance when metricSummary is configured", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableRecords: true,
      enableResponsibilities: true,
    });
    mockCoordinationApi.getResponsibilityOverview.mockResolvedValue(
      buildOverviewFixture({
        evaluation: {
          name: "AI Answer Share",
          valueLabel: "34%",
          targetLabel: "≥ 40%",
          health: "at_risk",
          updatedAt: "2026-12-14T00:00:00.000Z",
          metricSummary: {
            kind: "percentage",
            name: "AI Answer Share",
            unit: "%",
            target: 40,
            low: null,
            high: null,
            current: 34,
            direction: "at_least",
            attainment: 0.85,
            statusRule: "On track at 40% or more",
            updatedAt: new Date("2026-12-14T00:00:00.000Z"),
            stale: false,
          },
        },
      }),
    );

    await renderResponsibilityPage();

    const text = container.textContent ?? "";
    expect(text).toContain("Evaluation");
    expect(text).toContain("AI Answer Share");
    expect(text).toContain("34%");
    expect(text).toContain("of 40%");
    expect(text).toContain("At risk");
    expect(container.querySelector('form[aria-label="Record a new reading"]')).not.toBeNull();
    const editBarButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Edit bar",
    );
    expect(editBarButton).toBeTruthy();

    // Opening Edit bar loads full bar details and renders the EditBarDialog
    mockResponsibilitiesApi.get.mockResolvedValue({
      id: "resp-1",
      title: "Feature Launches",
      standard: "Maintain at least 40% AI answer share",
      metricKind: "percentage",
      metricName: "AI Answer Share",
      metricUnit: "%",
      metricTarget: 40,
      metricLow: null,
      metricHigh: null,
      metricDirection: "at_least",
      metricCurrent: 34,
    });
    await act(async () => {
      editBarButton!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(mockResponsibilitiesApi.get).toHaveBeenCalledWith("resp-1");
    expect(document.body.textContent ?? "").toContain("Edit the bar");
  });

  it("renders realistic multi-database and multi-requirement counts accurately", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableRecords: true,
      enableResponsibilities: true,
    });
    const base = buildOverviewFixture();
    const databases = Array.from({ length: 20 }, (_, i) => ({
      ...base.databases[0]!,
      id: `db-${i}`,
      name: `Tracker ${i}`,
      path: `ops/tracker-${i}`,
      recordCount: (i + 1) * 5,
    }));
    const requirements = Array.from({ length: 100 }, (_, i) => ({
      ...base.requirements[0]!,
      id: `req-${i}`,
      key: `rule_${i}`,
      title: `Rule ${i}`,
      ownerDatabaseId: `db-${i % 20}`,
      ownerDatabaseName: `Tracker ${i % 20}`,
      ownerDatabasePath: `ops/tracker-${i % 20}`,
    }));
    mockCoordinationApi.getResponsibilityOverview.mockResolvedValue({
      ...base,
      databases,
      requirements,
    });

    await renderResponsibilityPage();

    const text = container.textContent ?? "";
    expect(text).toContain("Tracker 0");
    expect(text).toContain("Tracker 19");
    expect(text).toContain("5 requirements");
  });

  it("surfaces putResponsibilityPermissions errors inside the Access & permissions dialog", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableRecords: true,
      enableResponsibilities: true,
    });
    mockCoordinationApi.getResponsibilityOverview.mockResolvedValue(buildOverviewFixture());
    mockCoordinationApi.putResponsibilityPermissions.mockRejectedValue(
      new Error("Only the responsibility owner can change sharing mode"),
    );

    await renderResponsibilityPage();

    const optionsBtn = container.querySelector(
      'button[aria-label="Responsibility options"]',
    ) as HTMLButtonElement | null;
    expect(optionsBtn).not.toBeNull();
    await act(async () => {
      optionsBtn!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      optionsBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const accessMenuItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("Access & permissions"),
    ) as HTMLElement | undefined;
    expect(accessMenuItem).toBeDefined();
    await act(async () => {
      accessMenuItem!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const restrictedBtn = Array.from(document.querySelectorAll("button")).find(
      (btn) =>
        btn.textContent?.includes("Restricted") &&
        btn.textContent?.includes("Only the responsibility owner"),
    );
    expect(restrictedBtn).toBeDefined();
    await act(async () => {
      restrictedBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const alertEl = document.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("Only the responsibility owner can change sharing mode");
  });

  it("shows loading and retry states in the bar editor dialog before mounting the form", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableRecords: true,
      enableResponsibilities: true,
    });
    mockCoordinationApi.getResponsibilityOverview.mockResolvedValue(
      buildOverviewFixture({
        evaluation: {
          name: "Weekly launches",
          valueLabel: "2 launches",
          targetLabel: "3 launches",
          health: "at_risk",
          updatedAt: "2026-12-28T00:00:00Z",
          metricSummary: {
            kind: "volume",
            name: "Launches",
            unit: "launches",
            target: 3,
            low: null,
            high: null,
            direction: "at_least",
            current: 2,
            attainment: 0.67,
            statusRule: "At least 3 launches",
            updatedAt: new Date("2026-12-28T00:00:00Z"),
            stale: false,
          },
        },
      }),
    );

    let resolveDetail!: (value: unknown) => void;
    let rejectDetail!: (reason: unknown) => void;
    mockResponsibilitiesApi.get
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveDetail = resolve;
            rejectDetail = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDetail = resolve;
          }),
      );

    await renderResponsibilityPage();

    const editBarBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Edit bar"),
    );
    expect(editBarBtn).toBeDefined();
    await act(async () => {
      editBarBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    // While pending, shows loading status and does not mount the form inputs yet.
    expect(document.body.textContent).toContain("Loading bar details");
    expect(document.querySelector('input[placeholder*="Metric"]')).toBeNull();

    // When the read fails, shows an error alert and Retry button.
    await act(async () => {
      rejectDetail(new Error("Bar detail read failed"));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Bar detail read failed");

    const retryBtn = Array.from(document.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await act(async () => {
      resolveDetail({
        id: "resp-1",
        title: "Feature Launches",
        standard: "Ship 3 verified launches every week.",
        metricKind: "volume",
        metricName: "Launches",
        metricUnit: "launches",
        metricTarget: 3,
        metricLow: null,
        metricHigh: null,
        metricDirection: "at_least",
        metricCurrent: 2,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(document.body.textContent).toContain("Save the bar");
    const standardField = Array.from(document.querySelectorAll("textarea")).find((el) =>
      el.value.includes("Ship 3 verified launches every week."),
    );
    expect(standardField).toBeDefined();
  });

  it("hides RecordReading when evaluation comes from a legacy metric row and separates standards from owner-only detail controls", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableRecords: true,
      enableResponsibilities: true,
    });
    mockCoordinationApi.getResponsibilityOverview.mockResolvedValue(
      buildOverviewFixture({
        effectivePermissions: { read: true, edit: true, manage: false },
        detailPermissions: { edit: false, delete: false },
        evaluation: {
          name: "Legacy metric",
          valueLabel: "10",
          targetLabel: "≥ 20",
          health: "at_risk",
          updatedAt: "2026-12-28T00:00:00Z",
          source: "metric",
          metricSummary: {
            kind: "volume",
            name: "Legacy metric",
            unit: "items",
            target: 20,
            low: null,
            high: null,
            direction: "at_least",
            current: 10,
            attainment: 0.5,
            statusRule: "At least 20 items",
            updatedAt: new Date("2026-12-28T00:00:00Z"),
            stale: false,
          },
        },
      }),
    );

    await renderResponsibilityPage();

    // Non-owner with coordination edit can still edit Standards.
    const editStandardsBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Edit",
    );
    expect(editStandardsBtn).toBeDefined();

    // Owner-only detail controls (Edit bar, Record reading, status toggle) are hidden/disabled.
    const editBarBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Edit bar"),
    );
    expect(editBarBtn).toBeUndefined();
    expect(container.querySelector('input[aria-label="New reading (items)"]')).toBeNull();
    const statusSwitch = container.querySelector(
      'button[aria-label="Toggle responsibility active state"]',
    ) as HTMLButtonElement | null;
    expect(statusSwitch?.disabled).toBe(true);
  });
});
