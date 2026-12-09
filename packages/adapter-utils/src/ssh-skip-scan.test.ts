import { afterEach, describe, expect, it, vi } from "vitest";
import { listLocalSkippedBuildPaths, parseSkippedPathScan } from "./ssh.js";

const REPO = "\u0001paperclip-repo";
const DIR = "\u0001paperclip-dir";
const scan = (...tokens: string[]) => parseSkippedPathScan(`${tokens.join("\0")}\0`);

describe("SSH build output scan", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns root-relative paths without descendants, Paperclip dirs or glob characters", () => {
    expect(scan(
      "stray", DIR, "./cd/target/debug", ".", "./node_modules", "./cdx", "./a*b", "./a?b",
      "./.paperclip-runtime/x", "./.paperclip-repositories/r", REPO, "./cd", "target/", ".devenv/", "", "build.log",
    )).toEqual(["cd/.devenv", "cd/build.log", "cd/target", "cdx", "node_modules"]);
  });

  it("stops at 64 KiB of paths and warns", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const paths = Array.from({ length: 65 }, (_, index) => String(index).padStart(2, "0").padEnd(1008, "x"));
    expect(scan(DIR, ...paths.map((entry) => `./${entry}`))).toEqual(paths.slice(0, 64));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("(65 found)"));
  });

  it("skips nothing and warns when the scan fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(listLocalSkippedBuildPaths("/nonexistent/paperclip-scan")).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("/nonexistent/paperclip-scan"));
  });
});
