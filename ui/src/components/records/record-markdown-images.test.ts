import { describe, expect, it } from "vitest";
import type { CompanyRecord, RecordHydratedAttachment } from "@paperclipai/shared";
import {
  buildRecordMarkdownImageIndex,
  extractRelatedRecordImageCandidates,
  extractResolvedMarkdownImageAssetIds,
  isRelativeMarkdownImagePath,
  isTrustedRecordImageAttachment,
  resolveRelativeRecordImage,
} from "./record-markdown-images";

function makeAttachment(
  overrides: Partial<RecordHydratedAttachment> & { assetId: string; filename: string },
): RecordHydratedAttachment {
  return {
    id: `att-${overrides.assetId}`,
    columnId: null,
    contentType: "image/png",
    byteSize: 1024,
    mediaKind: "image",
    contentPath: `/api/assets/${overrides.assetId}/content`,
    createdAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  };
}

function makeRecord(
  id: string,
  title: string,
  attachmentsByColumnId: Record<string, RecordHydratedAttachment[]>,
  attachments?: RecordHydratedAttachment[],
): CompanyRecord {
  return {
    id,
    companyId: "company-1",
    databaseId: "db-assets",
    recordKey: null,
    naturalKeyHash: null,
    documentId: null,
    title,
    properties: {},
    rawValues: {},
    attachmentsByColumnId,
    ...(attachments !== undefined ? { attachments } : {}),
    externalRef: null,
    generation: 1,
    position: 0,
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

describe("isRelativeMarkdownImagePath", () => {
  it("identifies relative filesystem and docs-repo image paths", () => {
    expect(isRelativeMarkdownImagePath("./screenshots/light/heroes/slack-hero.png")).toBe(true);
    expect(isRelativeMarkdownImagePath("../user-guides/screenshots/light/a.png")).toBe(true);
    expect(isRelativeMarkdownImagePath("screenshots/01-card.png")).toBe(true);
    expect(isRelativeMarkdownImagePath("hero.png")).toBe(true);
    expect(isRelativeMarkdownImagePath("shots/my%20image.png?v=2#top")).toBe(true);
  });

  it("rejects absolute URLs, root-relative paths, protocol-relative URLs, schemes, and control chars", () => {
    expect(isRelativeMarkdownImagePath("https://cdn.example.com/a.png")).toBe(false);
    expect(isRelativeMarkdownImagePath("http://cdn.example.com/a.png")).toBe(false);
    expect(isRelativeMarkdownImagePath("//evil.example.com/a.png")).toBe(false);
    expect(isRelativeMarkdownImagePath("\\\\evil.example.com\\a.png")).toBe(false);
    expect(isRelativeMarkdownImagePath("/api/assets/123/content")).toBe(false);
    expect(isRelativeMarkdownImagePath("/PAP/records/item/123")).toBe(false);
    expect(isRelativeMarkdownImagePath("javascript:alert(1)")).toBe(false);
    expect(isRelativeMarkdownImagePath("data:image/png;base64,AAAA")).toBe(false);
    expect(isRelativeMarkdownImagePath("blob:https://example.com/uuid")).toBe(false);
    expect(isRelativeMarkdownImagePath("file:///etc/passwd")).toBe(false);
    expect(isRelativeMarkdownImagePath("#section")).toBe(false);
    expect(isRelativeMarkdownImagePath("")).toBe(false);
    expect(isRelativeMarkdownImagePath("   ")).toBe(false);
    expect(isRelativeMarkdownImagePath("hero.png\n")).toBe(false);
    expect(isRelativeMarkdownImagePath("hero\u0000.png")).toBe(false);
  });
});

describe("isTrustedRecordImageAttachment", () => {
  it("accepts image attachments served from /api/assets or /api/attachments content endpoints", () => {
    expect(
      isTrustedRecordImageAttachment(
        makeAttachment({ assetId: "asset-1", filename: "hero.png" }),
      ),
    ).toBe(true);
    expect(
      isTrustedRecordImageAttachment(
        makeAttachment({
          assetId: "asset-2",
          filename: "hero.png",
          contentPath: "/api/attachments/att-2/content",
        }),
      ),
    ).toBe(true);
  });

  it("rejects non-image media kinds and untrusted or traversal content paths", () => {
    expect(
      isTrustedRecordImageAttachment(
        makeAttachment({
          assetId: "doc-1",
          filename: "fake.png",
          mediaKind: "document",
          contentType: "text/html",
        }),
      ),
    ).toBe(false);
    expect(
      isTrustedRecordImageAttachment(
        makeAttachment({
          assetId: "ext-1",
          filename: "hero.png",
          contentPath: "https://evil.example.com/hero.png",
        }),
      ),
    ).toBe(false);
    expect(
      isTrustedRecordImageAttachment(
        makeAttachment({
          assetId: "trav-1",
          filename: "hero.png",
          contentPath: "/api/assets/../secrets/content",
        }),
      ),
    ).toBe(false);
    expect(
      isTrustedRecordImageAttachment(
        makeAttachment({
          assetId: "other-1",
          filename: "hero.png",
          contentPath: "/api/companies/c1/export",
        }),
      ),
    ).toBe(false);
  });
});

describe("resolveRelativeRecordImage", () => {
  it("resolves exact basename matches across Tier 1 and Tier 2, preferring Tier 1", () => {
    const direct = makeAttachment({
      assetId: "direct-1",
      filename: "01-card.png",
    });
    const related = makeAttachment({
      assetId: "related-1",
      filename: "01-card.png",
      createdAt: "2026-12-17T00:00:00.000Z",
    });
    const relatedOnly = makeAttachment({
      assetId: "related-2",
      filename: "02-thread.png",
    });

    const index = buildRecordMarkdownImageIndex(
      [direct],
      [
        { attachment: related, tier: 2, contextText: "Wave 2 Screenshots" },
        { attachment: relatedOnly, tier: 2, contextText: "Wave 2 Screenshots" },
      ],
    );

    // Direct attachment beats newer related attachment with same basename.
    expect(
      resolveRelativeRecordImage("./screenshots/light/slack/01-card.png", index)?.assetId,
    ).toBe("direct-1");

    // Related attachment resolves when no direct attachment matches.
    expect(
      resolveRelativeRecordImage("./screenshots/light/slack/02-thread.png", index)?.assetId,
    ).toBe("related-2");
  });

  it("matches case-insensitively, decodes percent-encoded names, and strips query/hash", () => {
    const att = makeAttachment({
      assetId: "encoded-1",
      filename: "My Screenshot.PNG",
    });
    const index = buildRecordMarkdownImageIndex([att]);

    expect(
      resolveRelativeRecordImage("./docs/My%20Screenshot.png?v=1#preview", index)?.assetId,
    ).toBe("encoded-1");
  });

  it("breaks ties on duplicate basenames using directory tokens and related record context", () => {
    const lightHero = makeAttachment({
      assetId: "hero-light",
      filename: "slack-hero.png",
      createdAt: "2026-12-16T00:00:00.000Z",
    });
    const darkHero = makeAttachment({
      assetId: "hero-dark",
      filename: "slack-hero.png",
      createdAt: "2026-12-17T00:00:00.000Z",
    });

    const index = buildRecordMarkdownImageIndex([], [
      { attachment: lightHero, tier: 2, contextText: "Slack Hero Light" },
      { attachment: darkHero, tier: 2, contextText: "Slack Hero Dark" },
    ]);

    expect(
      resolveRelativeRecordImage("./screenshots/light/heroes/slack-hero.png", index)?.assetId,
    ).toBe("hero-light");
    expect(
      resolveRelativeRecordImage("./screenshots/dark/heroes/slack-hero.png", index)?.assetId,
    ).toBe("hero-dark");
    // Without light/dark in path, respects active UI theme.
    expect(
      resolveRelativeRecordImage("./heroes/slack-hero.png", index, { theme: "light" })?.assetId,
    ).toBe("hero-light");
    expect(
      resolveRelativeRecordImage("./heroes/slack-hero.png", index, { theme: "dark" })?.assetId,
    ).toBe("hero-dark");
  });

  it("falls back conservatively to directory-token variant stems when exact basename is absent", () => {
    const lightVariant = makeAttachment({
      assetId: "var-light",
      filename: "slack-hero-light.png",
    });
    const darkVariant = makeAttachment({
      assetId: "var-dark",
      filename: "slack-hero-dark.png",
    });
    const unrelated = makeAttachment({
      assetId: "unrelated",
      filename: "other-hero-light.png",
    });

    const index = buildRecordMarkdownImageIndex([], [
      { attachment: lightVariant, tier: 2, contextText: "Hero Set" },
      { attachment: darkVariant, tier: 2, contextText: "Hero Set" },
      { attachment: unrelated, tier: 2, contextText: "Hero Set" },
    ]);

    expect(
      resolveRelativeRecordImage("./screenshots/light/heroes/slack-hero.png", index)?.assetId,
    ).toBe("var-light");
    expect(
      resolveRelativeRecordImage("./screenshots/dark/heroes/slack-hero.png", index)?.assetId,
    ).toBe("var-dark");
    expect(
      resolveRelativeRecordImage("./screenshots/light/heroes/missing-hero.png", index),
    ).toBeNull();
  });

  it("prefers a Tier 1 direct variant over a Tier 2 exact basename match", () => {
    const directLightVariant = makeAttachment({
      assetId: "direct-light",
      filename: "hero-light.png",
    });
    const relatedExact = makeAttachment({
      assetId: "related-exact",
      filename: "hero.png",
    });

    const index = buildRecordMarkdownImageIndex(
      [directLightVariant],
      [{ attachment: relatedExact, tier: 2, contextText: "Linked Assets" }],
    );

    expect(
      resolveRelativeRecordImage("./light/hero.png", index)?.assetId,
    ).toBe("direct-light");
  });

  it("returns null for non-relative URLs and unresolved traversal paths", () => {
    const att = makeAttachment({
      assetId: "a1",
      filename: "hero.png",
    });
    const index = buildRecordMarkdownImageIndex([att]);

    expect(resolveRelativeRecordImage("https://cdn.example.com/hero.png", index)).toBeNull();
    expect(resolveRelativeRecordImage("/api/assets/a1/content", index)).toBeNull();
    expect(resolveRelativeRecordImage("../../../api/companies/secret.png", index)).toBeNull();
  });
});

describe("extractRelatedRecordImageCandidates", () => {
  it("extracts trusted image attachments from both page-level attachments and file columns, deduplicating by assetId", () => {
    const img = makeAttachment({ assetId: "img-1", filename: "shot.png", columnId: "col1" });
    const pageImg = makeAttachment({ assetId: "page-img-1", filename: "notes-hero.png", columnId: null });
    const video = makeAttachment({
      assetId: "vid-1",
      filename: "clip.mp4",
      mediaKind: "video",
      contentType: "video/mp4",
    });
    const untrusted = makeAttachment({
      assetId: "ext-1",
      filename: "ext.png",
      contentPath: "https://evil.example.com/ext.png",
    });

    const candidates = extractRelatedRecordImageCandidates([
      makeRecord("rec-1", "Wave 2 Screenshots", { col1: [img, video, untrusted] }, [pageImg, img]),
      makeRecord("rec-2", "Duplicate Asset Link", { col1: [img] }),
    ]);

    expect(candidates).toHaveLength(2);
    expect(candidates).toEqual([
      {
        attachment: pageImg,
        tier: 2,
        contextText: "Wave 2 Screenshots",
      },
      {
        attachment: img,
        tier: 2,
        contextText: "Wave 2 Screenshots",
      },
    ]);
  });
});

describe("extractResolvedMarkdownImageAssetIds", () => {
  it("returns resolved assetIds for relative markdown image references", () => {
    const pageHero = makeAttachment({ assetId: "page-hero-1", filename: "hero.png", columnId: null });
    const index = buildRecordMarkdownImageIndex([pageHero]);

    const ids = extractResolvedMarkdownImageAssetIds(
      'Intro\n\n![Hero](./screenshots/light/hero.png "Hero")\n\n![Missing](./missing.png)',
      index,
    );

    expect(Array.from(ids)).toEqual(["page-hero-1"]);
  });

  it("ignores image syntax inside fenced, indented, and inline code while resolving reference-style images", () => {
    const codeOnly = makeAttachment({ assetId: "code-only-1", filename: "example.png", columnId: null });
    const inlineOnly = makeAttachment({ assetId: "inline-only-1", filename: "inline.png", columnId: null });
    const indentedOnly = makeAttachment({ assetId: "indented-1", filename: "indented.png", columnId: null });
    const realImg = makeAttachment({ assetId: "real-1", filename: "real.png", columnId: null });
    const refImg = makeAttachment({ assetId: "ref-1", filename: "ref-hero.png", columnId: null });
    const index = buildRecordMarkdownImageIndex([codeOnly, inlineOnly, indentedOnly, realImg, refImg]);

    const markdown = [
      "Use `![Inline](./inline.png)` as syntax.",
      "",
      "    ![Indented](./indented.png)",
      "",
      "```markdown",
      "![Example](./example.png)",
      "```",
      "",
      "![Real](./real.png)",
      "",
      "![Reference][hero-ref]",
      "",
      "[hero-ref]: ./screenshots/light/ref-hero.png",
    ].join("\n");

    const ids = extractResolvedMarkdownImageAssetIds(markdown, index);
    expect(Array.from(ids)).toEqual(["real-1", "ref-1"]);
  });
});
