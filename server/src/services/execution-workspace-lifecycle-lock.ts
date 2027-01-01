import { executionWorkspaces, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { workspaceSourceIdentities, withWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { localWorkspaceSourcePaths } from "./execution-workspace-source-roots.js";
import {
  acquireAdvisoryLockOnHandle,
  tryAcquireAdvisoryLockOnHandle,
  withSingleAdvisoryLock,
} from "./session-advisory-lock.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function acquireExecutionWorkspaceLifecycleLock(
  tx: Transaction,
  workspaceId: string,
) {
  await acquireAdvisoryLockOnHandle(tx, `execution_workspace_lifecycle:${workspaceId}`);
}

export async function withExecutionWorkspaceLifecycleLock<T>(
  db: Db,
  workspaceId: string,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const [source] = await db.select({ companyId: executionWorkspaces.companyId, projectId: executionWorkspaces.projectId,
    providerType: executionWorkspaces.providerType, sourceIssueId: executionWorkspaces.sourceIssueId, cwd: executionWorkspaces.cwd, providerRef: executionWorkspaces.providerRef }).from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
  const sourceRoots = source ? await Promise.all(localWorkspaceSourcePaths(source)
    .map(cwd => workspaceSourceIdentities(source.companyId, cwd))) : [];
  const projectIds = [...new Set([...sourceRoots.flatMap(root => root.projectIds),
    source && ["local_fs", "git_worktree"].includes(source.providerType) ? source.projectId : null,
  ].filter((id): id is string => Boolean(id)))].sort();
  const issueIds = [...new Set([...sourceRoots.flatMap(root => root.issueIds),
    source && ["local_fs", "git_worktree"].includes(source.providerType) ? source.sourceIssueId : null,
  ].filter((id): id is string => Boolean(id)))].sort();
  const workWithLifecycle = () => withSingleAdvisoryLock(
    db,
    `execution_workspace_lifecycle:${workspaceId}`,
    {},
    async ({ lock }) => {
      if ((projectIds.length || issueIds.length) && source) {
        const [fresh] = await lock.select({ companyId: executionWorkspaces.companyId, projectId: executionWorkspaces.projectId,
          providerType: executionWorkspaces.providerType, sourceIssueId: executionWorkspaces.sourceIssueId, cwd: executionWorkspaces.cwd, providerRef: executionWorkspaces.providerRef }).from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
        const freshRoots = fresh ? await Promise.all(localWorkspaceSourcePaths(fresh)
          .map(cwd => workspaceSourceIdentities(fresh.companyId, cwd))) : [];
        if (!fresh || fresh.companyId !== source.companyId || fresh.projectId !== source.projectId
          || fresh.providerType !== source.providerType || fresh.sourceIssueId !== source.sourceIssueId || !isDeepStrictEqual(freshRoots, sourceRoots)) {
          throw new Error("workspace_source_scope_changed");
        }
      }
      return work(lock as unknown as Transaction);
    },
  );
  return (projectIds.length || issueIds.length) && source
    ? withWorkspaceSourceLocks(db, { companyId: source.companyId, projectIds, issueIds }, workWithLifecycle)
    : workWithLifecycle();
}

export async function tryAcquireExecutionWorkspaceLifecycleLock(tx: Transaction, workspaceId: string) {
  return tryAcquireAdvisoryLockOnHandle(tx, `execution_workspace_lifecycle:${workspaceId}`);
}
