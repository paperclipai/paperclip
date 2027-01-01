// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportDatabaseDialog } from "../ExportDatabaseDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockExportDatabase = vi.hoisted(() => vi.fn());
const mockPushToast = vi.hoisted(() => vi.fn());

vi.mock("@/api/records", () => ({
  recordsApi: {
    exportDatabase: mockExportDatabase,
  },
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({
    pushToast: mockPushToast,
  }),
  useOptionalToastActions: () => ({
    pushToast: mockPushToast,
  }),
}));

describe("ExportDatabaseDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  let createObjectUrlSpy: ReturnType<typeof vi.fn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;
  let anchorClickSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockExportDatabase.mockReset();
    mockPushToast.mockReset();
    createObjectUrlSpy = vi.fn(() => "blob:mock-export");
    revokeObjectUrlSpy = vi.fn();
    URL.createObjectURL = createObjectUrlSpy as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectUrlSpy as unknown as typeof URL.revokeObjectURL;
    anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  });

  afterEach(async () => {
    anchorClickSpy.mockRestore();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders Notion-style controls and exports Markdown & CSV for the current view by default", async () => {
    mockExportDatabase.mockResolvedValue({
      blob: new Blob(["zip-bytes"], { type: "application/zip" }),
      filename: "Product Launches.zip",
      recordCount: 12,
      skippedAttachments: 0,
    });
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <ExportDatabaseDialog
          companyId="comp-1"
          database={{ id: "db-1", name: "Product Launches", path: "gtm/launches" }}
          open
          onOpenChange={onOpenChange}
          viewContext={{
            viewName: "Shipped",
            search: "alpha",
            filters: [{ field: "stage", operator: "eq", value: "shipped" }],
            sorts: [{ field: "title", direction: "asc" }],
            visibleColumnIds: ["col-1"],
            totalColumnCount: 3,
          }}
        />,
      );
    });

    const formatSelect = document.body.querySelector<HTMLSelectElement>("#export-db-format");
    const contentSelect = document.body.querySelector<HTMLSelectElement>("#export-db-content");
    const viewSelect = document.body.querySelector<HTMLSelectElement>("#export-db-view");
    expect(formatSelect?.value).toBe("markdown_csv");
    expect(contentSelect?.value).toBe("everything");
    expect(viewSelect?.value).toBe("current_view");

    const form = document.body.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(mockExportDatabase).toHaveBeenCalledWith(
      "comp-1",
      "db-1",
      {
        format: "markdown_csv",
        includeContent: "everything",
        viewScope: "current_view",
        includeArchived: false,
        search: "alpha",
        filters: [{ field: "stage", operator: "eq", value: "shipped" }],
        sorts: [{ field: "title", direction: "asc" }],
        visibleColumnIds: ["col-1"],
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(mockPushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Exported Product Launches.zip",
        tone: "success",
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("hides Include content when CSV is selected and respects Default view scope", async () => {
    mockExportDatabase.mockResolvedValue({
      blob: new Blob(["Name\r\nAlpha\r\n"], { type: "text/csv" }),
      filename: "Product Launches.csv",
      recordCount: 1,
      skippedAttachments: 0,
    });

    await act(async () => {
      root.render(
        <ExportDatabaseDialog
          companyId="comp-1"
          database={{ id: "db-1", name: "Product Launches", path: "gtm/launches" }}
          open
          onOpenChange={vi.fn()}
          viewContext={{
            viewName: "Shipped",
            search: "alpha",
            filters: [{ field: "stage", operator: "eq", value: "shipped" }],
            sorts: [{ field: "title", direction: "asc" }],
            visibleColumnIds: ["col-1"],
            totalColumnCount: 3,
          }}
        />,
      );
    });

    const formatSelect = document.body.querySelector<HTMLSelectElement>("#export-db-format")!;
    const viewSelect = document.body.querySelector<HTMLSelectElement>("#export-db-view")!;

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(formatSelect, "csv");
      formatSelect.dispatchEvent(new Event("change", { bubbles: true }));
      valueSetter?.call(viewSelect, "all");
      viewSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(document.body.querySelector("#export-db-content")).toBeNull();

    const form = document.body.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(mockExportDatabase).toHaveBeenCalledWith(
      "comp-1",
      "db-1",
      {
        format: "csv",
        includeContent: "no_files",
        viewScope: "all",
        includeArchived: false,
      },
      expect.anything(),
    );
  });

  it("surfaces export failures inline without closing the dialog", async () => {
    mockExportDatabase.mockRejectedValue(new Error("Permission denied"));
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <ExportDatabaseDialog
          companyId="comp-1"
          database={{ id: "db-1", name: "Product Launches", path: "gtm/launches" }}
          open
          onOpenChange={onOpenChange}
        />,
      );
    });

    const form = document.body.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(document.body.textContent).toContain("Permission denied");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
