import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildZipBuffer, computeCrc32 } from "../lib/zip-writer.js";
import { escapeCsvCell, sanitizeExportFilename } from "../services/records/records-export.js";

/**
 * Minimal PKZIP reader used only in tests to verify that `buildZipBuffer` produces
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
  it("writes valid PKZIP archives with STORE, DEFLATE, and UTF-8 entry names", () => {
    const longMarkdown = "# Roadmap\n\n" + "Repeated content for deflate compression. ".repeat(40);
    const binaryAttachment = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const zip = buildZipBuffer([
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

  it("rejects path traversal entries", () => {
    expect(() =>
      buildZipBuffer([{ name: "../etc/passwd", data: "nope" }]),
    ).toThrow(/Invalid ZIP entry path/);
  });
});

describe("records-export helpers", () => {
  it("sanitizes unsafe filename characters and falls back cleanly", () => {
    expect(sanitizeExportFilename('Q4: "Launch" / Plan?*', "database")).toBe("Q4 Launch Plan");
    expect(sanitizeExportFilename("   ...   ", "database")).toBe("database");
    expect(sanitizeExportFilename("Competitors (2026)", "database")).toBe("Competitors (2026)");
  });

  it("escapes CSV cells per RFC 4180", () => {
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell("a, b")).toBe('"a, b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');
  });
});
