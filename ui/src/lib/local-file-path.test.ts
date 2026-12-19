import { describe, expect, it } from "vitest";
import { decodeLocalFilePath, isLocalAbsoluteFilePath } from "./local-file-path";

describe("isLocalAbsoluteFilePath", () => {
  it("recognizes absolute POSIX file paths", () => {
    expect(isLocalAbsoluteFilePath("/Volumes/Example/Project Files/report.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("/Users/example/report.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("/home/example/report.md")).toBe(true);
  });

  it("recognizes Windows drive and UNC paths", () => {
    expect(isLocalAbsoluteFilePath("C:\\Users\\example\\report.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("C:/Users/example/report.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("\\\\server\\share\\report.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("C:%5CUsers%5Cexample%5Creport.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("%5C%5Cserver%5Cshare%5Creport.md")).toBe(true);
  });

  it("recognizes a single leading backslash UNC path and file URLs", () => {
    expect(isLocalAbsoluteFilePath("\\server\\share\\report.md")).toBe(true);
    expect(isLocalAbsoluteFilePath("file:///Users/me/report.md")).toBe(true);
  });

  it("leaves app routes and URLs alone", () => {
    expect(isLocalAbsoluteFilePath("/issues/PAP-123")).toBe(false);
    expect(isLocalAbsoluteFilePath("/")).toBe(false);
    expect(isLocalAbsoluteFilePath("https://example.com/report.md")).toBe(false);
    expect(isLocalAbsoluteFilePath(undefined)).toBe(false);
  });
});

describe("decodeLocalFilePath", () => {
  it("decodes percent-encoded spaces", () => {
    expect(decodeLocalFilePath("/Volumes/Example/Project%20Files/report.md"))
      .toBe("/Volumes/Example/Project Files/report.md");
  });

  it("returns the input when it is not valid percent-encoding", () => {
    expect(decodeLocalFilePath("/Volumes/100%/report.md")).toBe("/Volumes/100%/report.md");
  });
});
