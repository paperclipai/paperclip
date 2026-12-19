import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hireInstructionsDigest } from "./hire-instructions-digest.js";

const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

describe("hireInstructionsDigest", () => {
  it("returns null when nothing was materialized", () => {
    expect(hireInstructionsDigest(null)).toBeNull();
    expect(hireInstructionsDigest(undefined)).toBeNull();
  });

  it("hashes every materialized file and keeps the entry file", () => {
    expect(hireInstructionsDigest({ files: { "b.md": "B", "AGENTS.md": "A" }, entryFile: "AGENTS.md" })).toEqual({
      entryFile: "AGENTS.md",
      files: { "AGENTS.md": sha("A"), "b.md": sha("B") },
    });
  });

  it("records the empty entry file the host writes when the bundle omits it", () => {
    expect(hireInstructionsDigest({ files: { "notes.md": "N" } })).toEqual({
      entryFile: "AGENTS.md",
      files: { "AGENTS.md": sha(""), "notes.md": sha("N") },
    });
  });

  it("hashes an entry file whose name matches an inherited object property", () => {
    expect(hireInstructionsDigest({ files: { "notes.md": "N" }, entryFile: "constructor" })).toEqual({
      entryFile: "constructor",
      files: { constructor: sha(""), "notes.md": sha("N") },
    });
    const digest = hireInstructionsDigest({ files: JSON.parse('{"__proto__":"P","AGENTS.md":"A"}') });
    expect(Object.keys(digest!.files).sort()).toEqual(["AGENTS.md", "__proto__"]);
    expect(Object.getOwnPropertyDescriptor(digest!.files, "__proto__")?.value).toBe(sha("P"));
  });

  it("changes when any file content changes", () => {
    const before = hireInstructionsDigest({ files: { "AGENTS.md": "A" } });
    const after = hireInstructionsDigest({ files: { "AGENTS.md": "A " } });
    expect(after).not.toEqual(before);
  });
});
