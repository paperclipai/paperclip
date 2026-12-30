import { describe, expect, it } from "vitest";
import {
  createProjectSchema, createProjectWorkspaceSchema, isProjectWorkspaceSourceConfigured, updateProjectWorkspaceSchema,
} from "./project.js";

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

describe("project workspace folder", () => {
  const messages = (result: { error?: { issues: Array<{ message: string }> } }) =>
    result.error?.issues.map((issue) => issue.message).join("\n") ?? "";

  it.each(["acorn-field-notes", "./site", "../site", "~/site", "C:site"])("refuses %s and says what to do instead", (cwd) => {
    for (const result of [
      createProjectSchema.safeParse({ name: "Acorn Field Notes", workspace: { cwd } }),
      createProjectWorkspaceSchema.safeParse({ cwd, repoUrl: "https://github.com/example/repo" }),
      updateProjectWorkspaceSchema.safeParse({ cwd }),
    ]) {
      expect(result.success).toBe(false);
      expect(messages(result)).toContain("must be a full path");
      expect(messages(result)).toContain("omit workspace");
    }
  });

  it.each(["/work/site", " /work/site ", "C:\\work\\site", "C:/work/site", "\\\\server\\share"])("accepts %s", (cwd) => {
    expect(createProjectWorkspaceSchema.safeParse({ cwd }).success).toBe(true);
    expect(updateProjectWorkspaceSchema.safeParse({ cwd }).success).toBe(true);
  });

  it("still lets a saved folder be cleared or left unchanged", () => {
    expect(updateProjectWorkspaceSchema.safeParse({ cwd: null }).success).toBe(true);
    expect(updateProjectWorkspaceSchema.safeParse({ name: "Site" }).success).toBe(true);
    expect(createProjectWorkspaceSchema.safeParse({ cwd: "  ", repoUrl: "https://github.com/example/repo" }).success).toBe(true);
  });

  it("tells a caller that names no folder to omit workspace", () => {
    const result = createProjectSchema.safeParse({ name: "Acorn Field Notes", workspace: { kind: "task_directory" } });
    expect(messages(result)).toContain("omit workspace");
    expect(createProjectSchema.safeParse({ name: "Acorn Field Notes" }).success).toBe(true);
  });
});
