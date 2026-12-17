import { promises as fs } from "node:fs";
import path from "node:path";
import { and, desc, eq, sql } from "drizzle-orm";
import { executionWorkspaces, type Db } from "@paperclipai/db";
import { throwIfRepositoryUnavailable, withRepositoryNotices } from "@paperclipai/adapter-utils/server-git";
import { prepareServerRepository, type RestartedBranch } from "@paperclipai/adapter-utils/server-git-replace";
import { logger } from "../middleware/logger.js";
import { getStorageService } from "../storage/index.js";
import { isStorageUnavailableError } from "../storage/storage-unavailable.js";
import type { StorageService } from "../storage/types.js";
import { importRestorePoint } from "./git-restore-point.js";
import { loadGitRestorePoint, readRestorePointObject, validateGitRestorePointRef, type GitRestorePointRef } from "./git-restore-point-storage.js";
import { hostCommandsRestricted, assertRepositorySourceAllowed } from "./managed-sandbox-host-floor.js";
import { sanitizeRuntimeServiceBaseEnv } from "./runtime-service-env.js";
import { serverGit } from "./server-git.js";
import type { GitRemoteAuthProvider } from "./workspace-runtime.js";

const CLONE_TIMEOUT_MS = 10 * 60_000;
const MAX_SAVES = 20;
const SAVES_TIMEOUT_MS = 5 * 60_000;

export type TaskRepositoryInput = {
  db?: Db | null;
  companyId: string;
  cwd: string;
  repoUrl: string | null;
  branchName?: string | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  storage?: StorageService;
};

type SavedCheckout = { source?: { repoUrl?: string }; name?: string; restorePoint?: GitRestorePointRef };
type SavedRecipe = { repoUrl?: string; branchName?: string; restorePoint?: GitRestorePointRef; contents?: { checkouts?: SavedCheckout[] } };

async function createRepository(folder: string, input: TaskRepositoryInput): Promise<void> {
  await fs.mkdir(path.dirname(folder), { recursive: true });
  if (!input.repoUrl) {
    await serverGit(["init", "--quiet", "--initial-branch=main", "--", folder], { timeout: 30_000 });
    return;
  }
  await assertRepositorySourceAllowed(input.repoUrl);
  const auth = await input.resolveGitAuth?.(input.repoUrl) ?? null;
  await serverGit([...(auth?.configArgs ?? []), "clone", "--quiet", "--no-checkout", "--no-hardlinks", "--", input.repoUrl, folder], {
    env: { ...sanitizeRuntimeServiceBaseEnv(process.env), GIT_TERMINAL_PROMPT: "0", ...(auth?.env ?? {}) },
    timeout: CLONE_TIMEOUT_MS,
  });
}

async function addSave(input: { folder: string; storage: StorageService; workspace: { id: string; companyId: string }; value: GitRestorePointRef; name?: string }): Promise<boolean> {
  const { folder, storage, workspace, value, name } = input;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { payload } = await loadGitRestorePoint({ storage, workspace, ref: validateGitRestorePointRef(value, workspace, name) });
      await importRestorePoint({ repositoryCwd: folder, payload });
      return true;
    } catch (error) {
      throwIfRepositoryUnavailable(error);
      const isReadable = await readRestorePointObject(storage, workspace.companyId, value.objectKey).then(() => true, (cause: unknown) => {
        if (isStorageUnavailableError(cause)) throw cause;
        return false;
      });
      if (isReadable && attempt === 1) continue;
      logger.warn({ err: error, executionWorkspaceId: workspace.id }, "a saved workspace could not be used to repair a repository");
      return false;
    }
  }
}

