//! `GET /api/heartbeat-runs/:runId/issues`: the tasks a run touched. Missing and cross-tenant
//! runs answer the same `200 []` (the deliberate anti-oracle), and the task rows are shaped
//! and ordered exactly as the activity-log join produces them.

use crate::auth::actor::Actor;
use crate::auth::authz::{self, RequestCtx};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

/// `dashboardConversationCondition` as a SQL fragment: personal dashboard conversations are
/// visible only to their owner, everything else passes.
fn dashboard_conversation_condition_sql(viewer_param: &str) -> String {
    let kinds = "'responsibility_dashboard','responsibility_bar','responsibility_status_update','automation_conversation'";
    let owner = "case when issues.origin_kind = 'responsibility_dashboard' then issues.origin_id::text else issues.responsible_user_id end";
    format!(
        "((issues.origin_kind not in ({kinds})) or \
          (({owner}) is not null and ({owner}) = {viewer_param}::text))"
    )
}

/// The route's read condition for the local-board actor: `issueReadSqlCondition` returns the
/// personal-conversation condition alone for a local implicit board (and for instance
/// admins); privacy enforcement narrows everyone else.
/// `Ok(None)` marks actors whose read condition is not ported (session, board-key, agent:
/// the privacy-narrowing slice of `issueReadSqlCondition`). Their requests proxy to the
/// original, which owns the exact condition.
async fn issue_read_condition(
    db: &PgPool,
    actor: &Actor,
) -> Result<Option<String>, sqlx::Error> {
    let Actor::Board(board) = actor else {
        return Ok(None);
    };
    let board_admin = board.is_instance_admin
        || (!board.ignore_instance_admin
            && board.source != crate::auth::ActorSource::CloudTenant
            && sqlx::query(
                "select 1 as one from instance_user_roles \
                 where user_id = $1 and role = 'instance_admin' limit 1",
            )
            .bind(&board.user_id)
            .fetch_optional(db)
            .await?
            .is_some());
    if board.source == crate::auth::ActorSource::LocalImplicit || board.is_instance_admin || board_admin {
        // `issueReadSqlCondition` returns the personal-conversation condition alone here.
        Ok(Some(dashboard_conversation_condition_sql("$3")))
    } else {
        Ok(None)
    }
}

fn issue_row(issue_id: String, identifier: Option<String>, title: Option<String>, status: Option<String>, priority: Option<String>) -> Value {
    let mut r = Map::new();
    r.insert("issueId".into(), Value::String(issue_id));
    r.insert("identifier".into(), identifier.map_or(Value::Null, Value::String));
    r.insert("title".into(), title.map_or(Value::Null, Value::String));
    r.insert("status".into(), status.map_or(Value::Null, Value::String));
    r.insert("priority".into(), priority.map_or(Value::Null, Value::String));
    Value::Object(r)
}

/// `svc.issuesForRun`: distinct tasks from the run's activity log, plus the run's own context
/// task (prepended) when it is visible and readable and not already in the list.
pub async fn issues_for_run(
    db: &PgPool,
    actor: &Actor,
    run_id: &str,
    company_id: &str,
    context_issue_id: Option<&str>,
) -> Result<Option<Vec<Value>>, sqlx::Error> {
    let Some(read_condition) = issue_read_condition(db, actor).await? else {
        return Ok(None);
    };
    let from_activity = sqlx::query(&format!(
        "select distinct on (issues.id::text) \
                issues.id::text as issue_id, issues.identifier, issues.title, issues.status, issues.priority \
         from activity_log \
         join issues on activity_log.entity_id = issues.id::text \
         where activity_log.company_id = $1::uuid \
           and activity_log.run_id = $2::uuid \
           and activity_log.entity_type = 'issue' \
           and issues.company_id = $1::uuid \
           and issues.hidden_at is null and issues.harness_kind is null \
           and ({read_condition}) \
         order by issues.id::text"
    ))
    .bind(company_id)
    .bind(run_id)
    .bind(actor_board_user_id(actor))
    .fetch_all(db)
    .await?;
    let mut result: Vec<Value> = from_activity
        .iter()
        .map(|row| {
            Ok(issue_row(
                row.try_get(0)?,
                row.try_get(1)?,
                row.try_get(2)?,
                row.try_get(3)?,
                row.try_get(4)?,
            ))
        })
        .collect::<Result<Vec<Value>, sqlx::Error>>()?;

    let Some(context_issue_id) = context_issue_id else {
        return Ok(Some(result));
    };
    if result
        .iter()
        .any(|row| row.get("issueId").and_then(Value::as_str) == Some(context_issue_id))
    {
        return Ok(Some(result));
    }
    let from_context = sqlx::query(&format!(
        "select issues.id::text, issues.identifier, issues.title, issues.status, issues.priority \
         from issues \
         where issues.company_id = $1::uuid and issues.id = $2::uuid \
           and issues.hidden_at is null and issues.harness_kind is null \
           and ({read_condition}) \
         limit 1"
    ))
    .bind(company_id)
    .bind(context_issue_id)
    .bind(actor_board_user_id(actor))
    .fetch_optional(db)
    .await?;
    if let Some(row) = from_context {
        result.insert(
            0,
            issue_row(
                row.try_get(0)?,
                row.try_get(1)?,
                row.try_get(2)?,
                row.try_get(3)?,
                row.try_get(4)?,
            ),
        );
    }
    Ok(Some(result))
}

