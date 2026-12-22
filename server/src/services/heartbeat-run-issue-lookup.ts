import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

type QueryExecutor = Pick<Db, "execute">;

export function latestHeartbeatRunIdForIssueSubquery(
  companyId: string,
  issueId: string,
): SQL {
  return sql`
    select candidate.id
    from (
      (
        select id, created_at
        from heartbeat_runs
        where company_id = ${companyId}::uuid
          and native_issue_id is not null
          and native_issue_id = ${issueId}::uuid
        order by created_at desc, id desc
        limit 1
      )
      union all
      (
        select id, created_at
        from heartbeat_runs
        where company_id = ${companyId}::uuid
          and issue_id = ${issueId}::uuid
        order by created_at desc, id desc
        limit 1
      )
      union all
      (
        select id, created_at
        from heartbeat_runs
        where company_id = ${companyId}::uuid
          and coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') = ${issueId}
        order by created_at desc, id desc
        limit 1
      )
    ) as candidate
    order by candidate.created_at desc, candidate.id desc
    limit 1
  `;
}

export function latestHeartbeatRunIdByContextOrNativeSubquery(
  companyId: string,
  issueId: string,
): SQL {
  return sql`
    select candidate.id
    from (
      (
        select id, created_at
        from heartbeat_runs
        where company_id = ${companyId}::uuid
          and coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') = ${issueId}
        order by created_at desc, id desc
        limit 1
      )
      union all
      (
        select id, created_at
        from heartbeat_runs
        where company_id = ${companyId}::uuid
          and native_issue_id is not null
          and native_issue_id = ${issueId}::uuid
          and coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') is null
        order by created_at desc, id desc
        limit 1
      )
    ) as candidate
    order by candidate.created_at desc, candidate.id desc
    limit 1
  `;
}

export async function findLatestHeartbeatRunIdForIssue(
  dbOrTx: QueryExecutor,
  companyId: string,
  issueId: string,
): Promise<string | null> {
  const rows = await dbOrTx.execute<{ id: string }>(
    latestHeartbeatRunIdForIssueSubquery(companyId, issueId),
  );
  return rows[0]?.id ?? null;
}

export async function findLatestHeartbeatRunIdByContextOrNative(
  dbOrTx: QueryExecutor,
  companyId: string,
  issueId: string,
): Promise<string | null> {
  const rows = await dbOrTx.execute<{ id: string }>(
    latestHeartbeatRunIdByContextOrNativeSubquery(companyId, issueId),
  );
  return rows[0]?.id ?? null;
}

export async function hasRunningHeartbeatRunForIssue(
  dbOrTx: QueryExecutor,
  input: {
    companyId: string;
    issueId: string;
    excludeRunId?: string;
    executionRunId?: string | null;
    includeIssueIdColumn?: boolean;
  },
): Promise<boolean> {
  const excludeClause = input.excludeRunId
    ? sql`and id <> ${input.excludeRunId}::uuid`
    : sql``;
  const branches: SQL[] = [
    sql`(
      select id
      from heartbeat_runs
      where company_id = ${input.companyId}::uuid
        and status = 'running'
        and native_issue_id is not null
        and native_issue_id = ${input.issueId}::uuid
        ${excludeClause}
      limit 1
    )`,
    sql`(
      select id
      from heartbeat_runs
      where company_id = ${input.companyId}::uuid
        and status = 'running'
        and coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') = ${input.issueId}
        ${excludeClause}
      limit 1
    )`,
  ];
  if (input.includeIssueIdColumn) {
    branches.push(sql`(
      select id
      from heartbeat_runs
      where company_id = ${input.companyId}::uuid
        and status = 'running'
        and issue_id = ${input.issueId}::uuid
        ${excludeClause}
      limit 1
    )`);
  }
  if (input.executionRunId) {
    // A create-time latch (spec THI-5037 T1) points executionRunId at a live
    // run bound to a different issue (the creator's parent task). That holder
    // does not use this issue's workspace, so a run provably bound elsewhere
    // is not a holder here. Unbound runs keep their legacy treatment.
    branches.push(sql`(
      select id
      from heartbeat_runs
      where company_id = ${input.companyId}::uuid
        and status = 'running'
        and id = ${input.executionRunId}::uuid
        and not (
          (native_issue_id is not null and native_issue_id <> ${input.issueId}::uuid)
          or (issue_id is not null and issue_id <> ${input.issueId}::uuid)
          or (coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') is not null
              and coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') <> ${input.issueId})
        )
        ${excludeClause}
      limit 1
    )`);
  }
  const rows = await dbOrTx.execute<{ id: string }>(sql`
    select candidate.id
    from (${sql.join(branches, sql` union all `)}) as candidate
    limit 1
  `);
  return rows.length > 0;
}
