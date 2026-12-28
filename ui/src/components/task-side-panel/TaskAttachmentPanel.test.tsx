// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueAttachment, WorkspaceFileContent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { FileContentViewer } from "@/components/FileViewerSheet";
import {
  HTML_PREVIEW_MAX_BYTES,
  RAW_SOURCE_DISABLED_TITLE,
  TEXT_PREVIEW_MAX_BYTES,
} from "@/lib/text-preview";
import { TaskAttachmentPanel, TextAttachmentPreview } from "./TaskAttachmentPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

function makeAttachment(overrides: Partial<IssueAttachment> = {}): IssueAttachment {
  return {
    id: "att-1",
    companyId: "company-1",
    issueId: "issue-1",
    issueCommentId: null,
    assetId: "asset-1",
    provider: "local_disk",
    objectKey: "company-1/att-1",
    contentType: "text/html",
    byteSize: 1024,
    sha256: "abc",
    originalFilename: "viewer.html",
    createdByAgentId: null,
    createdByUserId: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    contentPath: "/api/attachments/att-1/content",
    ...overrides,
  };
}

function makeHtmlResponse(body: string) {
  const bytes = new TextEncoder().encode(body);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/html" } },
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("HTML preview size limits and raw-source guard", () => {
  it("allows toggling to raw view for small HTML files", async () => {
    await act(async () => {
      root.render(
        <TextAttachmentPreview
          title="small.html"
          text="<h1>Hello</h1>"
          byteSize={14}
          markdown={false}
          html
          downloadUrl="/api/attachments/att-1/content?download=1"
        />,
      );
    });

    expect(container.querySelector("iframe")).not.toBeNull();
    const rawButton = container.querySelector<HTMLButtonElement>('button[aria-label="Raw"]');
    expect(rawButton?.disabled).toBe(false);

    await act(async () => {
      rawButton?.click();
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe("<h1>Hello</h1>");
  });

  it("disables raw view and stays rendered for HTML files over 512 KiB", async () => {
    await act(async () => {
      root.render(
        <TextAttachmentPreview
          title="viewer.html"
          text="<h1>Large HTML</h1>"
          byteSize={4_454_710}
          markdown={false}
          html
          downloadUrl="/api/attachments/att-1/content?download=1"
        />,
      );
    });

    expect(container.querySelector("iframe")).not.toBeNull();
    const rawButton = container.querySelector<HTMLButtonElement>('button[aria-label="Raw"]');
    expect(rawButton?.disabled).toBe(true);
    expect(rawButton?.title).toBe(RAW_SOURCE_DISABLED_TITLE);
    expect(container.querySelector("pre")).toBeNull();
  });

  it("previews HTML attachments between 512 KiB and 10 MiB while keeping raw view disabled", async () => {
    const largeHtml = `<h1>Gallery</h1><!-- ${"x".repeat(TEXT_PREVIEW_MAX_BYTES + 128)} -->`;
    vi.spyOn(issuesApi, "listAttachments").mockResolvedValue([
      makeAttachment({ byteSize: largeHtml.length }),
    ]);
    const fetchMock = vi.fn(async () => makeHtmlResponse(largeHtml));
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskAttachmentPanel issueId="issue-1" attachmentId="att-1" />
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    const rawButton = container.querySelector<HTMLButtonElement>('button[aria-label="Raw"]');
    expect(rawButton?.disabled).toBe(true);
  });

  it("keeps plain-text attachments capped at 512 KiB and HTML attachments capped at 10 MiB", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(issuesApi, "listAttachments").mockResolvedValue([
      makeAttachment({
        id: "att-text",
        originalFilename: "notes.txt",
        contentType: "text/plain",
        byteSize: TEXT_PREVIEW_MAX_BYTES + 1,
      }),
      makeAttachment({
        id: "att-huge-html",
        originalFilename: "huge.html",
        contentType: "text/html",
        byteSize: HTML_PREVIEW_MAX_BYTES + 1,
      }),
    ]);

    for (const attachmentId of ["att-text", "att-huge-html"]) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TaskAttachmentPanel issueId="issue-1" attachmentId={attachmentId} />
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(container.textContent).toContain("This file is too large or is not supported for text preview.");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prioritizes HTML over CSV when an .html attachment has contentType text/csv", async () => {
    const htmlWithCsvMime = `<h1>Report</h1><!-- ${"x".repeat(TEXT_PREVIEW_MAX_BYTES + 128)} -->`;
    vi.spyOn(issuesApi, "listAttachments").mockResolvedValue([
      makeAttachment({
        originalFilename: "report.html",
        contentType: "text/csv",
        byteSize: htmlWithCsvMime.length,
      }),
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => makeHtmlResponse(htmlWithCsvMime)));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TaskAttachmentPanel issueId="issue-1" attachmentId="att-1" />
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    expect(container.querySelector("iframe")).not.toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Raw"]')?.disabled).toBe(true);
  });

  it("keeps FileContentViewer on rendered HTML when byteSize exceeds 512 KiB and announces load", async () => {
    const onLoaded = vi.fn();
    const content: WorkspaceFileContent = {
      resource: {
        kind: "file",
        provider: "local_disk",
        title: "viewer.html",
        displayPath: "viewer.html",
        workspaceLabel: "Workspace",
        workspaceKind: "project_workspace",
        workspaceId: "ws-1",
        projectId: "proj-1",
        projectName: "Project",
        contentType: "text/html",
        byteSize: 4_454_710,
        previewKind: "text",
        denialReason: null,
        capabilities: { preview: true, download: true, listChildren: false },
      },
      content: {
        encoding: "utf8",
        data: "<h1>Large Workspace HTML</h1>",
      },
    };

    await act(async () => {
      root.render(
        <FileContentViewer
          content={content}
          highlightedLine={null}
          previewMode="raw"
          onLoaded={onLoaded}
        />,
      );
    });

    expect(container.querySelector("iframe")).not.toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    expect(onLoaded).toHaveBeenCalledWith("HTML preview loaded.");
  });
});
