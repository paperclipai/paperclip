import { promises as fs } from "node:fs";
import { and, eq } from "drizzle-orm";
import { executionWorkspaces, type Db } from "@paperclipai/db";
import { withRepositoryNotices } from "@paperclipai/adapter-utils/server-git";
import { SaveUnusableError, prepareServerRepository } from "@paperclipai/adapter-utils/server-git-replace";
import { logger } from "../middleware/logger.js";
import { getStorageService } from "../storage/index.js";
import type { StorageService } from "../storage/types.js";
import { isStorageUnavailableError } from "../storage/storage-unavailable.js";
import { RestorePointRestoreFailure, importRestorePoint } from "./git-restore-point.js";
import { loadGitRestorePoint, validateGitRestorePointRef, type GitRestorePointRef } from "./git-restore-point-storage.js";
import { GitCacheRestorationFailure } from "./git-workspace-restoration.js";
import { projectRepositoryIdentity } from "./managed-project-checkout-name.js";
import { hostCommandsRestricted, assertRepositorySourceAllowed } from "./managed-sandbox-host-floor.js";
import { sanitizeRuntimeServiceBaseEnv } from "./runtime-service-env.js";
import { serverGit } from "./server-git.js";
import type { GitRemoteAuthProvider } from "./workspace-runtime.js";

const SAVE_ATTEMPTS = 2;

export type TaskRepositoryInput = {
  companyId: string;
  cwd: string;
  repoUrl: string | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  own?: OwnTaskRepository | null;
};
export type OwnTaskRepository = { folder: string; branchName: string | null; saved?: { db: Db; executionWorkspaceId: string; storage?: StorageService } };

export async function ownTaskRepository(workspace: { mode?: string | null; strategyType?: string | null; branchName?: string | null }, folder: string,
  bases: readonly (string | null | undefined)[], saved?: OwnTaskRepository["saved"]): Promise<OwnTaskRepository | null> {
  if (workspace.mode !== "isolated_workspace" || workspace.strategyType !== "git_worktree") return null;
  const place = async (name: string) => await fs.realpath(name).catch(() => name);
  const own = await place(folder);
  for (const base of bases) if (base && await place(base) === own) return null;
  return { folder, branchName: workspace.branchName ?? null, saved };
}

async function createRepository(folder: string, signal: AbortSignal, input: TaskRepositoryInput): Promise<void> {
  if (!input.repoUrl) {
    await serverGit(["init", "--quiet", "--", folder], { signal, killSignal: "SIGKILL" });
    return;
  }
  await assertRepositorySourceAllowed(input.repoUrl);
  const auth = await input.resolveGitAuth?.(input.repoUrl) ?? null;
  await serverGit([...(auth?.configArgs ?? []), "clone", "--quiet", "--no-checkout", "--no-hardlinks", "--", input.repoUrl, folder], {
    env: { ...sanitizeRuntimeServiceBaseEnv(process.env), GIT_TERMINAL_PROMPT: "0", ...(auth?.env ?? {}) }, signal, killSignal: "SIGKILL",
  });
}

async function addOwnSave(folder: string, signal: AbortSignal, { companyId, repoUrl, own }: TaskRepositoryInput): Promise<string | null> {
  const saved = own!.saved;
  const [row] = await saved!.db.select({ id: executionWorkspaces.id, companyId: executionWorkspaces.companyId, metadata: executionWorkspaces.metadata }).from(executionWorkspaces)
    .where(and(eq(executionWorkspaces.id, saved!.executionWorkspaceId), eq(executionWorkspaces.companyId, companyId)));
  const recipe = row?.metadata?.gitCacheRestoration as { repoUrl?: string; restorePoint?: GitRestorePointRef } | undefined;
  if (!row || !recipe?.restorePoint || recipe.restorePoint.expiredAt || recipe.repoUrl !== repoUrl) return null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const ref = validateGitRestorePointRef(recipe.restorePoint, row);
      const { payload } = await loadGitRestorePoint({ storage: saved!.storage ?? getStorageService(), workspace: row, ref, signal });
      return (await importRestorePoint({ repositoryCwd: folder, payload, signal })).head;
    } catch (error) {
      if (!(error instanceof RestorePointRestoreFailure) || signal.aborted) throw error;
      if (isStorageUnavailableError(error.cause)) throw error.cause;
      if (attempt < SAVE_ATTEMPTS) continue;
      logger.warn({ err: error, executionWorkspaceId: row.id }, "the saved workspace could not be used for a new repository");
      throw new SaveUnusableError(Object.assign(new GitCacheRestorationFailure(), {
        cause: error, message: "The last save of this task is damaged, so Paperclip could not restore its commits. The old Git folder and the save are unchanged.",
      }));
    }
  }
}

export async function prepareTaskRepository(input: TaskRepositoryInput): Promise<void> {
  if (!await hostCommandsRestricted()) return;
  if (!(await fs.stat(input.cwd).catch(() => null))?.isDirectory()) return;
  await prepareServerRepository({
    cwd: input.cwd, repoUrl: input.repoUrl,
    isSameAddress: (left, right) => projectRepositoryIdentity(left) === projectRepositoryIdentity(right),
    create: (folder, signal) => createRepository(folder, signal, input),
    own: input.own ? { ...input.own, ...(input.own.saved ? { addSaved: (folder: string, signal: AbortSignal) => addOwnSave(folder, signal, input) } : {}) } : null,
  });
}

export async function collectRepositoryNotices<T>(notices: string[], work: () => Promise<T>): Promise<T> {
  return await withRepositoryNotices((message) => { notices.push(message.trim().replace(/^\[paperclip\] /, "")); }, work);
}
