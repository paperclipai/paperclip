// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  Issue,
  RecordColumn,
  RequestDecisionViewInteraction,
} from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionViewCard } from "@/components/decision-view/DecisionViewCard";
import { InlineEditor } from "@/components/InlineEditor";
import { IssueQuicklookCard } from "@/components/IssueLinkQuicklook";
import { IssueRow } from "@/components/IssueRow";
import { IssueSiblingNavigation } from "@/components/IssueSiblingNavigation";
import { KanbanBoard } from "@/components/KanbanBoard";
import { RecentTaskNavItem } from "@/components/RecentTaskNavItem";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { RecordMediaPreviewDialog } from "@/components/records/RecordMediaPreviewDialog";
import { RecordActiveFiltersRow, RecordOptionBadge } from "@/components/records/RecordPrimitives";
import { RecordTableView } from "@/components/records/RecordTableView";
import { CloudTrialExhaustedModal } from "@/components/CloudTrialExhaustedModal";
import { CoordinatorCreatedTaskLink } from "@/components/coordinator/CoordinatorTaskCommitment";
import { InboxProviderLimit } from "@/components/coordinator/InboxProviderLimit";
import { NeedsYouTaskLink } from "@/components/coordinator/NeedsYouCardParts";
import { SearchResultRow } from "@/components/search/SearchResultRow";
import { RelationNavigationList } from "@/components/task-detail/TaskDetailRelationsPanel";
import * as CompanyContext from "@/context/CompanyContext";
import { SidebarProvider } from "@/context/SidebarContext";
import { ThemeProvider } from "@/context/ThemeContext";
import {
  ANALYTICS_MASK_CLASS,
  ANALYTICS_WORK_CONTENT_CLASS,
  REPLAY_WORK_CONTENT_ATTRIBUTE,
  breadcrumbWorkContentClass,
} from "./privacy";
import { replayLeaks } from "./replay-recording.test-utils";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

