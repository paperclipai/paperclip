import { describe, expect, it, vi } from "vitest";

const companyId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";
const now = new Date("2026-01-01T00:00:00Z");
const row = (id: string, repoUrl: string | null, metadata: Record<string, unknown> | null, isPrimary = false) => ({
  id, companyId, projectId, name: id, cwd: null, repoUrl, repoRef: "main", defaultRef: "main",
  isPrimary, metadata, createdAt: now, updatedAt: now,
});
const rows = [
  row("primary", "https://github.com/Abc/Def.git", { githubRepositoryId: "42" }, true),
  row("unverified", "git@github.com:abc/other.git", null),
  row("local", null, null),
];
const project = {
  id: projectId, companyId, name: "Project", createdAt: now, updatedAt: now, primaryWorkspace: rows[0],
  codebase: { effectiveLocalFolder: null, repoUrl: rows[0].repoUrl, repoRef: "main", defaultRef: "main" },
};

vi.mock("../services/projects.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/projects.js")>()),
  projectService: () => ({
    getById: vi.fn(async () => project),
    listWorkspaces: vi.fn(async () => rows),
  }),
}));
vi.mock("../services/issues.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issues.js")>()),
  issueService: () => ({ getById: vi.fn(async () => ({ id: "issue", companyId, projectId })) }),
}));

const { buildHostServices } = await import("../services/plugin-host-services.js");

describe("plugin workspace repository identity", () => {
  const services = buildHostServices({} as never, "plugin-record-id", "test.plugin", {
    forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn() }),
  } as never);

  it("normalizes the URL and passes only Core's recorded GitHub ID", async () => {
    const listed = await services.projects.listWorkspaces({ projectId, companyId });
    expect(listed.map((workspace) => [workspace.id, workspace.repository])).toEqual([
      ["primary", { host: "github.com", path: "abc/def", canonicalUrl: "https://github.com/abc/def", hostRepoId: "42" }],
      ["unverified", { host: "github.com", path: "abc/other", canonicalUrl: "https://github.com/abc/other", hostRepoId: null }],
      ["local", null],
    ]);
    // The raw URL is unchanged for plugins that read it directly.
    expect(listed[0].repoUrl).toBe("https://github.com/Abc/Def.git");
  });

  it("reports the same identity for primary and issue workspaces", async () => {
    const expected = { host: "github.com", path: "abc/def", canonicalUrl: "https://github.com/abc/def", hostRepoId: "42" };
    expect((await services.projects.getPrimaryWorkspace({ projectId, companyId }))?.repository).toEqual(expected);
    expect((await services.projects.getWorkspaceForIssue({ issueId: "issue", companyId }))?.repository).toEqual(expected);
  });
});
