// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  RecordColumn,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { RecordMediaPreviewDialog } from "@/components/records/RecordMediaPreviewDialog";
import { RecordDocumentSection } from "@/components/records/RecordDocumentSection";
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
    onImageClick,
  }: {
    children: string;
    onImageClick?: (src: string) => void;
  }) => (
    <div>
      <span>{children}</span>
      <button
        type="button"
        aria-label="Open embedded markdown image"
        onClick={() => onImageClick?.("/api/assets/embedded-1/content")}
      >
        Embedded image
      </button>
    </div>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_ATTACHMENTS: RecordHydratedAttachment[] = [
  {
    id: "att-1",
    assetId: "11111111-1111-4111-8111-111111111101",
    columnId: "col-files",
    filename: "pr-artifacts-prompt-instructions.png",
    contentType: "image/png",
    byteSize: 731032,
    mediaKind: "image",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111101/content",
    createdAt: "2026-12-16T13:33:49.997Z",
  },
  {
    id: "att-2",
    assetId: "11111111-1111-4111-8111-111111111102",
    columnId: "col-files",
    filename: "pr-artifacts-tab-github.png",
    contentType: "image/png",
    byteSize: 708470,
    mediaKind: "image",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111102/content",
    createdAt: "2026-12-16T13:34:00.000Z",
  },
  {
    id: "att-3",
    assetId: "11111111-1111-4111-8111-111111111103",
    columnId: "col-files",
    filename: "walkthrough.mp4",
    contentType: "video/mp4",
    byteSize: 1_572_864,
    mediaKind: "video",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111103/content",
    createdAt: "2026-12-16T13:35:00.000Z",
  },
];

const FILES_COLUMN: RecordColumn = {
  id: "col-files",
  companyId: "company-1",
  databaseId: "db-1",
  key: "file",
  name: "File",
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

function buildFilesRecord(attachments: RecordHydratedAttachment[]): CompanyRecord {
  return {
    id: "rec-1",
    companyId: "company-1",
    databaseId: "db-1",
    recordKey: "screenshots",
    naturalKeyHash: null,
    documentId: null,
    title: "PR Artifacts Screenshots",
    properties: { file: attachments },
    rawValues: { "col-files": attachments.map((a) => a.assetId) },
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

describe("RecordMediaPreviewDialog gallery", () => {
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

  it("displays header metadata and navigates forward/back with buttons, keyboard, and thumbnails", async () => {
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={SAMPLE_ATTACHMENTS}
          initialIndex={1}
          open
          onOpenChange={vi.fn()}
          contextLabel="File"
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("pr-artifacts-tab-github.png");
    expect(dialog!.querySelector("[data-gallery-counter]")?.textContent).toBe("2 / 3");
    const metadataText = dialog!.querySelector("[data-gallery-metadata]")?.textContent ?? "";
    expect(metadataText).toContain("File");
    expect(metadataText).toContain("image/png");
    expect(metadataText).toContain("692 KB");

    const nextBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Next file"]');
    const prevBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Previous file"]');
    expect(nextBtn).not.toBeNull();
    expect(prevBtn).not.toBeNull();

    // Forward to item 3 (video)
    await act(async () => {
      nextBtn!.click();
    });
    expect(dialog!.textContent).toContain("walkthrough.mp4");
    expect(dialog!.querySelector("[data-gallery-counter]")?.textContent).toBe("3 / 3");
    expect(dialog!.querySelector('video[aria-label="Video player for walkthrough.mp4"]')).not.toBeNull();
    expect(dialog!.querySelector("[data-gallery-metadata]")?.textContent).toContain("video/mp4");

    // Wrap around forward to item 1
    await act(async () => {
      nextBtn!.click();
    });
    expect(dialog!.textContent).toContain("pr-artifacts-prompt-instructions.png");
    expect(dialog!.querySelector("[data-gallery-counter]")?.textContent).toBe("1 / 3");

    // Keyboard ArrowLeft wraps back to item 3
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(dialog!.textContent).toContain("walkthrough.mp4");
    expect(dialog!.querySelector("[data-gallery-counter]")?.textContent).toBe("3 / 3");

    // Keyboard ArrowRight wraps to item 1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(dialog!.textContent).toContain("pr-artifacts-prompt-instructions.png");
    expect(dialog!.querySelector("[data-gallery-counter]")?.textContent).toBe("1 / 3");

    // Thumbnail click jumps directly to item 2
    const thumb2 = dialog!.querySelector<HTMLButtonElement>(
      'button[aria-label="View pr-artifacts-tab-github.png"]',
    );
    expect(thumb2).not.toBeNull();
    await act(async () => {
      thumb2!.click();
    });
    expect(dialog!.textContent).toContain("pr-artifacts-tab-github.png");
    expect(thumb2!.getAttribute("aria-current")).toBe("true");
  });

  it("omits navigation controls and thumbnail strip for a single attachment", async () => {
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachment={SAMPLE_ATTACHMENTS[0]}
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(dialog.textContent).toContain("pr-artifacts-prompt-instructions.png");
    expect(dialog.querySelector("[data-gallery-counter]")).toBeNull();
    expect(dialog.querySelector('button[aria-label="Next file"]')).toBeNull();
    expect(dialog.querySelector('button[aria-label="Previous file"]')).toBeNull();
    expect(dialog.querySelector('[aria-label="Gallery files"]')).toBeNull();
  });

  it("opens the full gallery from RecordFilesCell at the clicked file index", async () => {
    const onRemove = vi.fn();
    const record = buildFilesRecord(SAMPLE_ATTACHMENTS);

    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={record}
          column={FILES_COLUMN}
          variant="detail"
          onRemoveAttachment={onRemove}
        />,
      );
    });

    const secondFileBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview pr-artifacts-tab-github.png"]',
    );
    expect(secondFileBtn).not.toBeNull();
    await act(async () => {
      secondFileBtn!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("2 / 3");
    expect(dialog.textContent).toContain("pr-artifacts-tab-github.png");

    // Clicking Previous navigates to the first file in the column
    const prevBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Previous file"]')!;
    await act(async () => {
      prevBtn.click();
    });
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("1 / 3");
    expect(dialog.textContent).toContain("pr-artifacts-prompt-instructions.png");

    // Removing the current item calls onRemove with the active gallery item
    const removeBtn = Array.from(dialog.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Remove",
    );
    expect(removeBtn).not.toBeUndefined();
    await act(async () => {
      removeBtn!.click();
    });
    expect(onRemove).toHaveBeenCalledWith(
      record,
      "file",
      SAMPLE_ATTACHMENTS[0]!.assetId,
    );
  });

  it("keeps the dialog open when removing one of multiple items and clamps the index when the list shrinks", async () => {
    const onOpenChange = vi.fn();
    const onRemove = vi.fn();

    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={SAMPLE_ATTACHMENTS}
          initialIndex={2}
          open
          onOpenChange={onOpenChange}
          onRemove={onRemove}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("3 / 3");

    const removeBtn = Array.from(dialog.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Remove",
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(onRemove).toHaveBeenCalledWith(SAMPLE_ATTACHMENTS[2]);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // Rerender with the last item removed -> active index clamps to 1 (2 / 2)
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={SAMPLE_ATTACHMENTS.slice(0, 2)}
          initialIndex={2}
          open
          onOpenChange={onOpenChange}
          onRemove={onRemove}
        />,
      );
    });
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("2 / 2");
    expect(dialog.textContent).toContain("pr-artifacts-tab-github.png");

    // Removing the final single item closes the dialog
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={[SAMPLE_ATTACHMENTS[0]!]}
          initialIndex={0}
          open
          onOpenChange={onOpenChange}
          onRemove={onRemove}
        />,
      );
    });
    const lastRemoveBtn = Array.from(dialog.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Remove",
    )!;
    await act(async () => {
      lastRemoveBtn.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("ignores ArrowLeft/ArrowRight shortcuts when focus is on a video element", async () => {
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={SAMPLE_ATTACHMENTS}
          initialIndex={2}
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    const video = dialog.querySelector<HTMLVideoElement>(
      'video[aria-label="Video player for walkthrough.mp4"]',
    )!;
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("3 / 3");

    await act(async () => {
      video.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("3 / 3");
  });

  it("uses a fixed safe-area-bounded dialog only for video and scales video proportionally", async () => {
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={SAMPLE_ATTACHMENTS}
          initialIndex={2}
          open
          onOpenChange={vi.fn()}
          contextLabel="File"
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    const video = dialog.querySelector<HTMLVideoElement>(
      'video[aria-label="Video player for walkthrough.mp4"]',
    )!;

    expect(dialog.className).toContain("h-(--record-media-dialog-video-h)");
    expect(dialog.className).toContain("overflow-hidden");
    expect(video.className.split(/\s+/)).not.toContain("w-full");
    expect(video.className).toContain("object-contain");

    // Navigating to an image switches back to the content-sized scrolling dialog without clipping the stage
    const nextBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Next file"]')!;
    await act(async () => {
      nextBtn.click();
    });
    const image = dialog.querySelector<HTMLImageElement>('img[alt="pr-artifacts-prompt-instructions.png"]')!;
    const imageFrame = image.parentElement!;
    const imageStage = imageFrame.parentElement!;
    expect(dialog.className).not.toContain("h-(--record-media-dialog-video-h)");
    expect(dialog.className).toContain("max-h-(--record-media-dialog-max-h)");
    expect(imageStage.className).toContain("shrink-0");
    expect(imageStage.className).not.toContain("overflow-hidden");
    expect(imageFrame.className).not.toContain("overflow-hidden");
  });

  it("keeps non-video attachments compact with a safe-area-bounded max height", async () => {
    const docAttachment: RecordHydratedAttachment = {
      id: "att-doc",
      assetId: "11111111-1111-4111-8111-111111111199",
      columnId: "col-files",
      filename: "report.pdf",
      contentType: "application/pdf",
      byteSize: 42000,
      mediaKind: "document",
      contentPath: "/api/assets/11111111-1111-4111-8111-111111111199/content",
      createdAt: "2026-12-16T13:35:00.000Z",
    };

    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachment={docAttachment}
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(dialog.className).not.toContain("h-(--record-media-dialog-video-h)");
    expect(dialog.className).toContain("max-h-(--record-media-dialog-max-h)");
  });

  it("uses one unified notes gallery in RecordDocumentSection excluding unrelated column files", async () => {
    const notesAttachments: RecordHydratedAttachment[] = [
      {
        id: "note-img-1",
        assetId: "embedded-1",
        columnId: null,
        filename: "embedded-diagram.png",
        contentType: "image/png",
        byteSize: 42000,
        mediaKind: "image",
        contentPath: "/api/assets/embedded-1/content",
        createdAt: "2026-12-16T13:00:00.000Z",
      },
      {
        id: "note-doc-2",
        assetId: "note-pdf-2",
        columnId: null,
        filename: "spec.pdf",
        contentType: "application/pdf",
        byteSize: 98000,
        mediaKind: "document",
        contentPath: "/api/assets/note-pdf-2/content",
        createdAt: "2026-12-16T13:01:00.000Z",
      },
      {
        id: "unrelated-col-3",
        assetId: "col-only-3",
        columnId: "col-files",
        filename: "unrelated-column-file.png",
        contentType: "image/png",
        byteSize: 55000,
        mediaKind: "image",
        contentPath: "/api/assets/col-only-3/content",
        createdAt: "2026-12-16T13:02:00.000Z",
      },
    ];

    await act(async () => {
      root!.render(
        <RecordDocumentSection
          companyId="company-1"
          recordTitle="Record"
          recordId="rec-1"
          body="See ![diagram](/api/assets/embedded-1/content)"
          document={null}
          attachments={notesAttachments}
        />,
      );
    });

    const embeddedBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open embedded markdown image"]',
    )!;
    await act(async () => {
      embeddedBtn.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("1 / 2");
    expect(dialog.querySelector("[data-gallery-metadata]")?.textContent).toContain("Attachments");
    expect(dialog.textContent).toContain("embedded-diagram.png");
    expect(dialog.querySelector('button[aria-label="View spec.pdf"]')).not.toBeNull();
    expect(
      dialog.querySelector('button[aria-label="View unrelated-column-file.png"]'),
    ).toBeNull();
  });
});
