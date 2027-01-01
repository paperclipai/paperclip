// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  RecordColumn,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { stripArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import { RecordDocumentSection } from "@/components/records/RecordDocumentSection";
import { RecordMediaPreviewDialog } from "@/components/records/RecordMediaPreviewDialog";
import { RecordFilesCell } from "@/components/records/RecordTableView";

vi.mock("@/hooks/useDocumentLinks", () => ({
  useDocumentLinks: () => ({ openHref: vi.fn(), resolveHref: (href: string) => href }),
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value }: { value: string }) => <div>{value}</div>,
}));

vi.mock("@/components/records/RecordNotesEditor", () => ({
  RecordNotesEditor: ({ fallback }: { fallback: import("react").ReactNode }) => fallback,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({
    children,
    resolveImageSrc,
    renderUnresolvedImage,
    onImageClick,
  }: {
    children: string;
    resolveImageSrc?: (src: string) => string | null;
    renderUnresolvedImage?: (info: { src: string; alt: string; title?: string }) => React.ReactNode | null;
    onImageClick?: (src: string) => void;
  }) => {
    const matches = Array.from(children.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g));
    return (
      <div data-testid="mock-markdown-body">
        {matches.map((match, idx) => {
          const alt = match[1] ?? "";
          const rawSrc = match[2] ?? "";
          const resolved = resolveImageSrc ? resolveImageSrc(rawSrc) : null;
          if (resolved === null && rawSrc && renderUnresolvedImage) {
            const fallback = renderUnresolvedImage({ src: rawSrc, alt });
            if (fallback !== null) {
              return <div key={`${rawSrc}-${idx}`}>{fallback}</div>;
            }
          }
          const finalSrc = resolved ?? rawSrc;
          return (
            <img
              key={`${rawSrc}-${idx}`}
              src={finalSrc}
              alt={alt}
              data-markdown-image="true"
              onClick={() => onImageClick?.(finalSrc)}
            />
          );
        })}
      </div>
    );
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOCAL_IMG_1: RecordHydratedAttachment = {
  id: "att-1",
  assetId: "asset-1",
  columnId: "col-files",
  filename: "hero-banner.png",
  contentType: "image/png",
  byteSize: 512_000,
  mediaKind: "image",
  contentPath: "/api/assets/asset-1/content",
  createdAt: "2026-12-16T00:00:00.000Z",
};

const LOCAL_IMG_2: RecordHydratedAttachment = {
  id: "att-2",
  assetId: "asset-2",
  columnId: "col-files",
  filename: "detail-shot.png",
  contentType: "image/png",
  byteSize: 420_000,
  mediaKind: "image",
  contentPath: "/api/attachments/asset-2/content",
  createdAt: "2026-12-16T00:01:00.000Z",
};

const EXTERNAL_IMG: RecordHydratedAttachment = {
  id: "att-ext",
  assetId: "asset-ext",
  columnId: "col-files",
  filename: "external-preview.png",
  contentType: "image/png",
  byteSize: 120_000,
  mediaKind: "image",
  contentPath: "https://cdn.example.com/images/external-preview.png",
  createdAt: "2026-12-16T00:02:00.000Z",
};

const FILES_COLUMN: RecordColumn = {
  id: "col-files",
  companyId: "company-1",
  databaseId: "db-1",
  key: "files",
  name: "Files",
  kind: "files",
  description: null,
  required: false,
  position: 0,
  config: { multiple: true },
  relationTargetDatabaseId: null,
  relationTargetDatabasePath: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
};

const STATUS_COLUMN: RecordColumn = {
  id: "col-status",
  companyId: "company-1",
  databaseId: "db-1",
  key: "status",
  name: "Status",
  kind: "status",
  description: null,
  required: false,
  position: 1,
  config: {
    options: [{ id: "opt-open", key: "open", label: "Open" }],
  },
  relationTargetDatabaseId: null,
  relationTargetDatabasePath: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
};

function buildRecord(attachments: RecordHydratedAttachment[]): CompanyRecord {
  return {
    id: "rec-1",
    companyId: "company-1",
    databaseId: "db-1",
    recordKey: "launch-assets",
    naturalKeyHash: null,
    documentId: null,
    title: "Launch Assets",
    properties: { files: attachments, status: "open" },
    rawValues: {
      "col-files": attachments.map((a) => a.assetId),
      "col-status": "open",
    },
    attachmentsByColumnId: { "col-files": attachments },
    externalRef: null,
    generation: 1,
    position: 0,
    createdByUserId: "user-1",
    createdByAgentId: null,
    updatedByUserId: "user-1",
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

describe("Records image thumbnail sizing", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it("uses ?size=96 for RecordFilesCell detail thumbnails and leaves external URLs unresized", async () => {
    const record = buildRecord([LOCAL_IMG_1, EXTERNAL_IMG]);

    await act(async () => {
      root!.render(
        <RecordFilesCell record={record} column={FILES_COLUMN} variant="detail" />,
      );
    });

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=96");
    expect(imgs[0]?.getAttribute("loading")).toBe("lazy");
    expect(imgs[0]?.getAttribute("decoding")).toBe("async");
    expect(imgs[1]?.getAttribute("src")).toBe(EXTERNAL_IMG.contentPath);
  });

  it("uses ?size=32 for RecordFilesCell table cell inline icons", async () => {
    const record = buildRecord([LOCAL_IMG_1, LOCAL_IMG_2]);

    await act(async () => {
      root!.render(<RecordFilesCell record={record} column={FILES_COLUMN} />);
    });

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=32");
    expect(imgs[0]?.getAttribute("loading")).toBe("lazy");
    expect(imgs[0]?.getAttribute("decoding")).toBe("async");
    expect(imgs[1]?.getAttribute("src")).toBe("/api/attachments/asset-2/content?size=32");
  });

  it("uses ?size=512 for board card cover images and ?size=32 for board card chip icons", async () => {
    const record = buildRecord([LOCAL_IMG_1, LOCAL_IMG_2]);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[record]}
            columns={[FILES_COLUMN]}
            allColumns={[FILES_COLUMN, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{ cardPreview: "files" }}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    const coverImg = container.querySelector<HTMLImageElement>('img[alt="hero-banner.png"]');
    expect(coverImg).not.toBeNull();
    expect(coverImg?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=512");
    expect(coverImg?.getAttribute("loading")).toBe("lazy");
    expect(coverImg?.getAttribute("decoding")).toBe("async");

    // Cover image is not duplicated as an inline filename chip; remaining image still renders a ?size=32 chip
    const chipImgs = Array.from(container.querySelectorAll<HTMLImageElement>('img[alt=""]'));
    expect(chipImgs).toHaveLength(1);
    expect(chipImgs[0]?.getAttribute("src")).toBe("/api/attachments/asset-2/content?size=32");
    expect(chipImgs[0]?.getAttribute("loading")).toBe("lazy");
    expect(chipImgs[0]?.getAttribute("decoding")).toBe("async");
  });

  it("defaults board cards to large top cover image when cardPreview is omitted on image columns without duplicating a single image filename pill", async () => {
    const thumbnailCol: RecordColumn = {
      ...FILES_COLUMN,
      id: "col-thumb",
      key: "thumbnail",
      name: "Thumbnail",
      config: { accept: "images", multiple: false },
    };
    const thumbImg: RecordHydratedAttachment = {
      ...LOCAL_IMG_1,
      columnId: "col-thumb",
      filename: "UlzNMgPqhmM.jpg",
    };
    const record: CompanyRecord = {
      ...buildRecord([thumbImg]),
      properties: { thumbnail: [thumbImg], status: "open" },
      rawValues: { "col-thumb": [thumbImg.assetId], "col-status": "open" },
      attachmentsByColumnId: { "col-thumb": [thumbImg] },
    };

    // Case 1: Default board view (thumbnail column not in visibleColumns, viewSettings empty)
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[record]}
            columns={[]}
            allColumns={[thumbnailCol, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{}}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    const defaultCoverImg = container.querySelector<HTMLImageElement>('img[alt="UlzNMgPqhmM.jpg"]');
    expect(defaultCoverImg).not.toBeNull();
    expect(defaultCoverImg?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=512");
    expect(container.textContent).not.toContain("UlzNMgPqhmM.jpg");

    // Case 2: User turns on Thumbnail in visibleColumns; still renders large cover and suppresses redundant filename pill
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[record]}
            columns={[thumbnailCol]}
            allColumns={[thumbnailCol, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{}}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    expect(container.querySelector<HTMLImageElement>('img[alt="UlzNMgPqhmM.jpg"]')).not.toBeNull();
    expect(container.querySelectorAll('img[alt=""]')).toHaveLength(0);
    expect(container.textContent).not.toContain("UlzNMgPqhmM.jpg");

    // Case 3: Explicit cardPreview: "none" hides top cover and shows inline chip when column is visible
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[record]}
            columns={[thumbnailCol]}
            allColumns={[thumbnailCol, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{ cardPreview: "none" }}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    expect(container.querySelector<HTMLImageElement>('img[alt="UlzNMgPqhmM.jpg"]')).toBeNull();
    const noneChipImgs = Array.from(container.querySelectorAll<HTMLImageElement>('img[alt=""]'));
    expect(noneChipImgs).toHaveLength(1);
    expect(noneChipImgs[0]?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=32");
    expect(container.textContent).toContain("UlzNMgPqhmM.jpg");

    // Case 4: Explicit cardPreview: "document" shows document snippet instead of cover image
    const docRecord: CompanyRecord = {
      ...record,
      hasBody: true,
      body: "# Script outline\nIntro hook and demo walkthrough",
    };
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[docRecord]}
            columns={[]}
            allColumns={[thumbnailCol, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{ cardPreview: "document" }}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    expect(container.querySelector<HTMLImageElement>('img[alt="UlzNMgPqhmM.jpg"]')).toBeNull();
    expect(container.textContent).toContain("Intro hook and demo walkthrough");
  });

  it("defaults board card cover preview for general files columns containing images, but not for documents-only columns", async () => {
    const imgRecord = buildRecord([LOCAL_IMG_1]);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[imgRecord]}
            columns={[FILES_COLUMN]}
            allColumns={[FILES_COLUMN, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{}}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    expect(container.querySelector<HTMLImageElement>('img[alt="hero-banner.png"]')).not.toBeNull();
    expect(container.textContent).not.toContain("hero-banner.png");

    // Documents-only files column with PDFs should stay cardPreview: "none" by default
    const docsCol: RecordColumn = {
      ...FILES_COLUMN,
      id: "col-docs",
      key: "docs",
      name: "Docs",
      config: { accept: "documents", multiple: true },
    };
    const pdfAtt: RecordHydratedAttachment = {
      id: "att-pdf",
      assetId: "asset-pdf",
      columnId: "col-docs",
      filename: "contract.pdf",
      contentType: "application/pdf",
      byteSize: 98_000,
      mediaKind: "document",
      contentPath: "/api/assets/asset-pdf/content",
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    const pdfRecord: CompanyRecord = {
      ...buildRecord([pdfAtt]),
      properties: { docs: [pdfAtt], status: "open" },
      rawValues: { "col-docs": [pdfAtt.assetId], "col-status": "open" },
      attachmentsByColumnId: { "col-docs": [pdfAtt] },
    };

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={[pdfRecord]}
            columns={[]}
            allColumns={[docsCol, STATUS_COLUMN]}
            groupByColumn={STATUS_COLUMN}
            viewSettings={{}}
            onOpenRecord={vi.fn()}
            onMoveRecord={vi.fn()}
          />
        </MemoryRouter>,
      );
    });

    expect(container.textContent).not.toContain("contract.pdf");
  });

  it("bounds attachment reads linearly on a large board with general files columns and skips rescanning on unchanged rerenders", async () => {
    const RECORD_COUNT = 300;
    const generalFilesColA: RecordColumn = {
      ...FILES_COLUMN,
      id: "col-files-a",
      key: "files_a",
      name: "Files A",
      config: { multiple: true },
    };
    const generalFilesColB: RecordColumn = {
      ...FILES_COLUMN,
      id: "col-files-b",
      key: "files_b",
      name: "Files B",
      config: { multiple: true },
    };
    const docAttA: RecordHydratedAttachment = {
      id: "att-doc-a",
      assetId: "asset-doc-a",
      columnId: generalFilesColA.id,
      filename: "spec.pdf",
      contentType: "application/pdf",
      byteSize: 42_000,
      mediaKind: "document",
      contentPath: "/api/assets/asset-doc-a/content",
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    const docAttB: RecordHydratedAttachment = {
      id: "att-doc-b",
      assetId: "asset-doc-b",
      columnId: generalFilesColB.id,
      filename: "notes.pdf",
      contentType: "application/pdf",
      byteSize: 28_000,
      mediaKind: "document",
      contentPath: "/api/assets/asset-doc-b/content",
      createdAt: "2026-12-16T00:00:00.000Z",
    };

    // Strict linear budget: at most 1 read per (record x general files column) for the full no-image scan.
    const MAX_ATTACHMENT_READS = RECORD_COUNT * 2;
    let attachmentReads = 0;

    const buildMeteredRecords = (): CompanyRecord[] =>
      Array.from({ length: RECORD_COUNT }, (_, idx) => {
        const backingAttachments: Record<string, RecordHydratedAttachment[]> = {
          [generalFilesColA.id]: [docAttA],
          [generalFilesColB.id]: [docAttB],
        };
        const record: CompanyRecord = {
          ...buildRecord([]),
          id: `rec-${idx}`,
          recordKey: `record-${idx}`,
          title: `Record ${idx}`,
          properties: { status: "open" },
          rawValues: { "col-status": "open" },
          position: idx,
        };
        Object.defineProperty(record, "attachmentsByColumnId", {
          enumerable: true,
          configurable: true,
          get() {
            attachmentReads += 1;
            if (attachmentReads > MAX_ATTACHMENT_READS) {
              throw new Error(
                `Attachment read budget exceeded: ${attachmentReads} > ${MAX_ATTACHMENT_READS}`,
              );
            }
            return backingAttachments;
          },
        });
        return record;
      });

    const records = buildMeteredRecords();
    const visibleCols: RecordColumn[] = [];
    const allCols: RecordColumn[] = [generalFilesColA, generalFilesColB, STATUS_COLUMN];
    const emptySettings = {};
    const onOpenRecord = vi.fn();
    const onMoveRecord = vi.fn();

    // 1. Full scan with no images: reads each (record, general files column) once and resolves cardPreview: "none"
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={records}
            columns={visibleCols}
            allColumns={allCols}
            groupByColumn={STATUS_COLUMN}
            viewSettings={emptySettings}
            loadingMore={false}
            onOpenRecord={onOpenRecord}
            onMoveRecord={onMoveRecord}
          />
        </MemoryRouter>,
      );
    });

    expect(attachmentReads).toBe(RECORD_COUNT * 2);
    expect(container.querySelectorAll("img")).toHaveLength(0);

    // 2. Rerendering with unchanged records/columns/viewSettings must hit useMemo and perform 0 additional reads
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={records}
            columns={visibleCols}
            allColumns={allCols}
            groupByColumn={STATUS_COLUMN}
            viewSettings={emptySettings}
            loadingMore={true}
            onOpenRecord={onOpenRecord}
            onMoveRecord={onMoveRecord}
          />
        </MemoryRouter>,
      );
    });

    expect(attachmentReads).toBe(RECORD_COUNT * 2);

    // 3. Explicit cardPreview skips the default-preview scan entirely (0 attachment reads)
    attachmentReads = 0;
    const explicitNoneSettings = { cardPreview: "none" as const };
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <RecordBoardView
            records={records}
            columns={visibleCols}
            allColumns={allCols}
            groupByColumn={STATUS_COLUMN}
            viewSettings={explicitNoneSettings}
            loadingMore={true}
            onOpenRecord={onOpenRecord}
            onMoveRecord={onMoveRecord}
          />
        </MemoryRouter>,
      );
    });

    expect(attachmentReads).toBe(0);
  });

  it("uses ?size=512 for RecordDocumentSection inline & markdown images while keeping downloads and lightbox full-res", async () => {
    const embeddedAtt: RecordHydratedAttachment = {
      ...LOCAL_IMG_1,
      id: "note-1",
      assetId: "embedded-1",
      columnId: null,
      filename: "embedded-chart.png",
      contentPath: "/api/assets/embedded-1/content",
    };
    const attachedAtt: RecordHydratedAttachment = {
      ...LOCAL_IMG_2,
      id: "note-2",
      assetId: "attached-2",
      columnId: null,
      filename: "attached-mockup.png",
      contentPath: "/api/assets/attached-2/content",
    };

    await act(async () => {
      root!.render(
        <RecordDocumentSection
          companyId="company-1"
          recordTitle="Record"
          recordId="rec-1"
          body={
            "![chart](/api/assets/embedded-1/content)\n\n" +
            "![ext](https://cdn.example.com/photo.png)\n\n" +
            "![untracked](/api/assets/untracked-9/content)"
          }
          document={null}
          attachments={[embeddedAtt, attachedAtt]}
        />,
      );
    });

    // Inline markdown images resolve to ?size=512 for local assets, unchanged for external URLs
    const mdChart = container.querySelector<HTMLImageElement>('img[alt="chart"]');
    expect(mdChart?.getAttribute("src")).toBe("/api/assets/embedded-1/content?size=512");

    const mdExt = container.querySelector<HTMLImageElement>('img[alt="ext"]');
    expect(mdExt?.getAttribute("src")).toBe("https://cdn.example.com/photo.png");

    // Inline attached image figure below prose uses ?size=512 + lazy/async
    const inlineFigureImg = container.querySelector<HTMLImageElement>(
      'img[alt="attached-mockup.png"]',
    );
    expect(inlineFigureImg?.getAttribute("src")).toBe("/api/assets/attached-2/content?size=512");
    expect(inlineFigureImg?.getAttribute("loading")).toBe("lazy");
    expect(inlineFigureImg?.getAttribute("decoding")).toBe("async");

    // Download link for inline attached image remains unresized
    const downloadLink = container.querySelector<HTMLAnchorElement>(
      'a[aria-label="Download attached-mockup.png"]',
    );
    expect(downloadLink?.getAttribute("href")).toBe("/api/assets/attached-2/content");

    // Clicking the sized markdown image STILL matches the original attachment & opens full-res lightbox
    await act(async () => {
      mdChart!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector("[data-gallery-counter]")?.textContent).toBe("1 / 2");
    expect(dialog!.textContent).toContain("embedded-chart.png");
    const mainLightboxImg = dialog!.querySelector<HTMLImageElement>(
      'img[alt="embedded-chart.png"]',
    );
    expect(mainLightboxImg?.getAttribute("src")).toBe("/api/assets/embedded-1/content");

    // Close dialog and click untracked local markdown image -> fallback opens unresized full-res URL
    const closeBtn = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Close",
    );
    await act(async () => {
      closeBtn!.click();
    });

    const mdUntracked = container.querySelector<HTMLImageElement>('img[alt="untracked"]');
    expect(mdUntracked?.getAttribute("src")).toBe("/api/assets/untracked-9/content?size=512");
    await act(async () => {
      mdUntracked!.click();
    });

    const untrackedDialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]');
    expect(untrackedDialog).not.toBeNull();
    const untrackedMainImg = untrackedDialog!.querySelector<HTMLImageElement>("img");
    expect(untrackedMainImg?.getAttribute("src")).toBe("/api/assets/untracked-9/content");
  });

  it("resolves relative markdown image paths from direct and 1-hop related attachments and renders an inert placeholder for unresolved paths", async () => {
    const relatedShot: RecordHydratedAttachment = {
      id: "att-rel-1",
      assetId: "rel-asset-1",
      columnId: "col-file",
      filename: "01-w2-interactive-question-card.png",
      contentType: "image/png",
      byteSize: 210_000,
      mediaKind: "image",
      contentPath: "/api/assets/rel-asset-1/content",
      createdAt: "2026-12-16T00:05:00.000Z",
    };

    const body = [
      "![Direct hero](./screenshots/light/hero-banner.png)",
      "![Related card](./screenshots/light/slack/01-w2-interactive-question-card.png)",
      "![Missing shot](./screenshots/light/missing.png)",
      "![Traversal attempt](../../../api/companies/secret.png)",
    ].join("\n\n");

    await act(async () => {
      root!.render(
        <RecordDocumentSection
          companyId="company-1"
          recordTitle="Record"
          recordId="rec-1"
          body={body}
          document={null}
          attachments={[LOCAL_IMG_1]}
          relatedImageCandidates={[
            {
              attachment: relatedShot,
              tier: 2,
              contextText: "Wave 2 Tutorial Workflow Screenshots",
            },
          ]}
          readOnly
        />,
      );
    });

    const renderedImgs = Array.from(
      container.querySelectorAll<HTMLImageElement>('img[data-markdown-image="true"]'),
    );
    expect(renderedImgs).toHaveLength(2);
    expect(renderedImgs[0]?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=512");
    expect(renderedImgs[1]?.getAttribute("src")).toBe("/api/assets/rel-asset-1/content?size=512");

    // Unresolved relative and traversal paths never render <img> tags.
    const placeholders = Array.from(
      container.querySelectorAll<HTMLElement>('[data-unresolved-markdown-image="true"]'),
    );
    expect(placeholders).toHaveLength(2);
    expect(placeholders[0]?.getAttribute("data-unresolved-markdown-image-src")).toBe(
      "./screenshots/light/missing.png",
    );
    expect(placeholders[1]?.getAttribute("data-unresolved-markdown-image-src")).toBe(
      "../../../api/companies/secret.png",
    );

    // Clicking a resolved Tier 2 image opens the lightbox with full-res URL and real attachment filename.
    await act(async () => {
      renderedImgs[1]!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("01-w2-interactive-question-card.png");
    const mainLightboxImg = dialog!.querySelector<HTMLImageElement>(
      'img[alt="01-w2-interactive-question-card.png"]',
    );
    expect(mainLightboxImg?.getAttribute("src")).toBe("/api/assets/rel-asset-1/content");
  });

  it("does not duplicate a page-level image attachment in the attachment gallery when already resolved via a relative markdown path", async () => {
    const pageHero: RecordHydratedAttachment = {
      ...LOCAL_IMG_1,
      id: "att-page-hero",
      assetId: "page-hero-1",
      columnId: null,
      filename: "hero-banner.png",
      contentPath: "/api/assets/page-hero-1/content",
    };

    await act(async () => {
      root!.render(
        <RecordDocumentSection
          companyId="company-1"
          recordTitle="Record"
          recordId="rec-1"
          body="![Direct hero](./screenshots/light/hero-banner.png)"
          document={null}
          attachments={[pageHero]}
          readOnly
        />,
      );
    });

    const mdImg = container.querySelector<HTMLImageElement>('img[data-markdown-image="true"]');
    expect(mdImg?.getAttribute("src")).toBe("/api/assets/page-hero-1/content?size=512");
    expect(container.querySelector('[aria-label="Attached media and files"]')).toBeNull();
  });

  it("uses ?size=128 for RecordMediaPreviewDialog filmstrip thumbnails while keeping main stage and links full-res", async () => {
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={[LOCAL_IMG_1, LOCAL_IMG_2, EXTERNAL_IMG]}
          initialIndex={0}
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();

    // Main stage lightbox image is full-res (unresized)
    const mainImg = dialog!.querySelector<HTMLImageElement>('img[alt="hero-banner.png"]');
    expect(mainImg?.getAttribute("src")).toBe("/api/assets/asset-1/content");

    // Filmstrip thumbnails use ?size=128 for local URLs and keep external URLs unchanged
    const strip = dialog!.querySelector('[aria-label="Gallery files"]');
    expect(strip).not.toBeNull();
    const stripImgs = Array.from(strip!.querySelectorAll("img"));
    expect(stripImgs).toHaveLength(3);
    expect(stripImgs[0]?.getAttribute("src")).toBe("/api/assets/asset-1/content?size=128");
    expect(stripImgs[0]?.getAttribute("loading")).toBe("lazy");
    expect(stripImgs[0]?.getAttribute("decoding")).toBe("async");
    expect(stripImgs[1]?.getAttribute("src")).toBe("/api/attachments/asset-2/content?size=128");
    expect(stripImgs[2]?.getAttribute("src")).toBe(EXTERNAL_IMG.contentPath);

    // Open and Download links remain full-res (unresized)
    const links = Array.from(dialog!.querySelectorAll<HTMLAnchorElement>("a"));
    const openLink = links.find((a) => a.textContent?.includes("Open"));
    const downloadLink = links.find((a) => a.textContent?.includes("Download"));
    expect(openLink?.getAttribute("href")).toBe("/api/assets/asset-1/content");
    expect(downloadLink?.getAttribute("href")).toBe("/api/assets/asset-1/content");
  });

  it("stripArtifactThumbnailSize removes only ?size= on local content paths while preserving params, hashes, and external URLs", () => {
    expect(stripArtifactThumbnailSize("/api/assets/a1/content?size=512")).toBe(
      "/api/assets/a1/content",
    );
    expect(stripArtifactThumbnailSize("/api/attachments/a2/content?size=128#frag")).toBe(
      "/api/attachments/a2/content#frag",
    );
    expect(stripArtifactThumbnailSize("/api/assets/a1/content?foo=1&size=96&bar=2#top")).toBe(
      "/api/assets/a1/content?foo=1&bar=2#top",
    );
    expect(stripArtifactThumbnailSize("/api/assets/a1/content?download=1")).toBe(
      "/api/assets/a1/content?download=1",
    );
    expect(stripArtifactThumbnailSize("https://cdn.example.com/photo.png?size=large")).toBe(
      "https://cdn.example.com/photo.png?size=large",
    );
    expect(stripArtifactThumbnailSize("/api/files/photo.png?size=64")).toBe(
      "/api/files/photo.png?size=64",
    );
  });
});
