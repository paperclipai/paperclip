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
      RECORD.generation,
    );
  });

  it("allows editing attachment metadata from the table preview dialog", async () => {
    const onUpdateMetadata = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={RECORD}
          column={SOURCE_FILES_COL}
          variant="table"
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    const previewBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Preview ${VOICEOVER_ATTACHMENT.filename}"]`,
    );
    expect(previewBtn).not.toBeNull();
    await act(async () => {
      previewBtn!.click();
    });

    const editBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Edit metadata"),
    );
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn!.click();
    });

    const roleInput = document.body.querySelector<HTMLInputElement>('input[aria-label="File role"]');
    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Save metadata"),
    );
    expect(roleInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(roleInput!, "table-vo");
      roleInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      saveBtn!.click();
    });

    expect(onUpdateMetadata).toHaveBeenCalledWith(
      RECORD,
      "source_files",
      VOICEOVER_ATTACHMENT.id,
      expect.objectContaining({ role: "table-vo" }),
      RECORD.generation,
    );
  });

  it("sends the generation captured when the draft opened even if record.generation refreshes", async () => {
    const onUpdateMetadata = vi.fn().mockResolvedValue(undefined);
    const initialRecord: CompanyRecord = { ...RECORD, generation: 2 };
    const refreshedRecord: CompanyRecord = { ...RECORD, generation: 5 };

    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={initialRecord}
          column={SOURCE_FILES_COL}
          variant="detail"
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    const editTrigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Edit metadata for ${VOICEOVER_ATTACHMENT.filename}"]`,
    );
    await act(async () => {
      editTrigger!.click();
    });

    // Simulate background query refresh advancing record.generation while editor is open
    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={refreshedRecord}
          column={SOURCE_FILES_COL}
          variant="detail"
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Save metadata"),
    );
    await act(async () => {
      saveBtn!.click();
    });

    expect(onUpdateMetadata).toHaveBeenCalledWith(
      refreshedRecord,
      "source_files",
      VOICEOVER_ATTACHMENT.id,
      expect.objectContaining({ role: "voiceover" }),
      2,
    );
  });

  it("keeps the popover mounted and preserves draft text when a save fails while disabled toggles", async () => {
    let rejectSave!: (err: Error) => void;
    const onUpdateMetadata = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );

    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={RECORD}
          column={SOURCE_FILES_COL}
          variant="detail"
          disabled={false}
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    const editTrigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Edit metadata for ${VOICEOVER_ATTACHMENT.filename}"]`,
    );
    await act(async () => {
      editTrigger!.click();
    });

    const roleInput = document.body.querySelector<HTMLInputElement>('input[aria-label="File role"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(roleInput, "unsaved-draft");
      roleInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Save metadata"),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    // Parent sets disabled=true while mutation is pending
    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={RECORD}
          column={SOURCE_FILES_COL}
          variant="detail"
          disabled
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    // Reject save and clear disabled
    await act(async () => {
      rejectSave(new Error("conflict"));
    });
    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={RECORD}
          column={SOURCE_FILES_COL}
          variant="detail"
          disabled={false}
          onUpdateAttachmentMetadata={onUpdateMetadata}
        />,
      );
    });

    const stillOpenInput = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="File role"]',
    );
    expect(stillOpenInput).not.toBeNull();
    expect(stillOpenInput?.value).toBe("unsaved-draft");
  });

  it("rejects duplicate custom metadata keys instead of silently overwriting", async () => {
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

    const editTrigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Edit metadata for ${VOICEOVER_ATTACHMENT.filename}"]`,
    )!;
    await act(async () => {
      editTrigger.click();
    });

    const addFieldBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Add field"),
    )!;
    await act(async () => {
      addFieldBtn.click();
    });

    const keyInputs = Array.from(
      document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Custom metadata key"]'),
    );
    const valInputs = Array.from(
      document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Custom metadata value"]'),
    );
    expect(keyInputs.length).toBeGreaterThanOrEqual(2);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(keyInputs[keyInputs.length - 1]!, "durationSec");
      keyInputs[keyInputs.length - 1]!.dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(valInputs[valInputs.length - 1]!, "120");
      valInputs[valInputs.length - 1]!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Save metadata"),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(onUpdateMetadata).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      'Duplicate custom key "durationSec"',
    );
  });

  it("blocks gallery ArrowRight navigation while metadata popover is open", async () => {
    const onUpdateMetadata = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root!.render(
        <RecordMediaPreviewDialog
          attachments={[VOICEOVER_ATTACHMENT, HERO_VIDEO_ATTACHMENT]}
          open
          onOpenChange={() => {}}
          onUpdateMetadata={onUpdateMetadata}
          contextLabel="Source Files"
        />,
      );
    });

    const editBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Edit metadata"),
    )!;
    await act(async () => {
      editBtn.click();
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Save metadata"),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(onUpdateMetadata).toHaveBeenCalledWith(
      VOICEOVER_ATTACHMENT,
      expect.objectContaining({ role: "voiceover" }),
      undefined,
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
