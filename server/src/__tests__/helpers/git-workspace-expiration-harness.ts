import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaces,
  issues,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./external-test-database.js";
import { resolveManagedProjectWorkspaceDir } from "../../home-paths.js";
import { materializeManagedProjectWorkspace } from "../../services/managed-repository-checkout.js";
import { materializeIsolatedRemoteWorkspaceSource } from "../../services/isolated-remote-workspace-source.js";
import { realizeExecutionWorkspace } from "../../services/workspace-runtime.js";
import { executionWorkspaceService } from "../../services/execution-workspaces.js";
import { prepareProjectRepositoryWorkspaces } from "../../services/heartbeat/workspaces.js";
import { expireReconstructableGitWorkspace } from "../../services/git-workspace-expiration.js";
import { gitCacheExpirationLockLocations, readGitCacheExpiration } from "../../services/git-workspace-restoration.js";

export const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
  GIT_TERMINAL_PROMPT: "0",
};

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const exists = (target: string) => fs.lstat(target).then(() => true, () => false);

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_GIT_EXPIRATION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
export const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

export let db: ReturnType<typeof createDb>;
let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
export let root: string;

export function useGitWorkspaceExpirationHarness() {
  const previousHome = process.env.PAPERCLIP_HOME;
  const previousInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else database = await startEmbeddedPostgresTestDatabase("git-cache-expiration-");
    db = createDb(external ?? database.connectionString);
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-expiration-"));
    process.env.PAPERCLIP_HOME = path.join(root, "home");
    process.env.PAPERCLIP_INSTANCE_ID = "default";
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (previousInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previousInstance;
    await db.$client.end({ timeout: 1 });
    await database?.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });
}

export async function fixture(managed = false, nested = false, withProject = managed) {
  const companyId = randomUUID();
  const issueId = randomUUID();
  const workspaceId = randomUUID();
  const location = path.join(root, companyId);
  const source = path.join(location, "author");
  const remote = path.join(location, "remote.git");
  await fs.mkdir(source, { recursive: true });
  git(source, "init", "--initial-branch=main");
  await fs.writeFile(path.join(source, "marker.txt"), "commit A\n");
  await fs.writeFile(
    path.join(source, ".gitignore"),
    "node_modules/\nprivate-notes/\n.claude/settings.local.json\n",
  );
  git(source, "add", ".");
  git(source, "commit", "-m", "A");
  const commitA = git(source, "rev-parse", "HEAD");
  git(location, "clone", "--bare", source, remote);
  git(source, "remote", "add", "origin", remote);
  await db
    .insert(companies)
    .values({ id: companyId, name: "Git expiration fixture", issuePrefix: `GC${companyId.slice(0, 6)}` });
  await db
    .insert(issues)
    .values({
      id: issueId,
      companyId,
      title: "Finished task",
      status: "done",
      completedAt: new Date(Date.now() - 48 * 3_600_000),
    });
  const repoUrl = pathToFileURL(remote).href;
  const projectId = withProject ? randomUUID() : null;
  if (projectId) await db.insert(projects).values({ id: projectId, companyId, name: "Fixture project" });
  const baseCwd = managed
    ? (
        await materializeManagedProjectWorkspace(
          resolveManagedProjectWorkspaceDir({ companyId, projectId: projectId!, repoName: "remote" }),
          { repoUrl },
        )
      ).cwd
    : await materializeIsolatedRemoteWorkspaceSource({
        companyId,
        issueId,
        repoUrl,
        resolveGitAuth: async () => null,
      });
  const base = {
    baseCwd,
    source: "task_session" as const,
    projectId: null,
    workspaceId: null,
    repoUrl,
    repoRef: "origin/main",
  };
  const workspace = await realizeExecutionWorkspace({
    base,
    issue: { id: issueId, identifier: "GC-1", title: "Fixture" },
    agent: { id: null, name: "Fixture", companyId },
    config: {
      workspaceStrategy: {
        type: "git_worktree",
        branchTemplate: "fixture-task",
        worktreeParentDir: nested ? path.join(baseCwd, ".paperclip", "worktrees") : path.join(location, "worktrees"),
        baseRef: "origin/main",
      },
    },
    skipHostProvision: true,
  });
  await db.insert(executionWorkspaces).values({
    id: workspaceId,
    companyId,
    projectId,
    sourceIssueId: issueId,
    mode: "isolated_workspace",
    strategyType: "git_worktree",
    name: "Fixture",
    status: "active",
    providerType: "local_fs",
    cwd: workspace.cwd,
    providerRef: workspace.cwd,
    repoUrl,
    baseRef: "origin/main",
    branchName: workspace.branchName,
    metadata: {
      createdByRuntime: workspace.branchCreatedByRuntime,
      gitBranchOwnershipVersion: 1,
      baseRefSha: workspace.baseRefSha,
      ...(managed
        ? {}
        : {
            isolatedRemoteSource: {
              schema: "paperclip.isolated-remote-source.v1",
              companyId,
              issueId,
              repoUrl,
            },
          }),
    },
  });
  await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, issueId));
  const row = () =>
    db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, workspaceId))
      .then((rows) => rows[0]!);
  const expire = async (options: Partial<Parameters<typeof expireReconstructableGitWorkspace>[2]> = {}) =>
    expireReconstructableGitWorkspace(db, await row(), { dryRun: false, expireBase: true, now: new Date(), ...options });
  const reopen = (company = companyId) =>
    executionWorkspaceService(db).reopenClosedIsolatedExecutionWorkspaceForIssue({
      workspaceId,
      issue: { id: issueId, companyId: company, projectId: null },
      actor: { actorType: "user", agentId: null },
      authorizationActor: { type: "board", source: "local_implicit", isInstanceAdmin: true },
    });
  const advance = async () => {
    await fs.writeFile(path.join(source, "marker.txt"), "commit B\n");
    git(source, "add", ".");
    git(source, "commit", "-m", "B");
    git(source, "push", "origin", "main");
    return git(source, "rev-parse", "HEAD");
  };
  return {
    companyId,
    projectId,
    issueId,
    workspaceId,
    cwd: workspace.cwd,
    baseCwd,
    base,
    remote,
    source,
    commitA,
    row,
    expire,
    reopen,
    advance,
  };
}

