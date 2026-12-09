//! `GET /api/companies/:companyId/agent-commentary` (list) and `/:id` (detail): the read side
//! of agent commentary. Board users read through the `commentary:view` permission ladder
//! (skipped for the local implicit board and instance admins); the personal-conversation
//! condition still narrows which tasks' commentary is visible. Agent actors proxy (their
//! own-entries-only branch needs the agent permission shape this unit does not port).

use crate::auth::actor::Actor;
use crate::auth::authz::{self, RequestCtx};
use crate::js_json::{iso_date, number};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

pub const AGENT_COMMENTARY_KINDS: [&str; 2] = ["complaint", "suggestion"];

/// The zod query parse (`agentCommentaryQuerySchema`). `Ok(None)` marks an invalid query,
/// whose 400 body carries zod issue details this port does not render yet — the caller
/// proxies those.
pub fn parse_commentary_query(
    query: Option<&str>,
) -> Option<CommentaryQuery> {
    let mut parsed = CommentaryQuery {
        agent_id: None,
        kind: None,
        q: None,
        limit: 50,
        offset: 0,
    };
    if let Some(query) = query {
        for part in query.split('&') {
            let (name, value) = match part.split_once('=') {
                Some((name, value)) => (name, value.replace('+', " ")),
                None => (part, String::new()),
            };
            match name {
                "agentId" => {
                    let decoded = percent_decode(&value);
                    if crate::issue_runs::is_uuid_like(&decoded) {
                        parsed.agent_id = Some(decoded);
                    } else {
                        return None;
                    }
                }
                "kind" => {
                    let decoded = percent_decode(&value);
                    if AGENT_COMMENTARY_KINDS.contains(&decoded.as_str()) {
                        parsed.kind = Some(decoded);
                    } else {
                        return None;
                    }
                }
                "q" => {
                    let decoded = percent_decode(&value).trim().to_owned();
                    if decoded.len() > 200 {
                        return None;
                    }
                    parsed.q = Some(decoded);
                }
                "limit" | "offset" => {
                    let decoded = percent_decode(&value);
                    let number = coerce_number(&decoded)?;
                    let int = number as i64;
                    if number.fract() != 0.0 {
                        return None;
                    }
                    if name == "limit" {
                        if !(1..=100).contains(&int) {
                            return None;
                        }
                        parsed.limit = int;
                    } else {
                        if !(0..=100_000).contains(&int) {
                            return None;
                        }
                        parsed.offset = int;
                    }
                }
                _ => return None,
            }
        }
    }
    Some(parsed)
}

/// `z.coerce.number()`: `Number(text)`, non-finite fails.
fn coerce_number(text: &str) -> Option<f64> {
    text.trim().parse::<f64>().ok().filter(|n| n.is_finite())
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    };
    let mut out = String::new();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push((high * 16 + low) as char);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index] as char);
        index += 1;
    }
    out
}

#[derive(Clone, Debug, PartialEq)]
pub struct CommentaryQuery {
    pub agent_id: Option<String>,
    pub kind: Option<String>,
    pub q: Option<String>,
    pub limit: i64,
    pub offset: i64,
}