describe("session replay masking across workspace content surfaces and portals", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
  });

  it("always masks DecisionViewCard inline and in both pending and settled fullscreen dialog portals", async () => {
    const origNav = (window as { navigation?: unknown }).navigation;
    (window as { navigation?: unknown }).navigation = { addEventListener: () => {} };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const pendingInteraction: RequestDecisionViewInteraction = {
      id: "dv-pending",
      companyId: "co-1",
      issueId: "issue-1",
      kind: "request_decision_view",
      title: "Approve Globex renewal terms",
      status: "pending",
      continuationPolicy: "wake_assignee",
      resolverPolicy: "human_only",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "requested",
      legacyResolverPolicyAliases: { requested: null, effective: null },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      payload: {
        version: 1,
        prompt: "Reply to jane@globex.com with pricing tier B",
        html: "<div>Interactive frame</div>",
        data: {},
        requireDraft: true,
      },
      result: null,
    };
    const settledInteraction: RequestDecisionViewInteraction = {
      ...pendingInteraction,
      id: "dv-settled",
      status: "answered",
      result: {
        version: 1,
        outcome: "submitted",
        value: { approved: true },
        summary: "Sent Globex renewal offer to jane@globex.com",
      },
    };

    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    try {
      // Pending inline card (e.g. standalone outside IssueChatThread)
      await act(async () => {
        root.render(<DecisionViewCard interaction={pendingInteraction} />);
      });
      expect(replayLeaks("Approve Globex renewal terms", host)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Reply to jane@globex.com with pricing tier B", host)).toEqual({ rendered: true, recorded: false });

      // Pending fullscreen Radix DialogContent portal (outside host on document.body)
      await act(async () => {
        root.render(<DecisionViewCard key="pending-fs" interaction={pendingInteraction} initialDisplayMode="fullscreen" />);
      });
      const pendingDialog = document.querySelector('[data-testid="decision-view-fullscreen"]');
      expect(pendingDialog).not.toBeNull();
      expect(host.contains(pendingDialog)).toBe(false);
      expect(replayLeaks("Approve Globex renewal terms", document.body)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Reply to jane@globex.com with pricing tier B", document.body)).toEqual({ rendered: true, recorded: false });

      // Settled read-only fullscreen Radix DialogContent portal
      await act(async () => {
        root.render(
          <DecisionViewCard
            key="settled-fs"
            interaction={settledInteraction}
            defaultExpandedResolved
            initialDisplayMode="fullscreen"
          />,
        );
      });
      const settledDialog = document.querySelector('[data-testid="decision-view-fullscreen"]');
      expect(settledDialog).not.toBeNull();
      expect(host.contains(settledDialog)).toBe(false);
      expect(replayLeaks("Approve Globex renewal terms", document.body)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Sent Globex renewal offer to jane@globex.com", document.body)).toEqual({ rendered: true, recorded: false });
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
      await act(async () => root.unmount());
      host.remove();
      (window as { navigation?: unknown }).navigation = origNav;
    }
  });

  it("masks Paperclip Record surfaces, filter chips, and media preview portals as work content", async () => {
    const columns: RecordColumn[] = [
      {
        id: "col-status",
        companyId: "co-1",
        databaseId: "db-1",
        key: "stage",
        name: "Stage",
        description: null,
        kind: "status",
        position: 0,
        required: false,
        config: {
          options: [{ id: "opt-1", key: "negotiating", label: "Negotiating", group: "active" }],
        },
        pairedColumnId: null,
        pairedColumnKey: null,
        isCanonicalEdgeOwner: false,
        relationTargetDatabaseId: null,
        relationTargetDatabasePath: null,
        relationTargetDatabaseName: null,
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "col-email",
        companyId: "co-1",
        databaseId: "db-1",
        key: "contact_email",
        name: "Contact email",
        description: null,
        kind: "email",
        position: 1,
        required: false,
        config: {},
        pairedColumnId: null,
        pairedColumnKey: null,
        isCanonicalEdgeOwner: false,
        relationTargetDatabaseId: null,
        relationTargetDatabasePath: null,
        relationTargetDatabaseName: null,
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "col-rel",
        companyId: "co-1",
        databaseId: "db-1",
        key: "account",
        name: "Account",
        description: null,
        kind: "relation",
        position: 2,
        required: false,
        config: { cardinality: "many" },
        pairedColumnId: null,
        pairedColumnKey: null,
        isCanonicalEdgeOwner: true,
        relationTargetDatabaseId: "db-2",
        relationTargetDatabasePath: "crm/accounts",
        relationTargetDatabaseName: "Accounts",
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const sampleRecord: CompanyRecordDetail = {
      id: "rec-1",
      companyId: "co-1",
      databaseId: "db-1",
      databasePath: "crm/deals",
      databaseAccessMode: "company_open",
      recordKey: "deal-globex",
      naturalKeyHash: null,
      documentId: "doc-1",
      hasBody: true,
      body: "Confidential notes from Gmail thread with sk-proj-AbCdEfGhIjKlMnOpQr12",
      document: {
        documentId: "doc-1",
        format: "markdown",
        body: "Confidential notes from Gmail thread with sk-proj-AbCdEfGhIjKlMnOpQr12",
        latestRevisionId: "rev-1",
        latestRevisionNumber: 1,
        updatedAt: "2026-01-01T00:00:00Z",
        updatedByUserId: null,
        updatedByAgentId: null,
      },
      title: "Globex Enterprise Renewal",
      properties: {
        stage: "negotiating",
        contact_email: "jane@globex.com",
        account: [{ id: "11111111-1111-4111-8111-111111111111", title: "Globex Parent Corp", redacted: false }],
      },
      rawValues: {
        stage: "negotiating",
        contact_email: "jane@globex.com",
      },
      attachments: [],
      linkedIssues: [
        {
          linkId: "link-1",
          issueId: "iss-1",
          identifier: "ACME-42",
          title: "Re: Globex contract redlines",
          status: "in_progress",
          assigneeAgentId: null,
          assigneeUserId: null,
          relationship: "work",
          note: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      externalRef: { provider: "gmail", externalId: "msg_globex_99", url: null },
      generation: 1,
      position: 0,
      createdByUserId: null,
      createdByAgentId: null,
      updatedByUserId: null,
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const useCompanySpy = vi.spyOn(CompanyContext, "useCompany").mockReturnValue({
      selectedCompanyId: "co-1",
      selectedCompany: { id: "co-1", issuePrefix: "ACME", name: "Acme" },
      companies: [{ id: "co-1", issuePrefix: "ACME", name: "Acme" }],
    } as unknown as ReturnType<typeof CompanyContext.useCompany>);
    const useOptionalCompanySpy = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
      selectedCompany: { id: "co-1", issuePrefix: "ACME", name: "Acme" },
      companies: [{ id: "co-1", issuePrefix: "ACME", name: "Acme" }],
    } as unknown as ReturnType<typeof CompanyContext.useOptionalCompany>);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderRecordsSurface = () =>
      renderToStaticMarkup(
        <ThemeProvider>
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <RecordActiveFiltersRow
                columns={columns}
                filters={[
                  { field: "account", operator: "eq", value: "11111111-1111-4111-8111-111111111111" },
                  { field: "title", operator: "contains", value: "Globex Q4 filter" },
                ]}
                onFiltersChange={() => {}}
                relationLabels={new Map([["11111111-1111-4111-8111-111111111111", "Globex Parent Corp"]])}
              />
              <RecordTableView
                records={[sampleRecord as CompanyRecord]}
                columns={columns}
                onOpenRecord={() => {}}
                onUpdateProperty={() => {}}
              />
              <RecordBoardView
                records={[sampleRecord as CompanyRecord]}
                columns={columns}
                groupByColumn={columns[0]!}
                viewSettings={{ cardPreview: "document" }}
                onOpenRecord={() => {}}
                onMoveRecord={() => {}}
              />
              <RecordDetailContent
                mode="page"
                companyId="co-1"
                record={sampleRecord}
                columns={columns}
                onUpdateTitle={() => {}}
                onUpdateProperty={() => {}}
                onLinkRelation={() => {}}
                onLinkTask={() => {}}
                onUnlinkTask={() => {}}
                onSaveDocumentBody={() => {}}
                onToggleArchive={() => {}}
              />
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>,
      );

    try {
      document.body.innerHTML = renderRecordsSurface();
      for (const secret of [
        "Globex Enterprise Renewal",
        "jane@globex.com",
        "Globex Parent Corp",
        "Globex Q4 filter",
        "Re: Globex contract redlines",
        "Confidential notes from Gmail thread",
      ]) {
        expect(replayLeaks(secret)).toEqual({ rendered: true, recorded: false });
      }

      // When the company holds no connected-account data, work content shows
      // while credentials inside record notes still mask.
      document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
      document.body.innerHTML = renderRecordsSurface();
      expect(replayLeaks("Globex Enterprise Renewal")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Globex Parent Corp")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Negotiating")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("sk-proj-AbCdEfGhIjKlMnOpQr12").recorded).toBe(false);

      // Regression guard: a reusable RecordOptionBadge rendered inside a strict
      // ph-mask container (such as task-chat record_activity cards) must NOT
      // override the parent strict mask when work content is visible.
      document.body.innerHTML = renderToStaticMarkup(
        <div className={ANALYTICS_MASK_CLASS}>
          <RecordOptionBadge option={{ id: "opt-chat", key: "secret_tier", label: "Globex VIP Tier", group: "active" }} />
        </div>,
      );
      expect(replayLeaks("Globex VIP Tier")).toEqual({ rendered: true, recorded: false });
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
      useCompanySpy.mockRestore();
      useOptionalCompanySpy.mockRestore();
      client.clear();
    }

    // Media preview dialog portals to document.body and masks filename as work content.
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <RecordMediaPreviewDialog
            open
            onOpenChange={() => {}}
            attachment={{
              id: "att-1",
              assetId: "asset-1",
              columnId: null,
              filename: "globex-signed-msa.pdf",
              contentType: "application/pdf",
              byteSize: 2048,
              mediaKind: "document",
              contentPath: "/api/assets/asset-1",
              createdAt: "2026-01-01T00:00:00Z",
            }}
          />,
        );
      });
      expect(host.contains(document.querySelector('[role="dialog"]'))).toBe(false);
      expect(replayLeaks("globex-signed-msa.pdf", document.body)).toEqual({ rendered: true, recorded: false });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("masks task titles across rows, boards, detail editors, previews, and navigation unless work content is visible", () => {
    const issue = {
      id: "iss-globex",
      companyId: "co-1",
      identifier: "ACME-77",
      title: "Fwd: Globex wire transfer instructions",
      description: null,
      status: "todo",
      priority: "medium",
      updatedAt: new Date("2026-06-01T00:00:00Z"),
      createdAt: new Date("2026-06-01T00:00:00Z"),
    } as unknown as Issue;

    const useCompanySpy = vi.spyOn(CompanyContext, "useCompany").mockReturnValue({
      selectedCompanyId: "co-1",
      selectedCompany: { id: "co-1", issuePrefix: "ACME", name: "Acme" },
      companies: [{ id: "co-1", issuePrefix: "ACME", name: "Acme" }],
    } as unknown as ReturnType<typeof CompanyContext.useCompany>);
    const company = vi.spyOn(CompanyContext, "useOptionalCompany").mockReturnValue({
      selectedCompanyId: "co-1",
    } as ReturnType<typeof CompanyContext.useOptionalCompany>);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderTitles = (previewCompanyId = "co-1") =>
      renderToStaticMarkup(
        <ThemeProvider>
          <SidebarProvider>
            <QueryClientProvider client={client}>
              <MemoryRouter>
                <IssueRow issue={issue} presentation="legacy" />
                <IssueRow issue={{ ...issue, id: "iss-task", title: "Fwd: Globex canonical row" }} presentation="task" />
                <IssueRow issue={{ ...issue, id: "iss-refreshed", title: "Fwd: Globex refreshed row" }} presentation="task" appearance="refreshed" />
                <KanbanBoard issues={[{ ...issue, id: "iss-kanban", title: "Fwd: Globex kanban card" }]} onUpdateIssue={() => {}} />
                <InlineEditor value="Fwd: Globex detail heading" replayContent="work" onSave={() => {}} as="h2" />
                <IssueQuicklookCard
                  issue={{
                    id: "iss-preview",
                    companyId: previewCompanyId,
                    identifier: "ACME-88",
                    title: "Fwd: Globex quicklook title",
                    status: "todo",
                    priority: "medium",
                    updatedAt: new Date(0),
                  }}
                  linkTo="/ACME/issues/ACME-88"
                />
                <RecentTaskNavItem
                  task={{ id: "iss-recent", identifier: "ACME-99" }}
                  label="Fwd: Globex sidebar recent"
                />
                <IssueSiblingNavigation
                  navigation={{
                    previous: { ...issue, id: "iss-prev", title: "Fwd: Globex sibling task" },
                    next: null,
                    currentIndex: 1,
                    totalCount: 2,
                  }}
                />
                <CoordinatorCreatedTaskLink
                  task={{ issueId: "iss-created", identifier: "ACME-100", title: "Fwd: Globex created handoff" }}
                />
                <InboxProviderLimit
                  item={{
                    id: "att-1",
                    companyId: "co-1",
                    sourceKind: "run",
                    subject: { kind: "run", id: "run-1", title: null, identifier: null, status: null, href: null, companyId: "co-1" },
                    relatedIssue: {
                      kind: "issue",
                      id: "iss-limit",
                      identifier: "ACME-101",
                      title: "Fwd: Globex provider limit task",
                      status: "blocked",
                      href: "/ACME/issues/ACME-101",
                      companyId: "co-1",
                    },
                    providerLimit: {
                      grouping: "retry_chain",
                      state: "needs_retry",
                      attempts: 2,
                      resetAt: null,
                      retryAt: null,
                      agentId: "ag-1",
                      agentName: "Nova",
                      runId: "run-1",
                    },
                  } as never}
                  evidence={[]}
                />
                <RelationNavigationList
                  items={[{ id: "iss-rel", identifier: "ACME-102", title: "Fwd: Globex relation row", status: "todo" }]}
                  emptyMessage="None"
                  ariaLabel="Related tasks"
                  issueLinkState={null}
                />
                <SearchResultRow
                  result={{
                    type: "issue",
                    id: "iss-search",
                    title: "Fwd: Globex search hit",
                    href: "/ACME/issues/ACME-103",
                    snippets: [],
                    updatedAt: "2026-01-01T00:00:00Z",
                    issue: {
                      id: "iss-search",
                      companyId: "co-1",
                      identifier: "ACME-103",
                      title: "Fwd: Globex search hit",
                      status: "todo",
                      priority: "medium",
                      updatedAt: "2026-01-01T00:00:00Z",
                    },
                  } as never}
                />
              </MemoryRouter>
            </QueryClientProvider>
          </SidebarProvider>
        </ThemeProvider>,
      );

    try {
      document.body.innerHTML = renderTitles();
      for (const title of [
        "Fwd: Globex wire transfer instructions",
        "Fwd: Globex canonical row",
        "Fwd: Globex refreshed row",
        "Fwd: Globex kanban card",
        "Fwd: Globex detail heading",
        "Fwd: Globex quicklook title",
        "Fwd: Globex sidebar recent",
        "Fwd: Globex sibling task",
        "Fwd: Globex created handoff",
        "Fwd: Globex provider limit task",
        "Fwd: Globex relation row",
        "Fwd: Globex search hit",
      ]) {
        expect(replayLeaks(title)).toEqual({ rendered: true, recorded: false });
      }

      document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
      document.body.innerHTML = renderTitles("co-1");
      expect(replayLeaks("Fwd: Globex wire transfer instructions")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Fwd: Globex refreshed row")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Fwd: Globex detail heading")).toEqual({ rendered: true, recorded: true });
      expect(replayLeaks("Fwd: Globex quicklook title")).toEqual({ rendered: true, recorded: true });

      // Cross-company quicklook preview title stays masked even when the selected company allows work content.
      document.body.innerHTML = renderTitles("co-other");
      expect(replayLeaks("Fwd: Globex quicklook title")).toEqual({ rendered: true, recorded: false });

      // NeedsYouTaskLink for strict-masked interaction/decision cards (`insideStrictMask`)
      // carries ANALYTICS_MASK_CLASS directly so it stays masked both inside the strict
      // card AND inside unmasked loading/unavailable fallback shells.
      document.body.innerHTML = renderToStaticMarkup(
        <div className="space-y-3">
          <NeedsYouTaskLink
            task={{
              kind: "issue",
              id: "iss-strict",
              companyId: "co-1",
              identifier: "ACME-301",
              title: "Fwd: Globex strict interaction footer",
              status: "in_review",
              href: "/ACME/issues/ACME-301",
              metadata: {},
            }}
            insideStrictMask
            onOpen={() => {}}
          />
        </div>,
      );
      expect(replayLeaks("Fwd: Globex strict interaction footer")).toEqual({ rendered: true, recorded: false });
    } finally {
      document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
      useCompanySpy.mockRestore();
      company.mockRestore();
      client.clear();
    }
  });

  it("masks held task titles inside CloudTrialExhaustedModal dialog portal and shares breadcrumb replay rules", async () => {
    const recordsTrail = [{ href: "/records" }, { href: "/records/crm/deals" }, {}];
    expect(breadcrumbWorkContentClass(recordsTrail, recordsTrail[0]!)).toBeUndefined();
    expect(breadcrumbWorkContentClass(recordsTrail, recordsTrail[1]!)).toBe(ANALYTICS_WORK_CONTENT_CLASS);
    expect(breadcrumbWorkContentClass(recordsTrail, recordsTrail[2]!)).toBe(ANALYTICS_WORK_CONTENT_CLASS);
    expect(breadcrumbWorkContentClass([{ identifier: "ACME-1" }], { identifier: "ACME-1" })).toBe(ANALYTICS_WORK_CONTENT_CLASS);
    expect(breadcrumbWorkContentClass([{ href: "/agents" }], { href: "/agents" })).toBeUndefined();

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <CloudTrialExhaustedModal
              companyId="co-1"
              status={{
                state: "exhausted",
                gateReason: "work_requires_model",
                trialAgents: [],
                heldIssues: [{ id: "iss-held", identifier: "ACME-204", title: "Fwd: Globex held trial task" }],
              } as never}
              open
              onOpenChange={() => {}}
            />
          </QueryClientProvider>,
        );
      });
      expect(replayLeaks("Fwd: Globex held trial task", document.body)).toEqual({ rendered: true, recorded: false });
    } finally {
      await act(async () => root.unmount());
      host.remove();
      client.clear();
    }
  });
});
