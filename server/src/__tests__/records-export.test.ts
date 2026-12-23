import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { CompanyRecord, RecordColumn, RecordDatabaseDetail } from "@paperclipai/shared";
import { buildZipBufferAsync, computeCrc32 } from "../lib/zip-writer.js";
import {
  buildCsvString,
  escapeCsvCell,
  rewriteBundledAssetLinksInMarkdown,
  sanitizeExportFilename,
} from "../services/records/records-export.js";

/**
 * Minimal PKZIP reader used only in tests to verify that `buildZipBufferAsync` produces
 * structurally valid archives with matching CRCs, sizes, UTF-8 names, and payloads.
 */
function parseZipBuffer(zip: Buffer): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  // Locate EOCD at end of buffer (no comment)
  const eocdOffset = zip.length - 22;
  expect(zip.readUInt32LE(eocdOffset)).toBe(0x06054b50);
  const entryCount = zip.readUInt16LE(eocdOffset + 10);
  const cdOffset = zip.readUInt32LE(eocdOffset + 16);

  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    const localHeaderOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    // Verify local file header
    expect(zip.readUInt32LE(localHeaderOffset)).toBe(0x04034b50);
    const localNameLen = zip.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zip.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawCompressed = zip.subarray(dataStart, dataStart + compressedSize);

    let inflated: Buffer;
    if (method === 0) {
      inflated = Buffer.from(rawCompressed);
    } else if (method === 8) {
      inflated = inflateRawSync(rawCompressed);
    } else {
      throw new Error(`Unsupported method ${method}`);
    }

    expect(inflated.length).toBe(uncompressedSize);
    expect(computeCrc32(inflated)).toBe(crc);
    result.set(name, inflated);

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return result;
}

describe("zip-writer", () => {
  it("writes valid PKZIP archives with STORE, DEFLATE, and UTF-8 entry names", async () => {
    const longMarkdown = "# Roadmap\n\n" + "Repeated content for deflate compression. ".repeat(40);
    const binaryAttachment = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const zip = await buildZipBufferAsync([
      { name: "Q4 Launches.csv", data: "\uFEFFName,Status\r\nAlpha,Shipped\r\n" },
      { name: "Q4 Launches/Café Launch 12345678.md", data: longMarkdown },
      { name: "Q4 Launches/Café Launch 12345678/diagram.png", data: binaryAttachment },
    ]);

    const entries = parseZipBuffer(zip);
    expect([...entries.keys()]).toEqual([
      "Q4 Launches.csv",
      "Q4 Launches/Café Launch 12345678.md",
      "Q4 Launches/Café Launch 12345678/diagram.png",
    ]);
    expect(entries.get("Q4 Launches.csv")?.toString("utf8")).toBe(
      "\uFEFFName,Status\r\nAlpha,Shipped\r\n",
    );
    expect(entries.get("Q4 Launches/Café Launch 12345678.md")?.toString("utf8")).toBe(
      longMarkdown,
    );
    expect(entries.get("Q4 Launches/Café Launch 12345678/diagram.png")).toEqual(
      binaryAttachment,
    );
  });

  it("honors abort signals during async ZIP builds", async () => {
    const content = "Async deflate payload ".repeat(30);
    const controller = new AbortController();
    controller.abort();
    await expect(
      buildZipBufferAsync([{ name: "notes/item.md", data: content }], controller.signal),
    ).rejects.toThrow(/aborted/i);
  });

  it("rejects path traversal entries", async () => {
    await expect(
      buildZipBufferAsync([{ name: "../etc/passwd", data: "nope" }]),
    ).rejects.toThrow(/Invalid ZIP entry path/);
  });
});

describe("records-export helpers", () => {
  it("sanitizes unsafe filename characters and enforces UTF-8 byte limits without splitting emojis", () => {
    expect(sanitizeExportFilename('Q4: "Launch" / Plan?*', "database")).toBe("Q4 Launch Plan");
    expect(sanitizeExportFilename("   ...   ", "database")).toBe("database");
    expect(sanitizeExportFilename("Competitors (2026)", "database")).toBe("Competitors (2026)");

    const emojiTitle = "🚀".repeat(64);
    const truncated = sanitizeExportFilename(emojiTitle, "Untitled", 120);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(120);
    expect(Buffer.byteLength(`${truncated} 12345678.md`, "utf8")).toBeLessThanOrEqual(255);
    expect(() => encodeURIComponent(truncated)).not.toThrow();
    expect(truncated).toBe("🚀".repeat(30));

    // Boundary where a 4-byte emoji would cross maxBytes is omitted cleanly without splitting.
    const boundary = sanitizeExportFilename(`${"a".repeat(78)}🚀`, "database", 80);
    expect(boundary).toBe("a".repeat(78));
    expect(() => encodeURIComponent(boundary)).not.toThrow();
  });

  it("rewrites inline /api/assets/.../content links to bundled relative paths for offline viewing", () => {
    const assetId = "123e4567-e89b-12d3-a456-426614174000";
    const bundled = new Map([[assetId, "Alpha Release 12345678/hero image.png"]]);
    const body = `![Hero](/api/assets/${assetId}/content?size=large)\nSee [other](/api/assets/00000000-0000-0000-0000-000000000000/content).`;
    expect(rewriteBundledAssetLinksInMarkdown(body, bundled)).toBe(
      `![Hero](Alpha%20Release%2012345678/hero%20image.png)\nSee [other](/api/assets/00000000-0000-0000-0000-000000000000/content).`,
    );
  });

  it("escapes CSV cells per RFC 4180, neutralizes text formula prefixes, and preserves negative numbers", () => {
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell("a, b")).toBe('"a, b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(escapeCsvCell("+1+2")).toBe("'+1+2");
    expect(escapeCsvCell("-1+1")).toBe("'-1+1");
    expect(escapeCsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(escapeCsvCell("\t=1+1")).toBe("'\t=1+1");
    expect(escapeCsvCell("\r=1+1")).toBe("\"'\\r=1+1\"".replace("\\r", "\r"));
    expect(escapeCsvCell("\0=1+1")).toBe("'\0=1+1");
    expect(escapeCsvCell("-100", { skipFormulaEscape: true })).toBe("-100");
  });

  it("preserves negative numeric values in buildCsvString while neutralizing text formulas", () => {
    const columns = [
      { id: "col-delta", key: "delta", name: "Delta", kind: "number", position: 0, config: {} },
      { id: "col-notes", key: "notes", name: "Notes", kind: "text", position: 1, config: {} },
      { id: "col-active", key: "active", name: "Active", kind: "boolean", position: 2, config: {} },
    ] as unknown as RecordColumn[];

    const database = {
      id: "db-1",
      name: "Budget",
      singularName: "Item",
      columns,
    } as unknown as RecordDatabaseDetail;

    const recordsList = [
      {
        id: "rec-1",
        title: "Q4 Variance",
        properties: { delta: -100, notes: "=SUM(A1:A2)", active: true },
      },
      {
        id: "rec-2",
        title: "-FormulaTitle",
        properties: { delta: -42.5, notes: "-1+1", active: false },
      },
    ] as unknown as CompanyRecord[];

    const csv = buildCsvString({
      database,
      columns,
      recordsList,
      optionLabelMaps: new Map(),
      labels: { users: new Map(), agents: new Map() },
    });

    expect(csv).toBe(
      "\uFEFFItem,Delta,Notes,Active\r\n" +
        "Q4 Variance,-100,'=SUM(A1:A2),Yes\r\n" +
        "'-FormulaTitle,-42.5,'-1+1,No\r\n",
    );
  });
});
