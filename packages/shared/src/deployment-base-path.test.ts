import { describe, expect, it } from "vitest";
import {
  normalizeDeploymentBasePath,
  stripDeploymentBasePath,
  withDeploymentBasePath,
} from "./deployment-base-path.js";

describe("deployment base path", () => {
  it("prefixes an application path that begins with the same segment", () => {
    const path = "/api/health?detail=1";
    const deployedPath = withDeploymentBasePath(path, "/api");
    expect(deployedPath).toBe("/api/api/health?detail=1");
    expect(stripDeploymentBasePath(deployedPath, "/api")).toBe(path);
  });

  it("preserves external URLs and fragments", () => {
    expect(withDeploymentBasePath("//example.com/path", "/paperclip")).toBe("//example.com/path");
    expect(withDeploymentBasePath("https://example.com/path", "/paperclip")).toBe("https://example.com/path");
    expect(withDeploymentBasePath("#details", "/paperclip")).toBe("#details");
  });

  it("normalizes deployment prefixes and rejects malformed paths", () => {
    expect(normalizeDeploymentBasePath(undefined)).toBe("");
    expect(normalizeDeploymentBasePath("/")).toBe("");
    expect(normalizeDeploymentBasePath(" /tools/paperclip/ ")).toBe("/tools/paperclip");
    for (const invalid of ["//x", "x", "/a/../b", "/a//b", "/a?x"]) {
      expect(() => normalizeDeploymentBasePath(invalid)).toThrow("PAPERCLIP_BASE_PATH");
    }
  });

  it("normalizes the exact deployment path without dropping its query", () => {
    expect(stripDeploymentBasePath("/paperclip", "/paperclip")).toBe("/");
    expect(stripDeploymentBasePath("/paperclip?x=1", "/paperclip")).toBe("/?x=1");
    expect(stripDeploymentBasePath("/paperclips/api", "/paperclip")).toBe("/paperclips/api");
  });
});
