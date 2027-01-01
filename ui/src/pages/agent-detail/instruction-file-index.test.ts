import type { AgentInstructionsFileSummary } from "@paperclipai/shared";
import { expect, it } from "vitest";
import { indexInstructionFiles } from "./instruction-file-index";

it("indexes a large bundle with one path read per file and no scans on preview lookup", () => {
  const count = 100_000;
  let reads = 0;
  const files = Array.from({ length: count }, (_, index): AgentInstructionsFileSummary => ({
    get path() {
      if (++reads > count) throw new Error("The file index reread a path");
      return `assets/image-${index}.svg`;
    },
    size: 32,
    language: "xml",
    markdown: false,
    isEntryFile: false,
    editable: true,
    deprecated: false,
    virtual: false,
    contentHash: `hash-${index}`,
  }));

  const { paths, filesByPath } = indexInstructionFiles(files);

  expect(paths).toHaveLength(count);
  expect(filesByPath.size).toBe(count);
  expect(filesByPath.get(paths[0]!)?.contentHash).toBe("hash-0");
  expect(filesByPath.get(paths[count - 1]!)?.contentHash).toBe(`hash-${count - 1}`);
  expect(reads).toBe(count);
});
