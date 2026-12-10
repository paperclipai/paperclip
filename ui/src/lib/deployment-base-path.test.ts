import { describe, expect, it } from "vitest";
import {
  stripDeploymentBasePath,
  withDeploymentBasePath,
} from "../../../packages/shared/src/deployment-base-path";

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
});
