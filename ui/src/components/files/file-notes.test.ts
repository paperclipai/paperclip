import { describe, expect, it } from "vitest";
import {
  documentKeyFromHref,
  fileNotesFromComments,
  filePreviewKind,
  formatFileNote,
  parseCsv,
  parseFileNote,
} from "./file-notes";

const comment = (id: string, body: string, createdAt = "2026-11-30T10:00:00Z") => ({ id, body, createdAt });

describe("file notes", () => {
  it("reads back a note on quoted words", () => {
    const body = formatFileNote("plan.md", { kind: "text", quote: "ship on Friday" }, "Make it Monday");
    expect(parseFileNote("plan.md", comment("c1", body))).toMatchObject({
      anchor: { kind: "text", quote: "ship on Friday" },
      body: "Make it Monday",
    });
  });

  it("reads back a note on a table cell", () => {
    const body = formatFileNote("costs.csv", { kind: "cell", row: 3, column: "Total", value: "$40" }, "Too high");
    expect(parseFileNote("costs.csv", comment("c2", body))).toMatchObject({
      anchor: { kind: "cell", row: 3, column: "Total", value: "$40" },
      body: "Too high",
    });
  });

  it("reads back a pin", () => {
    const body = formatFileNote("hero.png", { kind: "pin", number: 2, x: 41.26, y: 180.4 }, "Crop here");
    expect(parseFileNote("hero.png", comment("c3", body))).toMatchObject({
      anchor: { kind: "pin", number: 2, x: 41.3, y: 180 },
      body: "Crop here",
    });
  });

  it("keeps a note without an anchor", () => {
    const body = formatFileNote("notes.txt", null, "Looks good");
    expect(parseFileNote("notes.txt", comment("c4", body))).toMatchObject({ anchor: null, body: "Looks good" });
  });

  it("ignores other comments and notes on other files, oldest first", () => {
    const notes = fileNotesFromComments("plan.md", [
      comment("late", formatFileNote("plan.md", null, "Second"), "2026-11-30T12:00:00Z"),
      comment("other", formatFileNote("other.md", null, "Not this file")),
      comment("plain", "Just a comment"),
      comment("early", formatFileNote("plan.md", null, "First"), "2026-11-30T09:00:00Z"),
    ]);
    expect(notes.map((note) => note.id)).toEqual(["early", "late"]);
  });

  it("splits csv with quoted fields", () => {
    expect(parseCsv('name,note\n"Smith, J","said ""hi"""\n')).toEqual([
      ["name", "note"],
      ["Smith, J", 'said "hi"'],
    ]);
  });

  it("picks a preview for each kind of file", () => {
    const base = { source: "attachment", mediaKind: "file", contentType: null, title: "x", contentPath: "/c" };
    expect(filePreviewKind({ ...base, source: "document" })).toBe("document");
    expect(filePreviewKind({ ...base, title: "a.csv" })).toBe("csv");
    expect(filePreviewKind({ ...base, contentType: "image/png" })).toBe("image");
    expect(filePreviewKind({ ...base, title: "a.pdf" })).toBe("pdf");
    expect(filePreviewKind({ ...base, contentPath: null })).toBe("none");
  });

  it("reads the document key from a document link", () => {
    expect(documentKeyFromHref("/PAP/issues/PAP-1#document-plan")).toBe("plan");
    expect(documentKeyFromHref("/PAP/issues/PAP-1")).toBeNull();
  });
});
