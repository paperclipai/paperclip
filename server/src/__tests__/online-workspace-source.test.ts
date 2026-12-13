import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { explainOnlineWorkspaceSource } from "../services/online-workspace-source.js";

/** The ordinary-source verdict each test hands the caller through the mock. */
const mocks = vi.hoisted(() => ({ ordinary: { current: undefined as unknown } }));

vi.mock("../services/remote-workspace-migration-tree.js", async () => {
  const fs = await import("node:fs/promises");
  return {
    requiresOnlineOrdinarySource: vi.fn(async () => false),
    physicalPath: vi.fn(async (target: string) => fs.realpath(target)),
    inspectImportedWorkspaceSourcePaths: vi.fn(async () => []),
    explainOnlineOrdinarySource: vi.fn(async () => mocks.ordinary.current),
  };
});

// The identities answer with real Git facts for the directory they are asked
// about, so the nested-source fingerprint check proves against real metadata.
vi.mock("../services/workspace-source-lock.js", async () => {
  const gitRoots = await vi.importActual<typeof import("../services/workspace-git-source-roots.js")>(
    "../services/workspace-git-source-roots.js",
  );
  return {
    workspaceSourceIdentities: vi.fn(async (_companyId: string, cwd: string) => {
      const git = await gitRoots.readWorkspaceGitSourceRoots(cwd, { ancestors: true });
      return { projectIds: [], issueIds: [], unownedPaths: [], git };
    }),
  };
});

afterEach(() => { mocks.ordinary.current = undefined; });

type Workspace = Parameters<typeof explainOnlineWorkspaceSource>[1];

/** A workspace rooted at `cwd`, with the fields the explanation path reads. */
function workspaceAt(cwd: string): Workspace {
  return {
    id: "ws-1", companyId: "company-1", cwd, providerRef: null, providerType: "local_fs",
    sourceIssueId: "issue-1", projectId: null, mode: "isolated_workspace", status: "active",
    metadata: {}, repoUrl: null, branchName: null, strategyType: null,
  } as unknown as Workspace;
}

/** An ordinary verdict for `root`, as the tree explainer would prove it. */
function ordinaryAt(root: string) {
  return { root, projectId: null, issueIds: ["issue-1"], workspaceIds: ["ws-1"], device: 0, inode: 0 };
}

/** The query chains the explanation path runs both answer with no rows. */
const emptyDb = {
  select: () => ({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
  }),
} as never;

/** A minimal repository layout the source-root reader accepts as real Git metadata. */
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

      // The empty marker is not a repository; the nested one carries the source.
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

      // The root repository decides; the nested one stays undiscovered.
      const result = await explainOnlineWorkspaceSource(emptyDb, workspaceAt(root));
      if (!("unproven" in result)) throw new Error(`expected an unproven verdict, got ${JSON.stringify(result)}`);
      expect(result.unproven).toBe("self_excluded");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