async function addSavedCommits(folder: string, isComplete: () => Promise<boolean>, input: TaskRepositoryInput): Promise<void> {
  if (!input.db || !input.repoUrl) return;
  const rows = await input.db.select({ id: executionWorkspaces.id, companyId: executionWorkspaces.companyId,
    recipe: sql<SavedRecipe | null>`${executionWorkspaces.metadata}->'gitCacheRestoration'` }).from(executionWorkspaces)
    .where(and(eq(executionWorkspaces.companyId, input.companyId), sql`(${executionWorkspaces.metadata}->'gitCacheRestoration'->>'repoUrl' = ${input.repoUrl}
      or ${executionWorkspaces.metadata}->'gitCacheRestoration'->'contents'->'checkouts' @> ${JSON.stringify([{ source: { repoUrl: input.repoUrl } }])}::jsonb)`))
    .orderBy(sql`${executionWorkspaces.cwd} = ${input.cwd} or ${executionWorkspaces.providerRef} = ${input.cwd} desc nulls last`, desc(executionWorkspaces.lastUsedAt)).limit(MAX_SAVES);
  const storage = input.storage ?? getStorageService();
  const deadline = Date.now() + SAVES_TIMEOUT_MS;
  for (const workspace of rows) {
    const saved = [
      ...workspace.recipe?.repoUrl === input.repoUrl ? [{ ref: workspace.recipe.restorePoint, name: undefined }] : [],
      ...(workspace.recipe?.contents?.checkouts ?? []).filter((checkout) => checkout.source?.repoUrl === input.repoUrl).map((checkout) => ({ ref: checkout.restorePoint, name: checkout.name })),
    ];
    for (const { ref: value, name } of saved) {
      if (Date.now() > deadline) return;
      if (!value || value.expiredAt) continue;
      if (!await addSave({ folder, storage, workspace, value, name })) continue;
      if (await isComplete()) return;
    }
  }
}

async function saveNewBranches(branches: readonly RestartedBranch[], input: TaskRepositoryInput): Promise<void> {
  if (!input.db) return;
  const real = (folder: string) => fs.realpath(folder).catch(() => path.resolve(folder));
  for (const { folder, from, to } of branches) {
    if (!from) continue;
    const rows = await input.db.select({ id: executionWorkspaces.id, cwd: executionWorkspaces.cwd, providerRef: executionWorkspaces.providerRef }).from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.companyId, input.companyId), eq(executionWorkspaces.branchName, from)));
    const actual = await real(folder);
    for (const row of rows) {
      const place = row.providerRef ?? row.cwd;
      if (!place || await real(place) !== actual) continue;
      await input.db.update(executionWorkspaces).set({ branchName: to, updatedAt: new Date(),
        metadata: sql`case when ${executionWorkspaces.metadata} ? 'gitCacheRestoration'
          then jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration,branchName}', to_jsonb(${to}::text)) else ${executionWorkspaces.metadata} end`,
      }).where(and(eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.branchName, from)));
    }
  }
}

export async function prepareTaskRepository(input: TaskRepositoryInput): Promise<void> {
  if (!await hostCommandsRestricted()) return;
  if (!(await fs.stat(input.cwd).catch(() => null))?.isDirectory()) return;
  await prepareServerRepository({
    cwd: input.cwd,
    repoUrl: input.repoUrl,
    branchName: input.branchName,
    create: (folder) => createRepository(folder, input),
    ...(input.db ? {
      addSaved: (folder: string, isComplete: () => Promise<boolean>) => addSavedCommits(folder, isComplete, input),
      onBranchesRestarted: (branches: readonly RestartedBranch[]) => saveNewBranches(branches, input),
    } : {}),
  });
}

export async function readPreparedBranch(db: Db, companyId: string, id: string) {
  const [row] = await db.select({ branchName: executionWorkspaces.branchName, metadata: executionWorkspaces.metadata }).from(executionWorkspaces)
    .where(and(eq(executionWorkspaces.id, id), eq(executionWorkspaces.companyId, companyId)));
  return row ?? null;
}

export async function collectRepositoryNotices<T>(notices: string[], work: () => Promise<T>): Promise<T> {
  return await withRepositoryNotices((message) => { notices.push(message.trim().replace(/^\[paperclip\] /, "")); }, work);
}
