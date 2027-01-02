import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { explainOnlineWorkspaceSource } from "../services/online-workspace-source.js";

const mocks = vi.hoisted(() => ({
  ordinary: { current: undefined as unknown },
  unreadableRoot: { current: undefined as string | undefined },
}));

vi.mock("../services/remote-workspace-migration-tree.js", async () => {
  const fs = await import("node:fs/promises");
  return {
    requiresOnlineOrdinarySource: vi.fn(async () => false),
    physicalPath: vi.fn(async (target: string) => fs.realpath(target)),
    inspectImportedWorkspaceSourcePaths: vi.fn(async () => []),
    explainOnlineOrdinarySource: vi.fn(async () => mocks.ordinary.current),
  };
});

vi.mock("../services/workspace-git-source-roots.js", async importOriginal => {
  const gitRoots = await importOriginal<typeof import("../services/workspace-git-source-roots.js")>();
  type Reader = typeof gitRoots.readWorkspaceGitSourceRoots;
  const unreadable = () => Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" });
  return {
    ...gitRoots,
    readWorkspaceGitSourceRoots: vi.fn(async (cwd: string, options?: Parameters<Reader>[1]) => {
      if (mocks.unreadableRoot.current && cwd === mocks.unreadableRoot.current) throw unreadable();
      return gitRoots.readWorkspaceGitSourceRoots(cwd, options);
    }),
    readNestedWorkspaceGitSourceRoots: vi.fn(async (cwd: string) =>
      gitRoots.readNestedWorkspaceGitSourceRoots(cwd)),
  };
});

vi.mock("../services/workspace-source-lock.js", async () => {
  const gitRoots = await import("../services/workspace-git-source-roots.js");
  return {
    workspaceSourceIdentities: vi.fn(async (_companyId: string, cwd: string) => {
      const git = await gitRoots.readWorkspaceGitSourceRoots(cwd, { ancestors: true });
      return { projectIds: [], issueIds: [], unownedPaths: [], git };
    }),
  };
});

afterEach(() => {
  mocks.ordinary.current = undefined;
  mocks.unreadableRoot.current = undefined;
});

type Workspace = Parameters<typeof explainOnlineWorkspaceSource>[1];

function workspaceAt(cwd: string): Workspace {
  return {
    id: "ws-1", companyId: "company-1", cwd, providerRef: null, providerType: "local_fs",
    sourceIssueId: "issue-1", projectId: null, mode: "isolated_workspace", status: "active",
    metadata: {}, repoUrl: null, branchName: null, strategyType: null,
  } as unknown as Workspace;
}

function ordinaryAt(root: string) {
  return { root, projectId: null, issueIds: ["issue-1"], workspaceIds: ["ws-1"], device: 0, inode: 0 };
}

const emptyDb = {
  select: () => ({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
  }),
} as never;

async function makeRepository(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, ".git", "objects"), { recursive: true });
  await fs.writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
}

describe("explainOnlineWorkspaceSource", () => {
  it("discovers nested repositories past an empty .git marker at the root", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-online-empty-"));
    try {
      await fs.mkdir(path.join(root, ".git"));
      await makeRepository(path.join(root, "service"));
      mocks.ordinary.current = ordinaryAt(root);

      const result = await explainOnlineWorkspaceSource(emptyDb, workspaceAt(root));
      if (!("unproven" in result)) throw new Error(`expected an unproven verdict, got ${JSON.stringify(result)}`);
      expect(result.unproven).toBe("self_excluded");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports the ordinary source when an empty .git marker hides no repository", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-online-plain-"));
    try {
      await fs.mkdir(path.join(root, ".git"));
      mocks.ordinary.current = ordinaryAt(root);

      const result = await explainOnlineWorkspaceSource(emptyDb, workspaceAt(root));
      expect("unproven" in result && result.unproven).toBe(false);
      if ("unproven" in result) return;
      expect(result.kind).toBe("ordinary");
      expect(result.issueIds).toEqual(["issue-1"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps nested discovery off when the root is a real repository", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-online-real-"));
    try {
      await makeRepository(root);
      await makeRepository(path.join(root, "service"));
      mocks.ordinary.current = ordinaryAt(root);

      const result = await explainOnlineWorkspaceSource(emptyDb, workspaceAt(root));
      if (!("unproven" in result)) throw new Error(`expected an unproven verdict, got ${JSON.stringify(result)}`);
      expect(result.unproven).toBe("self_excluded");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports an unreadable root marker through the identity checks instead of failing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-online-eacces-"));
    try {
      await makeRepository(root);
      await makeRepository(path.join(root, "service"));
      mocks.ordinary.current = ordinaryAt(root);
      mocks.unreadableRoot.current = root;

      const result = await explainOnlineWorkspaceSource(emptyDb, workspaceAt(root));
      if (!("unproven" in result)) throw new Error(`expected an unproven verdict, got ${JSON.stringify(result)}`);
      expect(result.unproven).toBe("git_identity_unreadable");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
