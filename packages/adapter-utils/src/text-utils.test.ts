import { describe, expect, it } from "vitest";
import { firstNonEmptyLine, parseCommaSeparatedList, truncateText } from "./text-utils.js";

describe("parseCommaSeparatedList", () => {
  it("trims entries and drops empty ones", () => {
    expect(parseCommaSeparatedList(" --plan , ,--add-dir /x,, ")).toEqual(["--plan", "--add-dir /x"]);
    expect(parseCommaSeparatedList("")).toEqual([]);
  });
});

describe("firstNonEmptyLine", () => {
  it("skips blank lines and trims the first real one", () => {
    expect(firstNonEmptyLine("\n  \r\n   boom happened  \nsecond")).toBe("boom happened");
  });

  it("returns an empty string when there is no content", () => {
    expect(firstNonEmptyLine("")).toBe("");
    expect(firstNonEmptyLine(" \n\t\n")).toBe("");
  });
});

describe("truncateText", () => {
  it("leaves short text untouched", () => {
    expect(truncateText("abc", 3)).toBe("abc");
  });

  it("clips to the limit including the ellipsis", () => {
    const clipped = truncateText("abcdefghij", 5);
    expect(clipped).toBe("abcd…");
    expect(clipped).toHaveLength(5);
  });

  it("returns an empty string for a non-positive limit", () => {
    expect(truncateText("abc", 0)).toBe("");
  });
});
