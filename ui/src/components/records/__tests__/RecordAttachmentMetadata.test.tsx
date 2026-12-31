// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  RecordColumn,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { RecordFilesCell } from "../RecordTableView";
import { RecordMediaPreviewDialog } from "../RecordMediaPreviewDialog";
import { getFirstRecordPreviewAttachment } from "../record-utils";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SOURCE_FILES_COL: RecordColumn = {
  id: "col-source-files",
  companyId: "co-1",
  databaseId: "db-1",
  key: "source_files",
  name: "Source Files",
  description: null,
  kind: "files",
  config: { multiple: true, accept: "all" },
  required: false,
  position: 5,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
};

const PRIMARY_FILE_COL: RecordColumn = {
  ...SOURCE_FILES_COL,
  id: "col-file",
  key: "file",
  name: "File",
  position: 1,
};

const VOICEOVER_ATTACHMENT: RecordHydratedAttachment = {
  id: "att-vo-1",
  assetId: "asset-vo-1",
  columnId: SOURCE_FILES_COL.id,
  filename: "Unified Agent Workflows.wav",
  contentType: "audio/wav",
  byteSize: 2_400_000,
  mediaKind: "audio",
  contentPath: "/api/assets/asset-vo-1/content",
  metadata: {
    role: "voiceover",
    label: "Launch VO Take 2",
    notes: "Mastered 48kHz narration",
    durationSec: 94,
  },
  createdAt: "2026-04-01T00:00:00.000Z",
};

const HERO_VIDEO_ATTACHMENT: RecordHydratedAttachment = {
  id: "att-vid-1",
  assetId: "asset-vid-1",
  columnId: PRIMARY_FILE_COL.id,
  filename: "launch-video.mp4",
  contentType: "video/mp4",
  byteSize: 12_000_000,
  mediaKind: "video",
  contentPath: "/api/assets/asset-vid-1/content",
  metadata: { role: "deliverable" },
  createdAt: "2026-04-01T00:00:00.000Z",
};

const RECORD: CompanyRecord = {
  id: "rec-1",
  companyId: "co-1",
  databaseId: "db-1",
  databasePath: "marketing/assets",
  title: "Databases Launch Video",
  properties: {
    file: [HERO_VIDEO_ATTACHMENT],
    source_files: [VOICEOVER_ATTACHMENT],
  },
  rawValues: {
    [PRIMARY_FILE_COL.id]: [HERO_VIDEO_ATTACHMENT.assetId],
    [SOURCE_FILES_COL.id]: [VOICEOVER_ATTACHMENT.assetId],
  },
  attachmentsByColumnId: {
    [PRIMARY_FILE_COL.id]: [HERO_VIDEO_ATTACHMENT],
    [SOURCE_FILES_COL.id]: [VOICEOVER_ATTACHMENT],
  },
  attachments: [HERO_VIDEO_ATTACHMENT, VOICEOVER_ATTACHMENT],
  recordKey: null,
  naturalKeyHash: null,
  documentId: null,
  externalRef: null,
  generation: 1,
  position: 0,
  createdByUserId: null,
  createdByAgentId: null,
  updatedByUserId: null,
  updatedByAgentId: null,
  archivedAt: null,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
};

describe("Record per-file metadata UI & board preview priority", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container.remove();
  });

  it("displays role pill and notes in RecordFilesCell detail view and saves inline metadata edits", async () => {
    const onUpdateMetadata = vi.fn().mockResolvedValue(undefined);

    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={RECORD}
          column={SOURCE_FILES_COL}
          variant="detail"
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    expect(container.querySelector("[data-attachment-role]")?.textContent).toBe("voiceover");
    expect(container.querySelector("[data-attachment-meta-note]")?.textContent).toContain(
      "Launch VO Take 2",
    );

    const editTrigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Edit metadata for ${VOICEOVER_ATTACHMENT.filename}"]`,
    );
    expect(editTrigger).not.toBeNull();

    await act(async () => {
      editTrigger!.click();
    });

    const roleInput = document.body.querySelector<HTMLInputElement>('input[aria-label="File role"]');
    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Save metadata"),
    );
    expect(roleInput?.value).toBe("voiceover");
    expect(saveBtn).toBeDefined();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(roleInput!, "narration");
      roleInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      saveBtn!.click();
    });

    expect(onUpdateMetadata).toHaveBeenCalledWith(
      RECORD,
      "source_files",
      VOICEOVER_ATTACHMENT.id,
      expect.objectContaining({
        role: "narration",
        label: "Launch VO Take 2",
        notes: "Mastered 48kHz narration",
        durationSec: 94,
      }),
    );
  });

  it("renders per-file metadata in RecordMediaPreviewDialog header", async () => {
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={[VOICEOVER_ATTACHMENT]}
          open
          onOpenChange={() => {}}
          contextLabel="Source Files"
        />,
      );
    });

    expect(document.body.querySelector("[data-gallery-role]")?.textContent).toBe("voiceover");
    const metaBar = document.body.querySelector("[data-gallery-file-metadata]");
    expect(metaBar?.textContent).toContain("Launch VO Take 2");
    expect(metaBar?.textContent).toContain("Mastered 48kHz narration");
    expect(metaBar?.textContent).toContain("durationSec:");
  });

  it("prefers primary file column over secondary source_files column for Kanban cardPreview regardless of array order", () => {
    const secondaryVideo: RecordHydratedAttachment = {
      ...VOICEOVER_ATTACHMENT,
      id: "att-broll",
      assetId: "asset-broll",
      filename: "b-roll.mp4",
      contentType: "video/mp4",
      mediaKind: "video",
    };
    const multiFilesRecord: CompanyRecord = {
      ...RECORD,
      attachmentsByColumnId: {
        [PRIMARY_FILE_COL.id]: [HERO_VIDEO_ATTACHMENT],
        [SOURCE_FILES_COL.id]: [secondaryVideo],
      },
    };

    // Pass columns out of position order (source_files first, file second)
    const chosen = getFirstRecordPreviewAttachment(multiFilesRecord, [
      SOURCE_FILES_COL,
      PRIMARY_FILE_COL,
    ]);
    expect(chosen?.assetId).toBe(HERO_VIDEO_ATTACHMENT.assetId);
  });
});