export async function nestedFixture(managed = true, shared = false) {
  const f = await fixture(managed, !managed, true);
  const nestedSource = path.join(path.dirname(f.source), "nested-author");
  const nestedRemote = path.join(path.dirname(f.source), "nested.git");
  await fs.mkdir(nestedSource);
  git(nestedSource, "init", "--initial-branch=main");
  await fs.writeFile(path.join(nestedSource, "nested.txt"), "nested A\n");
  await fs.writeFile(path.join(nestedSource, ".gitignore"), ".claude/settings.local.json\n");
  git(nestedSource, "add", ".");
  git(nestedSource, "commit", "-m", "Nested A");
  const nestedA = git(nestedSource, "rev-parse", "HEAD");
  git(path.dirname(nestedSource), "clone", "--bare", nestedSource, nestedRemote);
  const [source] = await db
    .insert(projectWorkspaces)
    .values({
      companyId: f.companyId,
      projectId: f.projectId!,
      name: "Nested repository",
      repoUrl: pathToFileURL(nestedRemote).href,
      repoRef: "main",
    })
    .returning();
  const preparation = {
    cwd: f.cwd,
    anchorRepoUrl: f.base.repoUrl,
    workspaces: [source!],
    resolveGitAuth: async () => null,
    ...(shared ? { sharedBase: { companyId: f.companyId, projectId: f.projectId! } } : {}),
  };
  const [nested] = await prepareProjectRepositoryWorkspaces(preparation);
  const settings = Buffer.from(
    '{"permissions":{"allow":["Read(/user/path)"]},"env":{"LOCAL_SETTING":"preserve-me"}}\n',
  );
  const settingsPath = path.join(f.cwd, ".claude/settings.local.json");
  await fs.mkdir(path.dirname(settingsPath));
  await fs.writeFile(settingsPath, settings, { mode: 0o600 });
  const nestedSettingsPath = path.join(nested!.cwd, ".claude/settings.local.json");
  await fs.mkdir(path.dirname(nestedSettingsPath));
  await fs.writeFile(nestedSettingsPath, settings, { mode: 0o640 });
  return {
    ...f,
    nestedSource,
    nestedRemote,
    nestedA,
    preparation,
    nested: nested!,
    settings,
    settingsPath,
    nestedSettingsPath,
    sharedBase: resolveManagedProjectWorkspaceDir({
      companyId: f.companyId,
      projectId: f.projectId!,
      repoName: "nested",
    }),
  };
}

export async function crashWithExpirationLocks(
  f: Awaited<ReturnType<typeof nestedFixture>>,
  beforePublication = false,
) {
  expect(
    await f.expire({
      beforeDelete: async () => {
        throw new Error("stop_before_locks");
      },
    }),
  ).toMatchObject({ expired: false, skipReason: "stop_before_locks" });
  const row = await f.row();
  const locations = await gitCacheExpirationLockLocations(row);
  const token = readGitCacheExpiration(row)!.lockToken!;
  const module = new URL("../../services/git-workspace-expiration-locks.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      createRequire(import.meta.url).resolve("tsx"),
      "--input-type=module",
      "-e",
      `
      import fs from 'node:fs/promises';
      import { acquireGitExpirationLocks } from ${JSON.stringify(module)};
      ${beforePublication ? "fs.link = async () => process.exit(71);" : ""}
      await acquireGitExpirationLocks(${JSON.stringify(locations)}, ${JSON.stringify(token)});
      process.exit(71);
    `,
    ],
    { encoding: "utf8" },
  );
  expect(child.stderr).toBe("");
  expect(child.status).toBe(71);
  return locations;
}
