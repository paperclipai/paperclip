import { afterEach, describe, expect, it, vi } from "vitest";
import { listLocalSkippedBuildPaths, parseSkippedPathScan } from "./ssh.js";

const REPO = "\u0001paperclip-repo";
const DIR = "\u0001paperclip-dir";
const INSIDE = "\u0001paperclip-inside";
const scan = (...tokens: string[]) => parseSkippedPathScan(`${tokens.join("\0")}\0`);

describe("SSH build output scan", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns root-relative paths without descendants, the runtime dir or glob characters", () => {
    expect(scan(
      "stray", DIR, ".", DIR, "./node_modules", DIR, "./cdx", DIR, "./a*b", DIR, "./a?b",
      DIR, "./.paperclip-runtime/x", DIR, "./.paperclip-repositories/r",
      REPO, "./cd", "target/", ".devenv/", "", "build.log", DIR, "./cd/target",
    )).toEqual([".paperclip-repositories/r", "cd/.devenv", "cd/build.log", "cd/target", "cdx", "node_modules"]);
  });

  it("drops project repositories only in a checkout, where they are scanned on their own", () => {
    expect(scan(INSIDE, REPO, ".", ".paperclip-repositories/", "node_modules/"))
      .toEqual(["node_modules"]);
    expect(scan(DIR, "./.paperclip-repositories/r/target", DIR, "./node_modules"))
      .toEqual([".paperclip-repositories/r/target", "node_modules"]);
  });

  it("keeps heavy-named dirs inside a checkout unless Git ignores them", () => {
    expect(scan(REPO, "./app", "dist/", DIR, "./app/vendor", DIR, "./vendor")).toEqual(["app/dist", "vendor"]);
    expect(scan(INSIDE, REPO, ".", "dist/", DIR, "./vendor")).toEqual(["dist"]);
  });

  it("stops at 64 KiB of paths and warns", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const paths = Array.from({ length: 65 }, (_, index) => String(index).padStart(2, "0").padEnd(1008, "x"));
    expect(scan(...paths.flatMap((entry) => [DIR, `./${entry}`]))).toEqual(paths.slice(0, 64));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("(65 found)"));
  });

  it("skips nothing and warns when the scan fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(listLocalSkippedBuildPaths("/nonexistent/paperclip-scan")).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("/nonexistent/paperclip-scan"));
  });
});