/// `access.canUser`: an active membership plus the unscoped `commentary:view` grant.
async fn user_can_view_commentary(
    db: &PgPool,
    company_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let membership = sqlx::query(
        "select 1 as one from company_memberships \
         where company_id = $1::uuid and principal_type = 'user' \
           and principal_id = $2 and status = 'active' limit 1",
    )
    .bind(company_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    if membership.is_none() {
        return Ok(false);
    }
    let grant = sqlx::query(
        "select 1 as one from principal_permission_grants \
         where company_id = $1::uuid and principal_type = 'user' \
           and principal_id = $2 and permission_key = 'commentary:view' limit 1",
    )
    .bind(company_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(grant.is_some())
}

/// `authorizeBoardRead`: the board ladder. `Ok(None)` means the personal-conversation-only
/// read condition (local implicit board or instance admin); `Ok(Some(denial))` is the exact
/// 403 for a board user without the grant. Agents are not handled here.
pub async fn authorize_board_read(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
    viewer_user_id: &str,
) -> Result<Option<String>, sqlx::Error> {
    if let Err(denial) = authz::assert_board(ctx, None) {
        let _ = denial;
        return Ok(Some(String::new())); // marker: board gate failed (proxied upstream)
    }
    let Actor::Board(board) = ctx.actor else {
        return Ok(Some(String::new()));
    };
    if board.source != crate::auth::ActorSource::LocalImplicit
        && !board.is_instance_admin
        && (board.user_id.is_empty()
            || !user_can_view_commentary(db, company_id, viewer_user_id).await?)
    {
        return Ok(Some("__denied__".to_owned()));
    }
    Ok(None)
}

/// The personal-conversation condition of `issueReadSqlCondition`, which the local implicit
/// board and instance admins receive alone.
fn personal_read_condition(viewer_param: &str) -> String {
    let kinds = "'responsibility_dashboard','responsibility_bar','responsibility_status_update','automation_conversation'";
    let owner = "case when i.origin_kind = 'responsibility_dashboard' then i.origin_id::text else i.responsible_user_id end";
    format!(
        "((i.origin_kind not in ({kinds})) or \
          (({owner}) is not null and ({owner}) = {viewer_param}))"
    )
}

fn escapes_for_ilike(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c == '\\' || c == '%' || c == '_' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

const ENTRY_SELECT: &str = r#"select ac.id::text as id, ac.kind, left(ac.body, 280) as preview,
    ac.created_at, a.id::text as agent_id, a.name as agent_name, a.icon as agent_icon,
    ac.run_id::text as run_id, i.id::text as task_id, i.identifier as task_identifier,
    i.title as task_title"#;

const ENTRY_JOINS: &str = r#"from agent_commentary ac
    join agents a on a.id = ac.agent_id and a.company_id = ac.company_id
    join heartbeat_runs hr on hr.id = ac.run_id and hr.company_id = ac.company_id
    left join issues i on i.id = ac.issue_id and i.company_id = ac.company_id"#;

/// The `visible` predicate plus the query filters; `$1` company, `$2` viewer.
fn visible_where(query: &CommentaryQuery) -> (String, Option<String>, Option<String>, Option<String>) {
    let mut where_sql = format!(
        "ac.company_id = $1::uuid and ( \
           (ac.issue_id is null and coalesce( \
             hr.native_issue_id::text, \
             hr.context_snapshot->>'issueId', \
             hr.context_snapshot->>'taskId') is null) \
         or (i.id is not null and ({})))",
        personal_read_condition("$2")
    );
    let agent_param = query.agent_id.as_ref().map(|_| "ac.agent_id = $3::uuid".to_owned());
    if query.agent_id.is_some() {
        where_sql.push_str(" and ac.agent_id = $3::uuid");
    }
    let kind_param = query.kind.as_ref().map(|_| "ac.kind = $4".to_owned());
    if query.kind.is_some() {
        where_sql.push_str(" and ac.kind = $4");
    }
    let q_param = query.q.as_ref().map(|q| {
        let escaped = escapes_for_ilike(q);
        format!("ac.body ilike '%{}%'", escaped.replace('\'', "''"))
    });
    if let Some(condition) = &q_param {
        where_sql.push_str(&format!(" and ({condition})"));
    }
    (where_sql, agent_param, kind_param, q_param)
}

fn entry_json(
    id: String,
    kind: String,
    preview: String,
    created_at: chrono::DateTime<chrono::Utc>,
    agent_id: String,
    agent_name: Option<String>,
    agent_icon: Option<String>,
    run_id: String,
    task_id: Option<String>,
    task_identifier: Option<String>,
    task_title: Option<String>,
    body: Option<String>,
) -> Value {
    let mut agent = Map::new();
    agent.insert("id".into(), Value::String(agent_id));
    agent.insert("name".into(), agent_name.map_or(Value::Null, Value::String));
    agent.insert("icon".into(), agent_icon.map_or(Value::Null, Value::String));
    let task = match task_id {
        Some(task_id) => {
            let mut task = Map::new();
            task.insert("id".into(), Value::String(task_id));
            task.insert("identifier".into(), task_identifier.map_or(Value::Null, Value::String));
            task.insert("title".into(), task_title.map_or(Value::Null, Value::String));
            Value::Object(task)
        }
        None => Value::Null,
    };
    let mut r = Map::new();
    r.insert("id".into(), Value::String(id));
    r.insert("kind".into(), Value::String(kind));
    r.insert("preview".into(), Value::String(preview));
    r.insert("createdAt".into(), Value::String(iso_date(created_at)));
    r.insert("agent".into(), Value::Object(agent));
    r.insert("runId".into(), Value::String(run_id));
    r.insert("task".into(), task);
    if let Some(body) = body {
        r.insert("body".into(), Value::String(body));
    }
    Value::Object(r)
}

/// `reader.list`: the shaped page `{items, total, limit, offset}`.
pub async fn list_commentary(
    db: &PgPool,
    company_id: &str,
    viewer_user_id: &str,
    query: &CommentaryQuery,
) -> Result<Value, sqlx::Error> {
    let (where_sql, _agent_param, _kind_param, _q_param) = visible_where(query);
    let rows = sqlx::query(&format!(
        "{ENTRY_SELECT} {ENTRY_JOINS} where {where_sql} \
         order by ac.created_at desc, ac.id desc \
         limit {} offset {}",
        query.limit, query.offset
    ))
    .bind(company_id)
    .bind(viewer_user_id)
    .fetch_all(db)
    .await?;
    let total_row = sqlx::query(&format!("select count(*) {ENTRY_JOINS} where {where_sql}"))
        .bind(company_id)
        .bind(viewer_user_id)
        .fetch_one(db)
        .await?;
    let total: i64 = total_row.try_get::<i64, _>(0)?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(entry_json(
            row.try_get("id")?,
            row.try_get("kind")?,
            row.try_get("preview")?,
            row.try_get("created_at")?,
            row.try_get("agent_id")?,
            row.try_get("agent_name")?,
            row.try_get("agent_icon")?,
            row.try_get("run_id")?,
            row.try_get("task_id")?,
            row.try_get("task_identifier")?,
            row.try_get("task_title")?,
            None,
        ));
    }
    let mut page = Map::new();
    page.insert("items".into(), Value::Array(items));
    page.insert("total".into(), number(total as f64));
    page.insert("limit".into(), Value::Number(query.limit.into()));
    page.insert("offset".into(), Value::Number(query.offset.into()));
    Ok(Value::Object(page))
}

/// `reader.get`: the detail body or `None` (the exact `Commentary not found` 404).
pub async fn get_commentary(
    db: &PgPool,
    company_id: &str,
    viewer_user_id: &str,
    query: &CommentaryQuery,
    id: &str,
) -> Result<Option<Value>, sqlx::Error> {
    let (where_sql, _, _, _) = visible_where(query);
    let row = sqlx::query(&format!(
        "{ENTRY_SELECT}, ac.body as body {ENTRY_JOINS} \
         where {where_sql} and ac.id = $3::uuid limit 1"
    ))
    .bind(company_id)
    .bind(viewer_user_id)
    .bind(id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(entry_json(
        row.try_get("id")?,
        row.try_get("kind")?,
        row.try_get("preview")?,
        row.try_get("created_at")?,
        row.try_get("agent_id")?,
        row.try_get("agent_name")?,
        row.try_get("agent_icon")?,
        row.try_get("run_id")?,
        row.try_get("task_id")?,
        row.try_get("task_identifier")?,
        row.try_get("task_title")?,
        Some(row.try_get::<String, _>("body")?),
    )))
}

/// The route outcome.
pub enum Commentary {
    /// Invalid query: the zod 400 body is not ported; proxy.
    Proxy,
    /// `{"error":"Missing permission: commentary:view"}` (403).
    MissingPermission,
    /// The exact body.
    Body(u16, Value),
}

/// The whole board read for both routes (`id` empty means the list).
pub async fn commentary_read(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
    id: Option<&str>,
    query_text: Option<&str>,
    viewer_user_id: &str,
) -> Result<Commentary, sqlx::Error> {
    let Actor::Board(board) = ctx.actor else {
        return Ok(Commentary::Proxy);
    };
    if board.source != crate::auth::ActorSource::LocalImplicit
        && !board.is_instance_admin
    {
        // Non-privileged boards run the same ladder; the local envelope never reaches here.
        if !user_can_view_commentary(db, company_id, viewer_user_id).await? {
            return Ok(Commentary::MissingPermission);
        }
    }
    let Some(query) = parse_commentary_query(query_text) else {
        return Ok(Commentary::Proxy);
    };
    match id {
        None => Ok(Commentary::Body(200, list_commentary(db, company_id, viewer_user_id, &query).await?)),
        Some(id) => {
            if !crate::issue_runs::is_uuid_like(id) {
                return Ok(Commentary::Body(
                    404,
                    serde_json::json!({ "error": "Commentary not found" }),
                ));
            }
            let entry = get_commentary(db, company_id, viewer_user_id, &query, id).await?;
            Ok(match entry {
                Some(entry) => Commentary::Body(200, entry),
                None => Commentary::Body(
                    404,
                    serde_json::json!({ "error": "Commentary not found" }),
                ),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use serde_json::json;

    #[test]
    fn the_query_defaults_and_rejects_out_of_shape_values() {
        let empty = parse_commentary_query(None).expect("defaults");
        assert_eq!(empty.limit, 50);
        assert_eq!(empty.offset, 0);
        let filtered = parse_commentary_query(Some(
            "agentId=ea1712a9-4a49-4bbd-a88b-d425c1b92f1a&kind=complaint&q=slow%20run&limit=10&offset=5",
        ))
        .expect("valid");
        assert_eq!(filtered.agent_id.as_deref(), Some("ea1712a9-4a49-4bbd-a88b-d425c1b92f1a"));
        assert_eq!(filtered.kind.as_deref(), Some("complaint"));
        assert_eq!(filtered.q.as_deref(), Some("slow run"));
        assert_eq!(filtered.limit, 10);
        assert_eq!(filtered.offset, 5);
        assert!(parse_commentary_query(Some("kind=rant")).is_none());
        assert!(parse_commentary_query(Some("limit=0")).is_none());
        assert!(parse_commentary_query(Some("limit=101")).is_none());
        assert!(parse_commentary_query(Some("offset=100001")).is_none());
        assert!(parse_commentary_query(Some("limit=1.5")).is_none());
        assert!(parse_commentary_query(Some("agentId=not-a-uuid")).is_none());
        assert!(parse_commentary_query(Some("unknown=1")).is_none());
    }

    #[test]
    fn ilike_user_text_escapes_wildcards_and_quotes() {
        assert_eq!(escapes_for_ilike("50%_done'x"), "50\\%\\_done'x");
    }

    #[test]
    fn entry_json_keeps_the_reader_field_order_with_body_last_for_details() {
        let entry = entry_json(
            "cm-1".into(),
            "complaint".into(),
            "it was slow".into(),
            chrono::Utc.with_ymd_and_hms(2026, 12, 8, 10, 0, 0).single().unwrap(),
            "a-1".into(),
            Some("Atlas".into()),
            None,
            "r-1".into(),
            Some("i-1".into()),
            Some("PAP-9".into()),
            Some("Ship it".into()),
            None,
        );
        assert_eq!(
            crate::js_json::stringify(&entry),
            "{\"id\":\"cm-1\",\"kind\":\"complaint\",\"preview\":\"it was slow\",\"createdAt\":\"2026-12-08T10:00:00.000Z\",\"agent\":{\"id\":\"a-1\",\"name\":\"Atlas\",\"icon\":null},\"runId\":\"r-1\",\"task\":{\"id\":\"i-1\",\"identifier\":\"PAP-9\",\"title\":\"Ship it\"}}"
        );
        let detail = entry_json(
            "cm-1".into(),
            "complaint".into(),
            "it was slow".into(),
            chrono::Utc.with_ymd_and_hms(2026, 12, 8, 10, 0, 0).single().unwrap(),
            "a-1".into(),
            None,
            None,
            "r-1".into(),
            None,
            None,
            None,
            Some("full body".into()),
        );
        assert!(crate::js_json::stringify(&detail).ends_with(r#","body":"full body"}"#));
    }
}
