// @vitest-environment jsdom
import { act, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TaskRecordPanelContext } from "@/context/TaskRecordPanelContext";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import {
  BulkMutationSummaryCard,
  CleanupArchiveCard,
  CreatedRecordsTableCard,
  RecordEdgeNoticeCard,
  SingleRecordCard,
  UpdatedRecordDiffCard,
} from "./ChatRecordCards";
import { TaskChatRecordActivityCard } from "./TaskChatRecordActivityCard";

vi.mock("@/lib/router", () => ({
  Link: ({
    to,
    children,
    ...props
  }: { to: string; children: ReactNode } & ComponentProps<"a">) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
import type {
  ChatRecordBulkGroup,
  ChatRecordDatabaseRef,
  ChatRecordSummary,
  ChatRecordTableColumn,
  ChatRecordTableRow,
} from "./chat-record-card-types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DB: ChatRecordDatabaseRef = {
  path: "marketing/deliverables",
  name: "Deliverables",
  singularName: "Deliverable",
  href: "/databases/marketing/deliverables",
};

const COLUMNS: ChatRecordTableColumn[] = [
  { key: "wave", label: "Wave", kind: "text" },
  { key: "channel", label: "Channel", kind: "select" },
];

const ROWS: ChatRecordTableRow[] = Array.from({ length: 5 }, (_, idx) => ({
  id: `rec-${idx + 1}`,
  recordKey: `deliv-${idx + 1}`,
  title: `Launch Deliverable ${idx + 1}`,
  href: `/databases/item/rec-${idx + 1}`,
  mutation: idx === 0 ? "created" : "updated",
  status: { id: "ready", key: "ready", label: "Ready", tone: "success", group: "done" },
  cells: {
    wave: { text: "Wave 1" },
    channel: { text: "X / Twitter" },
  },
}));

const RECORD: ChatRecordSummary = {
  id: "rec-1",
  recordKey: "slack-campaign",
  title: "Slack in Paperclip",
  href: "/databases/item/rec-1",
  database: DB,
  status: { id: "ready", key: "ready", label: "Ready", tone: "success", group: "done" },
  generation: 2,
  updatedAt: "1:24 PM",
  excerpt: "Talk to any agent through Slack.",
  properties: [
    { key: "wave", label: "Wave", kind: "text", value: "Wave 1" },
  ],
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("ChatRecordCards", () => {
  it("renders SingleRecordCard composing shared Card with link and properties", () => {
    const el = mount(<SingleRecordCard record={RECORD} />);
    const card = el.querySelector('[data-testid="chat-record-single"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-slot")).toBe("card");
    expect(el.textContent).toContain("Slack in Paperclip");
    expect(el.textContent).toContain("Wave 1");
  });

  it("renders CreatedRecordsTableCard with both mobile stacked list and expand toggle", () => {
    const el = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={ROWS}
        totalCreated={5}
        initialVisible={3}
      />,
    );
    expect(el.querySelector('[data-testid="chat-record-mobile-list"]')).not.toBeNull();
    expect(el.textContent).toContain("Showing 3 of 5");
    const button = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Show 2 more"),
    );
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(el.textContent).toContain("Showing 5 of 5");
  });

  it("renders UpdatedRecordDiffCard with changed fields and notes summary", () => {
    const el = mount(
      <UpdatedRecordDiffCard
        record={RECORD}
        diffs={[
          {
            key: "wave",
            label: "Wave",
            kind: "text",
            before: { text: "Demo" },
            after: { text: "Wave 1" },
          },
        ]}
        notesSummary="Page body updated"
      />,
    );
    expect(el.querySelector('[data-testid="chat-record-updated-diff"]')).not.toBeNull();
    expect(el.textContent).toContain("Demo");
    expect(el.textContent).toContain("Wave 1");
    expect(el.textContent).toContain("Page body updated");
  });

  it("switches database tabs with shared Tabs/TabBar and keyboard navigation in BulkMutationSummaryCard", async () => {
    const groups: ChatRecordBulkGroup[] = [
      {
        id: "g1",
        database: DB,
        createdCount: 2,
        updatedCount: 0,
        archivedCount: 0,
        columns: COLUMNS,
        rows: ROWS.slice(0, 2),
        totalCount: 2,
      },
      {
        id: "g2",
        database: {
          path: "marketing/assets",
          name: "Assets",
          singularName: "Asset",
          href: "/databases/marketing/assets",
        },
        createdCount: 1,
        updatedCount: 1,
        archivedCount: 0,
        columns: COLUMNS,
        rows: [
          {
            ...ROWS[0]!,
            id: "asset-1",
            title: "Hero Banner",
          },
        ],
        totalCount: 2,
      },
      {
        id: "g3",
        database: {
          path: "marketing/waves",
          name: "Waves",
          singularName: "Wave",
          href: "/databases/marketing/waves",
        },
        createdCount: 1,
        updatedCount: 0,
        archivedCount: 0,
        columns: COLUMNS,
        rows: [
          {
            ...ROWS[0]!,
            id: "wave-1",
            title: "Wave 1 Launch",
          },
        ],
        totalCount: 1,
      },
    ];
    const el = mount(<BulkMutationSummaryCard headline="Launch plan" groups={groups} />);
    const tabs = Array.from(el.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    const activePanel = () => el.querySelector('[role="tabpanel"][data-state="active"]');
    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(activePanel()?.textContent).toContain("Launch Deliverable 1");

    await act(async () => {
      tabs[0]!.focus();
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(activePanel()?.textContent).toContain("Hero Banner");
    expect(activePanel()?.textContent).toContain("Limited preview (latest 1 of 2)");

    await act(async () => {
      tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(activePanel()?.textContent).toContain("Launch Deliverable 1");

    await act(async () => {
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    expect(activePanel()?.textContent).toContain("Wave 1 Launch");

    await act(async () => {
      tabs[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(activePanel()?.textContent).toContain("Launch Deliverable 1");
  });

  it("invokes onToggleRestore in CleanupArchiveCard and surfaces errors on failure", async () => {
    const onToggleRestore = vi.fn().mockRejectedValueOnce(new Error("Permission denied"));
    const el = mount(
      <CleanupArchiveCard
        items={[
          {
            id: "old-1",
            title: "Old Demo Stub",
            databasePath: "marketing/campaigns",
            reason: "Replaced",
            archivedAt: "1:20 PM",
          },
        ]}
        onToggleRestore={onToggleRestore}
      />,
    );
    const button = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Restore"),
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onToggleRestore).toHaveBeenCalledWith("old-1", true);
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    // Button stays "Restore" when the request fails
    expect(button!.textContent).toContain("Restore");
  });

  it("labels CreatedRecordsTableCard as a limited preview when totalCreated exceeds hydrated rows", () => {
    const el = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={ROWS}
        totalCreated={45}
        initialVisible={3}
      />,
    );
    expect(el.textContent).toContain("Showing 3 of 45");
    expect(el.textContent).toContain("Limited preview (latest 5)");
  });

  it("shows total archived count and limited-preview footer in CleanupArchiveCard when totalCount exceeds items", () => {
    const el = mount(
      <CleanupArchiveCard
        totalCount={45}
        items={[
          {
            id: "old-1",
            title: "Old Demo Stub",
            databasePath: "marketing/campaigns",
            reason: "Archived during this run",
            archivedAt: "1:20 PM",
          },
        ]}
      />,
    );
    expect(el.textContent).toContain("45 records archived");
    expect(el.textContent).toContain("Limited preview (latest 1 of 45 archived)");
  });

  it("renders a limited-preview message in BulkMutationSummaryCard when a database group has 0 hydrated rows", () => {
    const el = mount(
      <BulkMutationSummaryCard
        headline="Updated 45 records across 2 databases"
        groups={[
          {
            id: "g-unhydrated",
            database: {
              path: "marketing/assets",
              name: "Assets",
              singularName: "Asset",
              href: "/databases/marketing/assets",
            },
            createdCount: 5,
            updatedCount: 0,
            archivedCount: 0,
            columns: [],
            rows: [],
            totalCount: 5,
          },
        ]}
      />,
    );
    expect(el.textContent).toContain("Limited preview: 5 records updated in this database");
    expect(el.textContent).toContain("Limited preview (0 of 5 loaded)");
  });

  it("renders Re-archive for already-restored records on mount and passes restore=false on click", async () => {
    const onToggleRestore = vi.fn().mockResolvedValue(undefined);
    const el = mount(
      <CleanupArchiveCard
        items={[
          {
            id: "restored-1",
            title: "Restored Launch Draft",
            databasePath: "marketing/campaigns",
            reason: "Archived during this run",
            archivedAt: "1:20 PM",
            archived: false,
          },
          {
            id: "archived-1",
            title: "Still Archived Stub",
            databasePath: "marketing/campaigns",
            reason: "Archived during this run",
            archivedAt: "1:21 PM",
            archived: true,
          },
        ]}
        onToggleRestore={onToggleRestore}
      />,
    );
    const buttons = Array.from(el.querySelectorAll("button"));
    expect(buttons[0]?.textContent).toContain("Re-archive");
    expect(buttons[1]?.textContent).toContain("Restore");
    expect(el.textContent).toContain("Restored to active database.");

    await act(async () => {
      buttons[0]!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onToggleRestore).toHaveBeenCalledWith("restored-1", false);
    expect(buttons[0]?.textContent).toContain("Restore");
  });

  it("renders redacted RecordEdgeNoticeCard", () => {
    const el = mount(
      <RecordEdgeNoticeCard
        notice={{
          kind: "redacted",
          databasePath: "finance/budgets",
          message: "Restricted record",
          detail: "No read access.",
        }}
      />,
    );
    expect(el.querySelector('[data-testid="chat-record-edge-redacted"]')).not.toBeNull();
    expect(el.textContent).toContain("Restricted record");
  });

  it("renders error RecordEdgeNoticeCard with a Retry button", async () => {
    const onRetry = vi.fn();
    const el = mount(
      <RecordEdgeNoticeCard
        notice={{
          kind: "error",
          databasePath: "marketing/deliverables",
          message: "Couldn’t load record",
          detail: "Temporary server failure.",
        }}
        onRetry={onRetry}
      />,
    );
    expect(el.querySelector('[data-testid="chat-record-edge-error"]')).not.toBeNull();
    expect(el.textContent).toContain("Couldn’t load record");
    const retryButton = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry"),
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders supplementary error Retry and restricted notices alongside primary cards in TaskChatRecordActivityCard", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const refetchSpy = vi.spyOn(queryClient, "refetchQueries").mockResolvedValue();

    const el = mount(
      <QueryClientProvider client={queryClient}>
        <TaskChatRecordActivityCard
          companyId="comp-1"
          item={{
            id: "record-activity:run:run-1:evt-1",
            kind: "record_activity",
            timestamp: "2026-12-16T01:00:00.000Z",
            presentation: {
              variant: "single",
              record: RECORD,
            },
            supplementaryNotices: [
              {
                variant: "error",
                recordIds: ["rec-failed-1"],
                notice: {
                  kind: "error",
                  databasePath: "marketing/deliverables",
                  message: "Couldn’t load record",
                  detail: "Temporary 503 error",
                },
              },
              {
                variant: "redacted",
                notice: {
                  kind: "redacted",
                  databasePath: "Restricted database",
                  message: "Restricted record",
                  detail: "1 additional record belongs to a restricted database.",
                },
              },
            ],
          }}
        />
      </QueryClientProvider>,
    );

    expect(el.querySelector('[data-testid="chat-record-activity-group"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="chat-record-single"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="chat-record-edge-error"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="chat-record-edge-redacted"]')).not.toBeNull();

    const retryButton = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry"),
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(refetchSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.records.detail("comp-1", "rec-failed-1"),
    });
  });

  it("preserves primary card local state when supplementary notices clear after retry", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const baseItem = {
      id: "record-activity:run:run-2:evt-1",
      kind: "record_activity" as const,
      timestamp: "2026-12-16T01:00:00.000Z",
      presentation: {
        variant: "table" as const,
        database: DB,
        columns: COLUMNS,
        rows: ROWS,
        totalCount: 5,
        headline: "Created 5 deliverables",
        chipLabel: "+5 created",
        chipCssVar: "--status-task-done",
        showMutationBadge: false,
      },
    };

    const el = mount(
      <QueryClientProvider client={queryClient}>
        <TaskChatRecordActivityCard
          companyId="comp-1"
          item={{
            ...baseItem,
            supplementaryNotices: [
              {
                variant: "error",
                recordIds: ["rec-failed-6"],
                notice: {
                  kind: "error",
                  databasePath: "marketing/deliverables",
                  message: "Couldn’t load record",
                  detail: "Temporary 503 error",
                },
              },
            ],
          }}
        />
      </QueryClientProvider>,
    );

    expect(el.textContent).toContain("Showing 4 of 5");
    const expandButton = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Show 1 more"),
    );
    expect(expandButton).toBeDefined();
    act(() => {
      expandButton!.click();
    });
    expect(el.textContent).toContain("Showing 5 of 5");

    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <TaskChatRecordActivityCard companyId="comp-1" item={baseItem} />
        </QueryClientProvider>,
      );
    });

    expect(el.querySelector('[data-testid="chat-record-edge-error"]')).toBeNull();
    expect(el.textContent).toContain("Showing 5 of 5");
  });

  it("links Open table to the filtered record IDs while keeping the database breadcrumb unfiltered", () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const el = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={[
          { ...ROWS[0]!, id: id1, href: `/databases/item/${id1}` },
          { ...ROWS[1]!, id: id2, href: `/databases/item/${id2}` },
        ]}
        totalCreated={2}
      />,
    );
    const links = Array.from(el.querySelectorAll("a"));
    const openTableLink = links.find((a) => a.textContent?.includes("Open table"));
    const breadcrumbLink = links.find((a) => a.textContent?.includes(DB.path));
    expect(openTableLink?.getAttribute("href")).toBe(
      `/databases/${DB.path}?ids=${encodeURIComponent(`${id1},${id2}`)}&filterOverride=1`,
    );
    expect(breadcrumbLink?.getAttribute("href")).toBe(DB.href);
  });

  it("excludes archived rows from fallback Open table link and falls back to unfiltered table for archive-only rows", () => {
    const activeId = "11111111-1111-4111-8111-111111111111";
    const archivedId = "22222222-2222-4222-8222-222222222222";
    const mixedEl = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={[
          { ...ROWS[0]!, id: activeId, mutation: "updated", href: `/databases/item/${activeId}` },
          { ...ROWS[1]!, id: archivedId, mutation: "archived", href: `/databases/item/${archivedId}` },
        ]}
        totalCreated={2}
      />,
    );
    const mixedOpenTable = Array.from(mixedEl.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Open table"),
    );
    expect(mixedOpenTable?.getAttribute("href")).toBe(
      `/databases/${DB.path}?ids=${encodeURIComponent(activeId)}&filterOverride=1`,
    );

    const archiveOnlyEl = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={[
          { ...ROWS[0]!, id: archivedId, mutation: "archived", href: `/databases/item/${archivedId}` },
        ]}
        totalCreated={1}
      />,
    );
    const archiveOnlyOpenTable = Array.from(archiveOnlyEl.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Open table"),
    );
    expect(archiveOnlyOpenTable?.getAttribute("href")).toBe(DB.href);
  });

  it("opens inline records in the task side panel on unmodified click and preserves modifier clicks", () => {
    const onOpenRecord = vi.fn();
    const id1 = "11111111-1111-4111-8111-111111111111";
    const el = mount(
      <TaskRecordPanelContext.Provider value={onOpenRecord}>
        <CreatedRecordsTableCard
          database={DB}
          columns={COLUMNS}
          rows={[{ ...ROWS[0]!, id: id1, title: "Plain Ticket 170", href: `/databases/item/${id1}` }]}
          totalCreated={1}
        />
        <SingleRecordCard record={{ ...RECORD, id: id1, title: "Spotlight Record", href: `/databases/item/${id1}` }} />
      </TaskRecordPanelContext.Provider>,
    );

    const recordLinks = Array.from(el.querySelectorAll(`a[href="/databases/item/${id1}"]`));
    expect(recordLinks.length).toBeGreaterThanOrEqual(2);

    // Unmodified primary click opens in side panel
    act(() => {
      recordLinks[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onOpenRecord).toHaveBeenCalledWith(id1, "Plain Ticket 170");

    // Cmd/Ctrl-click does not intercept navigation
    onOpenRecord.mockClear();
    act(() => {
      recordLinks[0]!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true }),
      );
    });
    expect(onOpenRecord).not.toHaveBeenCalled();

    // Spotlight Open record button also opens in side panel
    const openRecordBtn = Array.from(el.querySelectorAll("a")).find((a) =>
      a.textContent?.includes("Open record"),
    );
    expect(openRecordBtn).toBeDefined();
    act(() => {
      openRecordBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onOpenRecord).toHaveBeenCalledWith(id1, "Spotlight Record");
  });

  it("uses truthful footer link labels in BulkMutationSummaryCard for archive-only and mixed groups", async () => {
    const el = mount(
      <BulkMutationSummaryCard
        headline="Updated 4 records across 2 databases"
        groups={[
          {
            id: "db-archive-only",
            database: DB,
            tableHref: DB.href,
            createdCount: 0,
            updatedCount: 0,
            archivedCount: 1,
            visibleCount: 0,
            columns: COLUMNS,
            rows: [{ ...ROWS[0]!, mutation: "archived" }],
            totalCount: 1,
          },
          {
            id: "db-mixed",
            database: {
              name: "Campaigns",
              singularName: "Campaign",
              path: "marketing/campaigns",
              href: "/databases/marketing/campaigns",
            },
            tableHref: "/databases/marketing/campaigns?ids=11111111-1111-4111-8111-111111111111&filterOverride=1",
            createdCount: 2,
            updatedCount: 0,
            archivedCount: 1,
            visibleCount: 2,
            columns: COLUMNS,
            rows: ROWS.slice(0, 3),
            totalCount: 3,
          },
        ]}
      />,
    );
    const activePanel = () => el.querySelector('[role="tabpanel"][data-state="active"]');
    expect(activePanel()?.textContent).toContain("Open table");
    expect(activePanel()?.textContent).not.toContain("View all 1");

    const tabs = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await act(async () => {
      tabs[0]!.focus();
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(activePanel()?.textContent).toContain("View 2 active");
    expect(activePanel()?.textContent).not.toContain("View all 3");
  });

  it("renders sized image and preload=none video thumbnails in CompactRecordTable rows and opens preview dialog on click", () => {
    const mediaRows: ChatRecordTableRow[] = [
      {
        ...ROWS[0]!,
        id: "asset-img",
        title: "Boundless AI Connector — Docs",
        media: {
          kind: "image",
          url: "/api/assets/asset-1/content",
          label: "docs-graphic.png",
        },
      },
      {
        ...ROWS[1]!,
        id: "asset-vid-poster",
        title: "Boundless AI Connector — Demo Video",
        media: {
          kind: "video",
          url: "/api/assets/asset-2/content",
          posterUrl: "/api/assets/asset-2-thumb/content",
          label: "demo.mp4",
        },
      },
      {
        ...ROWS[2]!,
        id: "asset-vid-only",
        title: "Raw Clip Without Poster",
        media: {
          kind: "video",
          url: "/api/assets/asset-3/content",
          label: "clip.mp4",
        },
      },
      {
        ...ROWS[3]!,
        id: "asset-no-media",
        title: "Plain Text Record",
      },
    ];

    const el = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={mediaRows}
        totalCreated={4}
      />,
    );

    // Desktop table renders 3 thumbnails (rows 0..2), none for row 3
    const desktopTable = el.querySelector("table")!;
    const desktopThumbs = desktopTable.querySelectorAll<HTMLButtonElement>(
      '[data-testid="chat-record-row-media-thumb"]',
    );
    expect(desktopThumbs).toHaveLength(3);

    // Image thumbnail uses ?size=96 and lazy loading
    const imgEl = desktopThumbs[0]!.querySelector("img");
    expect(imgEl?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=96");
    expect(imgEl?.getAttribute("loading")).toBe("lazy");
    expect(imgEl?.getAttribute("decoding")).toBe("async");

    // Video with poster renders poster image with ?size=96
    const posterImg = desktopThumbs[1]!.querySelector("img");
    expect(posterImg?.getAttribute("src")).toBe("/api/assets/asset-2-thumb/content?size=96");

    // Video without poster renders <video preload="none">
    const videoEl = desktopThumbs[2]!.querySelector("video");
    expect(videoEl?.getAttribute("src")).toBe("/api/assets/asset-3/content");
    expect(videoEl?.getAttribute("preload")).toBe("none");

    // Mobile list also renders 3 thumbnails
    const mobileList = el.querySelector('[data-testid="chat-record-mobile-list"]')!;
    expect(
      mobileList.querySelectorAll('[data-testid="chat-record-row-media-thumb"]'),
    ).toHaveLength(3);

    // Clicking a thumbnail opens the RecordMediaPreviewDialog
    act(() => {
      desktopThumbs[0]!.click();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("docs-graphic.png");
  });

  it("renders spotlight image and video previews in SingleRecordCard and UpdatedRecordDiffCard", () => {
    const imgCard = mount(
      <SingleRecordCard
        record={{
          ...RECORD,
          media: {
            kind: "image",
            url: "/api/assets/asset-hero/content",
            label: "hero-banner.png",
            attachments: [
              {
                id: "att-1",
                assetId: "asset-hero",
                columnId: "col-media",
                filename: "hero-banner.png",
                contentType: "image/png",
                byteSize: 64_000,
                mediaKind: "image",
                contentPath: "/api/assets/asset-hero/content",
                createdAt: "2026-12-16T00:00:00.000Z",
              },
              {
                id: "att-2",
                assetId: "asset-alt",
                columnId: "col-media",
                filename: "alt-banner.png",
                contentType: "image/png",
                byteSize: 52_000,
                mediaKind: "image",
                contentPath: "/api/assets/asset-alt/content",
                createdAt: "2026-12-16T00:00:00.000Z",
              },
            ],
          },
        }}
      />,
    );

    const spotlight = imgCard.querySelector('[data-testid="chat-record-media-spotlight"]');
    expect(spotlight).not.toBeNull();
    const img = spotlight?.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/assets/asset-hero/content?size=512");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(spotlight?.textContent).toContain("+1");

    // Broken image falls back gracefully without crashing
    act(() => {
      img!.dispatchEvent(new Event("error"));
    });
    expect(spotlight?.querySelector("img")).toBeNull();
    expect(spotlight?.textContent).toContain("hero-banner.png");

    // Clean up before mounting UpdatedRecordDiffCard with video
    act(() => {
      root!.unmount();
    });
    root = null;
    container!.remove();
    container = null;

    const vidCard = mount(
      <UpdatedRecordDiffCard
        record={{
          ...RECORD,
          media: {
            kind: "video",
            url: "/api/assets/asset-demo/content",
            posterUrl: "/api/assets/asset-poster/content",
            label: "demo-walkthrough.mp4",
          },
        }}
        diffs={[
          {
            key: "status",
            label: "Status",
            kind: "status",
            after: { text: "Approved" },
          },
        ]}
      />,
    );

    const video = vidCard.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("/api/assets/asset-demo/content");
    expect(video?.getAttribute("poster")).toBe("/api/assets/asset-poster/content?size=512");
    expect(video?.getAttribute("preload")).toBe("none");
    expect(video?.hasAttribute("controls")).toBe(true);

    // Expanding a video pauses the inline player before opening the dialog
    const pauseSpy = vi.spyOn(video!, "pause").mockImplementation(() => {});
    const expandBtn = vidCard.querySelector<HTMLButtonElement>(
      'button[aria-label="Expand preview for Slack in Paperclip"]',
    );
    expect(expandBtn).not.toBeNull();
    act(() => {
      expandBtn!.click();
    });
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("defers unresized external HTTPS images until the user opens the preview dialog", () => {
    const extRows: ChatRecordTableRow[] = [
      {
        ...ROWS[0]!,
        id: "ext-img-row",
        title: "External Graphic",
        media: {
          kind: "image",
          url: "https://cdn.example.com/huge-banner.png",
          label: "huge-banner.png",
        },
      },
    ];

    const el = mount(
      <CreatedRecordsTableCard
        database={DB}
        columns={COLUMNS}
        rows={extRows}
        totalCreated={1}
      />,
    );

    const desktopThumb = el
      .querySelector("table")!
      .querySelector<HTMLButtonElement>('[data-testid="chat-record-row-media-thumb"]')!;
    // Does not eagerly download unresized external image into the 48px thumbnail
    expect(desktopThumb.querySelector("img")).toBeNull();

    // Clicking opens the full preview dialog with the external image
    act(() => {
      desktopThumb.click();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.example.com/huge-banner.png",
    );
  });
});
