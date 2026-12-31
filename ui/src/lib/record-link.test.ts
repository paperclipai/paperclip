import { describe, expect, it } from "vitest";
import {
  extractRecordPreviewProperties,
  extractRecordPreviewSnippet,
  extractRecordPreviewThumbnail,
  parseRecordLinkHref,
} from "./record-link";

describe("parseRecordLinkHref", () => {
  it("recognizes company-prefixed and unprefixed /databases/item/:recordId and legacy /records/item/:recordId paths", () => {
    expect(parseRecordLinkHref("/PAP/databases/item/rec-123")).toEqual({
      recordId: "rec-123",
      databasePath: null,
      companyPrefix: "PAP",
      href: "/PAP/databases/item/rec-123",
    });

    expect(parseRecordLinkHref("/databases/item/rec-456?tab=body#summary")).toEqual({
      recordId: "rec-456",
      databasePath: null,
      companyPrefix: null,
      href: "/databases/item/rec-456?tab=body#summary",
    });

    expect(parseRecordLinkHref("/PAP/records/item/rec-123")).toEqual({
      recordId: "rec-123",
      databasePath: null,
      companyPrefix: "PAP",
      href: "/PAP/records/item/rec-123",
    });

    expect(parseRecordLinkHref("/records/item/rec-456?tab=body#summary")).toEqual({
      recordId: "rec-456",
      databasePath: null,
      companyPrefix: null,
      href: "/records/item/rec-456?tab=body#summary",
    });
  });

  it("recognizes database drawer URLs with ?record=:recordId on /databases and legacy /records", () => {
    expect(
      parseRecordLinkHref("/PAP/databases/marketing/deliverables?record=rec-wave1"),
    ).toEqual({
      recordId: "rec-wave1",
      databasePath: "marketing/deliverables",
      companyPrefix: "PAP",
      href: "/PAP/databases/marketing/deliverables?record=rec-wave1",
    });

    expect(
      parseRecordLinkHref("/databases/aeo/queries?view=board&record=rec-789"),
    ).toEqual({
      recordId: "rec-789",
      databasePath: "aeo/queries",
      companyPrefix: null,
      href: "/databases/aeo/queries?view=board&record=rec-789",
    });

    expect(
      parseRecordLinkHref("/PAP/records/marketing/deliverables?record=rec-wave1"),
    ).toEqual({
      recordId: "rec-wave1",
      databasePath: "marketing/deliverables",
      companyPrefix: "PAP",
      href: "/PAP/records/marketing/deliverables?record=rec-wave1",
    });

    expect(
      parseRecordLinkHref("/records/aeo/queries?view=board&record=rec-789"),
    ).toEqual({
      recordId: "rec-789",
      databasePath: "aeo/queries",
      companyPrefix: null,
      href: "/records/aeo/queries?view=board&record=rec-789",
    });
  });

  it("recognizes same-origin full HTTP(S) URLs and strips origin to app-relative href", () => {
    expect(
      parseRecordLinkHref(
        "https://app.paperclip.app/PAP/records/item/rec-same-origin",
        "https://app.paperclip.app",
      ),
    ).toEqual({
      recordId: "rec-same-origin",
      databasePath: null,
      companyPrefix: "PAP",
      href: "/PAP/records/item/rec-same-origin",
    });
  });

  it("rejects third-party origins, database index paths without ?record=, and non-record URLs", () => {
    expect(
      parseRecordLinkHref(
        "https://evil.example.com/PAP/records/item/rec-123",
        "https://app.paperclip.app",
      ),
    ).toBeNull();
    expect(parseRecordLinkHref("/PAP/records/marketing/deliverables")).toBeNull();
    expect(parseRecordLinkHref("/PAP/records")).toBeNull();
    expect(parseRecordLinkHref("/PAP/issues/PAP-123")).toBeNull();
    expect(parseRecordLinkHref("//PAP/records/item/rec-123")).toBeNull();
    expect(parseRecordLinkHref("/PAP/records/item/:recordId")).toBeNull();
  });
});

describe("extractRecordPreviewProperties", () => {
  it("prioritizes status and concise scalar fields while skipping URLs and IDs", () => {
    const chips = extractRecordPreviewProperties({
      properties: {
        external_url: "https://example.com/very-long-url",
        campaign_id: "camp-123",
        channel: "X / Twitter",
        status: "Review",
        wave: "Wave 1",
        notes: "A very long paragraph that exceeds the concise forty-eight character chip threshold",
      },
    });

    expect(chips.map((chip) => ({ key: chip.key, value: chip.value, isStatus: chip.isStatus }))).toEqual([
      { key: "status", value: "Review", isStatus: true },
      { key: "channel", value: "X / Twitter", isStatus: false },
      { key: "wave", value: "Wave 1", isStatus: false },
    ]);
  });
});

describe("extractRecordPreviewSnippet", () => {
  it("strips Markdown formatting and truncates cleanly at word boundaries", () => {
    const body = [
      "# Launch Thread — Wave 1",
      "",
      "![Hero](https://cdn.example.com/hero.png)",
      "",
      "Introducing **Paperclip Records** with [live previews](/PAP/records/item/rec-1) and `zero-config` setup.",
      "- Faster review loops",
      "- Cleaner handoffs",
    ].join("\n");

    expect(extractRecordPreviewSnippet(body, 90)).toBe(
      "Launch Thread — Wave 1 Introducing Paperclip Records with live previews and zero-config…",
    );
  });

  it("returns null for empty or image-only bodies", () => {
    expect(extractRecordPreviewSnippet("")).toBeNull();
    expect(extractRecordPreviewSnippet("![only image](https://cdn.example.com/a.png)")).toBeNull();
  });
});

describe("extractRecordPreviewThumbnail", () => {
  it("finds the first image attachment across top-level and column attachments", () => {
    const thumb = extractRecordPreviewThumbnail({
      attachments: [
        {
          id: "att-1",
          assetId: "asset-1",
          columnId: null,
          filename: "deck.pdf",
          contentType: "application/pdf",
          byteSize: 1024,
          mediaKind: "document",
          contentPath: "/api/assets/asset-1/content",
          createdAt: "2026-12-16T00:00:00Z",
        },
      ],
      attachmentsByColumnId: {
        "col-file": [
          {
            id: "att-2",
            assetId: "asset-2",
            columnId: "col-file",
            filename: "hero-card.png",
            contentType: "image/png",
            byteSize: 2048,
            mediaKind: "image",
            contentPath: "/api/assets/asset-2/content",
            createdAt: "2026-12-16T00:00:00Z",
          },
        ],
      },
    });

    expect(thumb?.filename).toBe("hero-card.png");
    expect(thumb?.contentPath).toBe("/api/assets/asset-2/content");
  });
});
