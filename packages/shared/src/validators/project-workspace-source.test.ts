import { describe, expect, it } from "vitest";
import { createProjectWorkspaceSchema, isProjectWorkspaceSourceConfigured } from "./project.js";

describe("isProjectWorkspaceSourceConfigured", () => {
  it.each([
    [{ cwd: "/work/repo" }, true],
    [{ repoUrl: "https://github.com/example/repo" }, true],
    [{ cwd: "  ", repoUrl: null }, false],
    [{}, false],
    [{ sourceType: "remote_managed", remoteWorkspaceRef: "remote-1" }, true],
    [{ sourceType: "remote_managed", repoUrl: "https://github.com/example/repo" }, true],
    [{ sourceType: "remote_managed", cwd: "/work/repo" }, false],
    [{ sourceType: "git_repo", remoteWorkspaceRef: "remote-1" }, false],
  ] as const)("%j -> %s", (source, expected) => {
    expect(isProjectWorkspaceSourceConfigured(source)).toBe(expected);
    expect(createProjectWorkspaceSchema.safeParse(source).success).toBe(expected);
  });
});
