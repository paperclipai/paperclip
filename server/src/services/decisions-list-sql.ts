import { sql, type SQL } from "drizzle-orm";

export type DecisionListStatusScope = "all" | "open" | "terminal";

export function resolveDecisionListStatusScope(status?: string): DecisionListStatusScope {
  if (!status) return "all";
  return status === "open" ? "open" : "terminal";
}

function buildOpenTargetsJoins(companyId: string, withStatusGuard: boolean): SQL {
  const statusGuard = withStatusGuard ? sql`d.status = 'open' AND ` : sql``;
  return sql`
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'id', i.id,
              'updatedAt', i.updated_at
            )
          ),
          '[]'::jsonb
        ) AS rows
        FROM decision_target_issues dti
        INNER JOIN issues i
          ON i.company_id = ${companyId}
         AND i.id = dti.issue_id
        WHERE ${statusGuard}dti.company_id = ${companyId}
          AND dti.decision_id = d.id
      ) issue_targets ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'sourceKind', dr.source_kind,
              'sourceId', dr.source_id,
              'version', dr.version,
              'sourceActivityAt', dr.source_activity_at,
              'archivedAt', dr.archived_at
            )
          ),
          '[]'::jsonb
        ) AS rows
        FROM jsonb_each(d.target_snapshots) AS snap(key, val)
        INNER JOIN decision_retention dr
          ON dr.company_id = ${companyId}
         AND dr.source_kind = snap.val -> 'attentionArchive' ->> 'sourceKind'
         AND dr.source_id = snap.val -> 'attentionArchive' ->> 'sourceId'
        WHERE ${statusGuard}snap.key LIKE 'attention:%'
          AND jsonb_typeof(snap.val -> 'attentionArchive') = 'object'
      ) attention_targets ON true`;
}

function buildTerminalExecutionsJoin(withStatusGuard: boolean): SQL {
  const statusGuard = withStatusGuard ? sql`d.status <> 'open' AND ` : sql``;
  return sql`
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'id', e.id,
              'decisionId', e.decision_id,
              'effectIndex', e.effect_index,
              'effectType', e.effect_type,
              'targetIssueId', e.target_issue_id,
              'status', e.status,
              'result', e.result,
              'error', e.error,
              'activityLogId', e.activity_log_id,
              'executedAt', e.executed_at
            )
            ORDER BY e.effect_index ASC
          ),
          '[]'::jsonb
        ) AS rows
        FROM decision_effect_executions e
        WHERE ${statusGuard}e.decision_id = d.id
      ) exec_rows ON true`;
}

export function buildDecisionListHydrationSql(
  companyId: string,
  statusScope: DecisionListStatusScope,
): { columns: SQL; joins: SQL } {
  if (statusScope === "open") {
    return {
      columns: sql`
        issue_targets.rows AS "currentIssueTargets",
        attention_targets.rows AS "currentAttentionStates",
        '[]'::jsonb AS "terminalExecutions"`,
      joins: buildOpenTargetsJoins(companyId, false),
    };
  }
  if (statusScope === "terminal") {
    return {
      columns: sql`
        '[]'::jsonb AS "currentIssueTargets",
        '[]'::jsonb AS "currentAttentionStates",
        exec_rows.rows AS "terminalExecutions"`,
      joins: buildTerminalExecutionsJoin(false),
    };
  }
  return {
    columns: sql`
      issue_targets.rows AS "currentIssueTargets",
      attention_targets.rows AS "currentAttentionStates",
      exec_rows.rows AS "terminalExecutions"`,
    joins: sql`${buildOpenTargetsJoins(companyId, true)}${buildTerminalExecutionsJoin(true)}`,
  };
}
