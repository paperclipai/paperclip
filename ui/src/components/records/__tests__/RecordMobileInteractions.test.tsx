// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  RecordColumn,
  RecordFilterClause,
  RecordSortClause,
} from "@paperclipai/shared";
import { RecordViewToolbarActions } from "@/components/records/RecordPrimitives";
import { RecordPropertyCell } from "@/components/records/RecordPropertyCell";
import { RecordFilesCell, RecordTableView } from "@/components/records/RecordTableView";
import { RecordViewSettingsPopover } from "@/components/records/RecordViewSettingsPopover";
import { normalizeRecordViewSettings } from "@/components/records/record-utils";
import { nativeSelectClassName } from "@/components/ui/select";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SAMPLE_COLUMNS: RecordColumn[] = [
  {
    id: "col-status",
    companyId: "company-1",
    databaseId: "db-1",
    key: "status",
    name: "Status",
    description: null,
    kind: "status",
    config: {
      options: [
        { id: "opt-todo", key: "todo", label: "To do", group: "not_started" },
        { id: "opt-done", key: "done", label: "Done", group: "done" },
      ],
    },
    required: false,
    position: 0,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    id: "col-due",
    companyId: "company-1",
    databaseId: "db-1",
    key: "due_date",
    name: "Due date",
    description: null,
    kind: "date",
    config: {},
    required: false,
    position: 1,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    id: "col-url",
    companyId: "company-1",
    databaseId: "db-1",
    key: "website",
    name: "Website",
    description: null,
    kind: "url",
    config: {},
    required: false,
    position: 2,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    id: "col-files",
    companyId: "company-1",
    databaseId: "db-1",
    key: "files",
    name: "Files",
    description: null,
    kind: "files",
    config: { multiple: true },
    required: false,
    position: 3,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const SAMPLE_RECORD: CompanyRecord = {
  id: "rec-1",
  companyId: "company-1",
  databaseId: "db-1",
  recordKey: null,
  naturalKeyHash: null,
  documentId: null,
  title: "Acme",
  properties: {
    status: "todo",
    website: "https://example.com",
    files: [
      {
        assetId: "asset-1",
        filename: "spec.pdf",
        contentType: "application/pdf",
        byteSize: 2048,
        mediaKind: "document",
        contentPath: "/api/assets/asset-1/content",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  },
  rawValues: {},
  externalRef: null,
  generation: 1,
  position: 0,
  createdByUserId: null,
  createdByAgentId: null,
  updatedByUserId: null,
  updatedByAgentId: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
};

describe("Records iOS mobile interactions & sorting", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders a touch-safe sort popover without native <select> and defaults Recently updated / Recently created to descending", async () => {
    const onSortsChange = vi.fn();
    let currentSorts: RecordSortClause[] = [{ field: "position", direction: "asc" }];

    const renderToolbar = () => {
      act(() => {
        root.render(
          <RecordViewToolbarActions
            columns={SAMPLE_COLUMNS}
            search=""
            onSearchChange={vi.fn()}
            filters={[]}
            onFiltersChange={vi.fn()}
            sorts={currentSorts}
            onSortsChange={(next) => {
              currentSorts = next;
              onSortsChange(next);
            }}
          />,
        );
      });
    };

    renderToolbar();

    const sortTrigger = container.querySelector('button[aria-label="Sort records"]') as HTMLButtonElement | null;
    expect(sortTrigger).not.toBeNull();

    await act(async () => {
      sortTrigger!.click();
    });

    const popover = document.body.querySelector('[data-slot="popover-content"]') as HTMLElement | null;
    expect(popover).not.toBeNull();
    // Native <select> inside Radix Popover breaks on iOS Safari because the native picker dismisses the popover.
    expect(popover!.querySelector("select")).toBeNull();

    const options = Array.from(popover!.querySelectorAll('[role="option"]')) as HTMLButtonElement[];
    const updatedOption = options.find((el) => /recently updated/i.test(el.textContent ?? ""));
    const createdOption = options.find((el) => /recently created/i.test(el.textContent ?? ""));
    const dueDateOption = options.find((el) => /due date/i.test(el.textContent ?? ""));
    const titleOption = options.find((el) => /title/i.test(el.textContent ?? ""));

    expect(updatedOption).toBeDefined();
    expect(createdOption).toBeDefined();
    expect(dueDateOption).toBeDefined();
    expect(titleOption).toBeDefined();

    await act(async () => {
      updatedOption!.click();
    });
    expect(onSortsChange).toHaveBeenLastCalledWith([{ field: "updatedAt", direction: "desc" }]);

    renderToolbar();
    const popoverAfterUpdate = document.body.querySelector('[data-slot="popover-content"]') as HTMLElement;
    const createdBtn = Array.from(popoverAfterUpdate.querySelectorAll('[role="option"]')).find((el) =>
      /recently created/i.test(el.textContent ?? ""),
    ) as HTMLButtonElement;
    await act(async () => {
      createdBtn.click();
    });
    expect(onSortsChange).toHaveBeenLastCalledWith([{ field: "createdAt", direction: "desc" }]);

    renderToolbar();
    const popoverAfterCreated = document.body.querySelector('[data-slot="popover-content"]') as HTMLElement;
    const ascBtn = popoverAfterCreated.querySelector('button[aria-label="Sort ascending"]') as HTMLButtonElement | null;
    expect(ascBtn).not.toBeNull();
    await act(async () => {
      ascBtn!.click();
    });
    expect(onSortsChange).toHaveBeenLastCalledWith([{ field: "createdAt", direction: "asc" }]);
  });

  it("renders a touch-safe filter popover without native <select> and submits a filter clause", async () => {
    const onFiltersChange = vi.fn();

    act(() => {
      root.render(
        <RecordViewToolbarActions
          columns={SAMPLE_COLUMNS}
          search=""
          onSearchChange={vi.fn()}
          filters={[]}
          onFiltersChange={onFiltersChange}
          sorts={[{ field: "position", direction: "asc" }]}
          onSortsChange={vi.fn()}
        />,
      );
    });

    const filterTrigger = container.querySelector('button[aria-label="Filter records"]') as HTMLButtonElement;
    await act(async () => {
      filterTrigger.click();
    });

    const popover = document.body.querySelector('[data-slot="popover-content"]') as HTMLElement | null;
    expect(popover).not.toBeNull();
    expect(popover!.querySelector("select")).toBeNull();

    // Open the Property picker and choose Status
    const fieldTrigger = popover!.querySelector("#record-filter-field") as HTMLButtonElement | null;
    expect(fieldTrigger).not.toBeNull();
    await act(async () => {
      fieldTrigger!.click();
    });

    const statusOpt = Array.from(popover!.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.trim() === "Status",
    ) as HTMLButtonElement | undefined;
    expect(statusOpt).toBeDefined();
    await act(async () => {
      statusOpt!.click();
    });

    // Submit the form (Status defaults to operator=eq, value=todo)
    const addBtn = Array.from(popover!.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Add filter",
    ) as HTMLButtonElement | undefined;
    expect(addBtn).toBeDefined();
    await act(async () => {
      addBtn!.click();
    });

    expect(onFiltersChange).toHaveBeenCalledWith([
      { field: "status", operator: "eq", value: "todo" },
    ] satisfies RecordFilterClause[]);
  });

  it("renders View Settings Layout controls without native <select> and keeps property reorder buttons touch-visible on mobile", async () => {
    const onUpdateSettings = vi.fn();

    act(() => {
      root.render(
        <RecordViewSettingsPopover
          viewName="Board"
          isSavedView
          canDeleteView={false}
          layout="board"
          allColumns={SAMPLE_COLUMNS}
          visibleColumns={SAMPLE_COLUMNS}
          groupableColumns={[SAMPLE_COLUMNS[0]!]}
          groupByColumn={SAMPLE_COLUMNS[0]!}
          settings={normalizeRecordViewSettings({})}
          filterCount={0}
          hasCustomSort={false}
          onChangeLayout={vi.fn()}
          onChangeGroupByColumn={vi.fn()}
          onChangeVisibleColumnIds={vi.fn()}
          onUpdateSettings={onUpdateSettings}
          onOpenFilters={vi.fn()}
          onOpenSorts={vi.fn()}
        />,
      );
    });

    const settingsBtn = container.querySelector('button[aria-label="View settings"]') as HTMLButtonElement;
    await act(async () => {
      settingsBtn.click();
    });

    const popover = document.body.querySelector('[data-slot="popover-content"]') as HTMLElement;
    const layoutBtn = Array.from(popover.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Layout"),
    ) as HTMLButtonElement;
    await act(async () => {
      layoutBtn.click();
    });

    expect(popover.querySelector("select")).toBeNull();

    const fullPageRadio = Array.from(popover.querySelectorAll('[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === "Full page",
    ) as HTMLButtonElement | undefined;
    expect(fullPageRadio).toBeDefined();
    await act(async () => {
      fullPageRadio!.click();
    });
    expect(onUpdateSettings).toHaveBeenCalledWith({ openMode: "full_page" });

    const largeRadio = Array.from(popover.querySelectorAll('[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === "Large",
    ) as HTMLButtonElement | undefined;
    expect(largeRadio).toBeDefined();
    await act(async () => {
      largeRadio!.click();
    });
    expect(onUpdateSettings).toHaveBeenCalledWith({ cardSize: "large" });

    // Navigate back and check Property visibility reorder buttons are touch-visible on mobile
    const backBtn = popover.querySelector('button[aria-label="Back to view settings"]') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
    });
    const propsBtn = Array.from(popover.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Property visibility"),
    ) as HTMLButtonElement;
    await act(async () => {
      propsBtn.click();
    });

    const moveUpBtn = popover.querySelector('button[aria-label="Move Status up"]') as HTMLButtonElement | null;
    expect(moveUpBtn).not.toBeNull();
    expect(moveUpBtn!.className).toContain("opacity-100");
    expect(moveUpBtn!.className).toContain("sm:opacity-0");
  });

  it("prevents iOS Safari auto-zoom on NativeSelect and keeps touch actions visible on mobile cells", () => {
    expect(nativeSelectClassName).toContain("text-base");

    act(() => {
      root.render(
        <MemoryRouter>
          <RecordPropertyCell
            record={SAMPLE_RECORD}
            column={SAMPLE_COLUMNS[2]!}
            onCommit={vi.fn()}
          />
          <RecordFilesCell
            record={SAMPLE_RECORD}
            column={SAMPLE_COLUMNS[3]!}
            onUploadFiles={vi.fn()}
            onRemoveAttachment={vi.fn()}
          />
          <RecordTableView
            databaseId="db-1"
            records={[SAMPLE_RECORD]}
            columns={[SAMPLE_COLUMNS[0]!]}
            onOpenRecord={vi.fn()}
            onUpdateProperty={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    const editUrlBtn = container.querySelector('button[aria-label="Edit Website for Acme"]') as HTMLButtonElement | null;
    expect(editUrlBtn).not.toBeNull();
    expect(editUrlBtn!.className).toContain("opacity-100");
    expect(editUrlBtn!.className).toContain("sm:opacity-0");

    const removeFileBtn = container.querySelector('button[aria-label="Remove spec.pdf"]') as HTMLButtonElement | null;
    expect(removeFileBtn).not.toBeNull();
    expect(removeFileBtn!.className).toContain("inline-flex");
    expect(removeFileBtn!.className).toContain("sm:hidden");

    const resizeHandle = container.querySelector('[role="separator"]') as HTMLElement | null;
    expect(resizeHandle).not.toBeNull();
    expect(resizeHandle!.className).toContain("hidden");
    expect(resizeHandle!.className).toContain("sm:block");
  });
});
