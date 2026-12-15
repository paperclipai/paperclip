import { executionWorkspaces, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { workspaceSourceIdentities, withWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { localWorkspaceSourcePaths } from "./execution-workspace-source-roots.js";
import { withWorkspaceLockKeepalive } from "./native-runtime/native-workspace-lock-keepalive.js";

export type WorkspaceLockTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function acquireExecutionWorkspaceLifecycleLock(
  tx: WorkspaceLockTransaction,
  workspaceId: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${workspaceId}`}, 0))`,
  );
}

export async function withExecutionWorkspaceLifecycleLock<T>(
  db: Db,
  workspaceId: string,
  work: (tx: WorkspaceLockTransaction) => Promise<T>,
  // Only read-only lifecycle work can borrow this owner. Publish durable effects separately.
  sourceTransaction?: WorkspaceLockTransaction,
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
  const runLocked = async (tx: WorkspaceLockTransaction) => {
    await acquireExecutionWorkspaceLifecycleLock(tx, workspaceId);
    if ((projectIds.length || issueIds.length) && source) {
      const [fresh] = await tx.select({ companyId: executionWorkspaces.companyId, projectId: executionWorkspaces.projectId,
        providerType: executionWorkspaces.providerType, sourceIssueId: executionWorkspaces.sourceIssueId, cwd: executionWorkspaces.cwd, providerRef: executionWorkspaces.providerRef }).from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
      const freshRoots = fresh ? await Promise.all(localWorkspaceSourcePaths(fresh)
        .map(cwd => workspaceSourceIdentities(fresh.companyId, cwd))) : [];
      if (!fresh || fresh.companyId !== source.companyId || fresh.projectId !== source.projectId
        || fresh.providerType !== source.providerType || fresh.sourceIssueId !== source.sourceIssueId || !isDeepStrictEqual(freshRoots, sourceRoots)) {
        throw new Error("workspace_source_scope_changed");
      }
    }
    // The source scope already keeps this backend alive during provider calls.
    if (sourceTransaction) return work(tx);
    const rows = await tx.execute(
      sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`,
    );
    return withWorkspaceLockKeepalive(
      tx,
      Number(rows[0]?.idle_timeout_ms),
      () => work(tx),
    );
  };
  const workWithLifecycle = () => {
    if (!sourceTransaction) return withDedicatedDbConnection(db, connection => connection.transaction(runLocked));
    // Roll back only the lifecycle lock. Source admission continues after preparation, and a later
    // lifecycle operation on another connection must be able to acquire the same workspace.
    return sourceTransaction.transaction(async tx => {
      await tx.execute(sql`savepoint workspace_lifecycle_read`);
      const result = await runLocked(tx);
      await tx.execute(sql`rollback to savepoint workspace_lifecycle_read`);
      await tx.execute(sql`release savepoint workspace_lifecycle_read`);
      return result;
    });
  };
  return (projectIds.length || issueIds.length) && source
    ? withWorkspaceSourceLocks(db, { companyId: source.companyId, projectIds, issueIds }, workWithLifecycle)
    : workWithLifecycle();
}

export async function tryAcquireExecutionWorkspaceLifecycleLock(tx: WorkspaceLockTransaction, workspaceId: string) {
  const rows = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${workspaceId}`}, 0)) as acquired`);
  return rows[0]?.acquired === true;
}
