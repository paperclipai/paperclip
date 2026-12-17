// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecordDetail } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { recordsApi } from "@/api/records";
import { ThemeProvider } from "@/context/ThemeContext";
import { MarkdownBody } from "./MarkdownBody";
import { RecordLinkPreviewCard } from "./MarkdownRecordLink";

const mockCompanyContext = {
  companies: [
    {
      id: "comp-1",
      name: "Paperclip",
      issuePrefix: "PAP",
      issueCounter: 100,
      status: "active" as const,
      description: null,
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      requireBoardApprovalForNewAgents: false,
      brandColor: null,
      logoAssetId: null,
      logoUrl: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ],
  selectedCompanyId: "comp-1",
  selectedCompany: {
    id: "comp-1",
    name: "Paperclip",
    issuePrefix: "PAP",
  },
};

vi.mock("@/context/CompanyContext", () => ({
  useOptionalCompany: () => mockCompanyContext,
  useCompany: () => mockCompanyContext,
}));

const sampleRecord: CompanyRecordDetail = {
  id: "rec-wave1-blog",
  companyId: "comp-1",
  databaseId: "db-deliverables",
  databasePath: "marketing/deliverables",
  title: "Wave 1 Launch Blog — Paperclip Records",
  properties: {
    status: "Review",
    channel: "Blog",
    wave: "Wave 1",
  },
  rawValues: {},
  recordKey: "wave1-launch-blog",
  naturalKeyHash: null,
  documentId: "doc-1",
  body: "# Paperclip Records\n\nTrack durable business objects alongside agent tasks with live hover previews.",
  document: null,
  externalRef: null,
  generation: 2,
  position: 1,
  linkedIssues: [],
  attachments: [
    {
      id: "att-1",
      assetId: "asset-1",
      columnId: null,
      filename: "hero-preview.png",
      contentType: "image/png",
      byteSize: 4096,
      mediaKind: "image",
      contentPath: "https://cdn.example.com/hero-preview.png",
      createdAt: "2026-12-16T00:00:00Z",
    },
  ],
  createdByUserId: null,
  createdByAgentId: null,
  updatedByUserId: null,
  updatedByAgentId: null,
  archivedAt: null,
  createdAt: "2026-12-15T10:00:00Z",
  updatedAt: "2026-12-16T12:00:00Z",
};

function makeCompanyContext() {
  return mockCompanyContext;
}

describe("MarkdownRecordLink and RecordLinkPreviewCard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("renders RecordLinkPreviewCard for loaded, loading, and unavailable (403/404) states", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <div>
            <div data-testid="loaded">
              <RecordLinkPreviewCard record={sampleRecord} />
            </div>
            <div data-testid="loading">
              <RecordLinkPreviewCard loading databasePath="marketing/deliverables" />
            </div>
            <div data-testid="unavailable">
              <RecordLinkPreviewCard unavailable databasePath="private/secrets" />
            </div>
          </div>,
        );
      });

      const loaded = host.querySelector('[data-testid="loaded"]')!;
      expect(loaded.textContent).toContain("marketing/deliverables");
      expect(loaded.textContent).toContain("Wave 1 Launch Blog — Paperclip Records");
      expect(loaded.textContent).toContain("Review");
      expect(loaded.textContent).toContain("Blog");
      expect(loaded.textContent).toContain("Track durable business objects");
      expect(loaded.querySelector('[data-record-preview-thumbnail="true"]')).not.toBeNull();

      const loading = host.querySelector('[data-testid="loading"]')!;
      expect(loading.textContent).toContain("Loading record");

      const unavailable = host.querySelector('[data-testid="unavailable"]')!;
      expect(unavailable.textContent).toContain("Record unavailable");
      expect(unavailable.textContent).not.toContain("private/secrets");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("fetches lazily on focus (never eagerly on mount) and opens a rich preview card", async () => {
    const getRecordSpy = vi
      .spyOn(recordsApi, "getRecord")
      .mockResolvedValue(sampleRecord);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <MemoryRouter initialEntries={["/PAP/issues/PAP-10529"]}>
                <MarkdownBody>
                  {"Review [Wave 1 Launch Blog](/PAP/records/item/rec-wave1-blog) before publishing."}
                </MarkdownBody>
              </MemoryRouter>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });

      const link = host.querySelector<HTMLAnchorElement>('a[data-record-link="true"]');
      expect(link).not.toBeNull();
      expect(link?.getAttribute("href")).toBe("/PAP/records/item/rec-wave1-blog");
      expect(getRecordSpy).not.toHaveBeenCalled();

      await act(async () => {
        link!.focus();
        await Promise.resolve();
      });

      expect(getRecordSpy).toHaveBeenCalledTimes(1);
      expect(getRecordSpy).toHaveBeenCalledWith("comp-1", "rec-wave1-blog");

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      const popup = document.body.querySelector(".link-preview-card");
      expect(popup).not.toBeNull();
      expect(popup?.textContent).toContain("Wave 1 Launch Blog — Paperclip Records");
      expect(popup?.textContent).toContain("marketing/deliverables");
      expect(popup?.textContent).toContain("Review");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("fails closed on 403/404 without leaking record metadata", async () => {
    vi.spyOn(recordsApi, "getRecord").mockRejectedValue(
      new ApiError("Forbidden", 403, { code: "record_database_permission_denied" }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <MemoryRouter initialEntries={["/PAP/issues/PAP-10529"]}>
                <MarkdownBody>
                  {"See [Restricted Record](/PAP/records/item/rec-secret)."}
                </MarkdownBody>
              </MemoryRouter>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });

      const link = host.querySelector<HTMLAnchorElement>('a[data-record-link="true"]');
      expect(link).not.toBeNull();

      await act(async () => {
        link!.focus();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      const popup = document.body.querySelector(".link-preview-card");
      expect(popup).not.toBeNull();
      expect(popup?.textContent).toContain("Record unavailable");
      expect(popup?.textContent).not.toContain("record_database_permission_denied");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