fn actor_board_user_id(actor: &Actor) -> Option<String> {
    match actor {
        Actor::Board(board) => Some(board.user_id.clone()),
        _ => None,
    }
}

/// The whole route read. `RunIssues::Proxy` marks inputs the envelope keeps on the original
/// (a non-UUID run id reproduces the source's parameter-binding error there); the empty and
/// not-readable outcomes both answer `200 []`, exactly as the source does.
pub enum RunIssues {
    Empty,
    Readable(Value),
    Proxy,
}

/// The whole route read for `GET /api/heartbeat-runs/:runId/issues`.
pub async fn heartbeat_run_issues(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    run_id: &str,
) -> Result<RunIssues, sqlx::Error> {
    if !crate::issue_runs::is_uuid_like(run_id.trim()) {
        // `eq(heartbeatRuns.id, <garbage>)` errors in the original; keep that behavior there.
        return Ok(RunIssues::Proxy);
    }
    // Only the local implicit board's read path is ported; every other actor proxies (its
    // `issueReadSqlCondition` slice is not ported yet).
    let Actor::Board(board) = ctx.actor else {
        return Ok(RunIssues::Proxy);
    };
    if board.source != crate::auth::ActorSource::LocalImplicit {
        return Ok(RunIssues::Proxy);
    }
    let row = sqlx::query(
        "select company_id::text, scope_kind, issue_id::text \
         from heartbeat_runs where id = $1::uuid limit 1",
    )
    .bind(run_id.trim())
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        // Missing and cross-tenant both answer `[]`: the existence oracle stays closed.
        return Ok(RunIssues::Empty);
    };
    let company_id: String = row.try_get(0)?;
    let scope_kind: Option<String> = row.try_get(1)?;
    let issue_id: Option<String> = row.try_get(2)?;
    if !authz::has_company_access(ctx, &company_id) {
        return Ok(RunIssues::Empty);
    }
    // `assertCompanyAccess` (write-path membership checks) always passes for the local board;
    // `company_scope:read` gates the read like the activity routes do.
    let decision =
        authz::decide_base_board(db, ctx, &company_id, authz::BoardAction::CompanyScopeRead).await?;
    if !decision.allowed {
        return Ok(RunIssues::Proxy);
    }
    // `canActorReadHeartbeatRun`: company-scope runs are readable; issue-bound runs need the
    // issue to exist in this company (the issue:read decision rides the read condition below,
    // matching what the local-board envelope sees).
    if scope_kind.as_deref() != Some("company") {
        let Some(issue_id) = issue_id.as_deref() else {
            return Ok(RunIssues::Empty);
        };
        let issue_exists = sqlx::query(
            "select 1 as one from issues where id = $1::uuid and company_id = $2::uuid limit 1",
        )
        .bind(issue_id)
        .bind(&company_id)
        .fetch_optional(db)
        .await?
        .is_some();
        if !issue_exists {
            return Ok(RunIssues::Empty);
        }
    }
    let Some(result) =
        issues_for_run(db, ctx.actor, run_id.trim(), &company_id, issue_id.as_deref()).await?
    else {
        return Ok(RunIssues::Proxy);
    };
    Ok(RunIssues::Readable(Value::Array(result)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_personal_condition_names_the_personal_kinds_and_their_owner() {
        let sql = dashboard_conversation_condition_sql("$1");
        for kind in [
            "responsibility_dashboard",
            "responsibility_bar",
            "responsibility_status_update",
            "automation_conversation",
        ] {
            assert!(sql.contains(kind), "{kind}");
        }
        assert!(sql.contains("responsible_user_id"));
        assert!(sql.contains("origin_id"));
        assert!(sql.contains("= $1::text"));
    }

    #[test]
    fn issue_rows_carry_the_five_public_fields_in_order() {
        let row = issue_row(
            "i-1".into(),
            Some("PAP-9".into()),
            Some("Ship it".into()),
            Some("in_progress".into()),
            Some("high".into()),
        );
        assert_eq!(
            crate::js_json::stringify(&row),
            "{\"issueId\":\"i-1\",\"identifier\":\"PAP-9\",\"title\":\"Ship it\",\"status\":\"in_progress\",\"priority\":\"high\"}"
        );
        let sparse = issue_row("i-2".into(), None, None, None, None);
        assert_eq!(
            crate::js_json::stringify(&sparse),
            "{\"issueId\":\"i-2\",\"identifier\":null,\"title\":null,\"status\":null,\"priority\":null}"
        );
    }
}
