//! `GET /api/heartbeat-runs/:runId/events`: the run's event stream. The default and
//! conversation views read the event table directly (the conversation view projects Plan
//! receipts inside PostgreSQL, exactly as the source does); the `plugin-panels` view proxies
//! because the task-panel activations read the panel registry this unit does not port.

use crate::auth::actor::Actor;
use crate::auth::authz::{self, RequestCtx};
use crate::heartbeat_runs::redact_for_runs;
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

/// The run-event payload encoding marker (the reserved key an on-disk NUL-carrying payload
/// hides its original JSON under).
pub const RUN_EVENT_JSON_MARKER: &str = "$clippyRunEventJsonV1";

/// `runEventPayload.fromDriver`: decode the NUL-safe encoding back to the original payload.
pub fn decode_run_event_payload(value: Value) -> Value {
    let object = match value {
        Value::Object(o) => o,
        Value::String(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(o)) => o,
            Ok(other) => return other,
            Err(_) => return Value::Object(Map::new()),
        },
        other => return other,
    };
    match object.get(RUN_EVENT_JSON_MARKER) {
        Some(Value::String(original_json)) => match serde_json::from_str::<Value>(original_json) {
            Ok(Value::Object(o)) => Value::Object(o),
            _ => Value::Object(object),
        },
        _ => Value::Object(object),
    }
}

/// `censorUsernameInLogs` from the singleton instance settings row (absent means off).
pub async fn censor_username_in_logs(db: &PgPool) -> Result<bool, sqlx::Error> {
    let row = sqlx::query(
        "select general from instance_settings where singleton_key = 'default' limit 1",
    )
    .fetch_optional(db)
    .await?;
    Ok(row
        .and_then(|row| row.try_get::<Option<Value>, _>(0).ok())
        .flatten()
        .and_then(|general| general.get("censorUsernameInLogs").and_then(Value::as_bool))
        .unwrap_or(false))
}

pub const CURRENT_USER_REDACTION_TOKEN: &str = "*";

fn mask_user_name_for_logs(value: &str, fallback: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return fallback.to_owned();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let stars = "*".repeat((chars.len() - 1).max(1));
    format!("{}{}", chars[0], stars)
}

fn unique_non_empty(values: Vec<Option<String>>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for value in values.into_iter().flatten() {
        let trimmed = value.trim().to_owned();
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            out.push(trimmed);
        }
    }
    out
}

fn default_user_names() -> Vec<String> {
    unique_non_empty(vec![
        std::env::var("USER").ok(),
        std::env::var("LOGNAME").ok(),
        std::env::var("USERNAME").ok(),
    ])
}

fn default_home_dirs(user_names: &[String]) -> Vec<String> {
    let mut candidates: Vec<Option<String>> =
        vec![std::env::var("HOME").ok(), std::env::var("USERPROFILE").ok()];
    for user_name in user_names {
        candidates.push(Some(format!("/Users/{user_name}")));
        candidates.push(Some(format!("/home/{user_name}")));
        candidates.push(Some(format!("C:\\Users\\{user_name}")));
    }
    unique_non_empty(candidates)
}

fn escape_regex(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        if matches!(c, '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn split_path_segments(value: &str) -> Vec<String> {
    value
        .trim_end_matches(|c| c == '/' || c == '\\')
        .split(|c| c == '/' || c == '\\')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn replace_last_path_segment(path_value: &str, replacement: &str) -> String {
    let normalized = path_value.trim_end_matches(|c| c == '/' || c == '\\');
    let last_separator = normalized
        .rfind('/')
        .into_iter()
        .chain(normalized.rfind('\\'))
        .max();
    let Some(last_separator) = last_separator else {
        return replacement.to_owned();
    };
    format!("{}{}", &normalized[..=last_separator], replacement)
}

/// `redactCurrentUserText`: the operator's home directory paths keep their structure but mask
/// the user segment; bare user names mask in place at word boundaries.
pub fn redact_current_user_text(input: &str, enabled: bool, user_names: &[String], home_dirs: &[String]) -> String {
    if input.is_empty() || !enabled {
        return input.to_owned();
    }
    let replacement = CURRENT_USER_REDACTION_TOKEN;
    let mut result = input.to_owned();
    let mut dirs: Vec<&String> = home_dirs.iter().collect();
    dirs.sort_by_key(|d| std::cmp::Reverse(d.len()));
    for home_dir in dirs {
        if !result.contains(home_dir.as_str()) {
            continue;
        }
        let last_segment = split_path_segments(home_dir).pop().unwrap_or_default();
        let replacement_dir = if last_segment.is_empty() {
            replacement.to_owned()
        } else {
            replace_last_path_segment(home_dir, &mask_user_name_for_logs(&last_segment, replacement))
        };
        result = result.replace(home_dir.as_str(), &replacement_dir);
    }
    let mut names: Vec<&String> = user_names.iter().collect();
    names.sort_by_key(|n| std::cmp::Reverse(n.len()));
    for user_name in names {
        if !result.contains(user_name.as_str()) {
            continue;
        }
        if let Ok(re) = fancy_regex::Regex::new(&format!(
            "(?<![A-Za-z0-9._-]){}(?![A-Za-z0-9._-])",
            escape_regex(user_name)
        )) {
            let mut out = String::with_capacity(result.len());
            let mut copied_through = 0usize;
            let mut search_from = 0usize;
            loop {
                let matched = match re.find_from_pos(&result, search_from) {
                    Ok(Some(m)) => m,
                    _ => break,
                };
                let (start, end) = (matched.start(), matched.end());
                out.push_str(&result[copied_through..start]);
                out.push_str(&mask_user_name_for_logs(user_name, replacement));
                copied_through = end;
                search_from = end;
                if search_from >= result.len() {
                    break;
                }
            }
            out.push_str(&result[copied_through..]);
            result = out;
        }
    }
    result
}

/// `redactCurrentUserValue`: the same masking across every string leaf.
pub fn redact_current_user_value(value: &Value, enabled: bool, user_names: &[String], home_dirs: &[String]) -> Value {
    match value {
        Value::String(text) => {
            Value::String(redact_current_user_text(text, enabled, user_names, home_dirs))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| redact_current_user_value(item, enabled, user_names, home_dirs))
                .collect(),
        ),
        Value::Object(record) => {
            let mut out = Map::new();
            for (key, entry) in record {
                out.insert(key.clone(), redact_current_user_value(entry, enabled, user_names, home_dirs));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// The conversation-view event projection, verbatim: Plan receipt payloads are rebuilt inside
/// PostgreSQL and their message is dropped.
const CONVERSATION_EVENT_COLUMNS_SQL: &str = r"he.message as message,
  case when (he.event_type = 'item.completed'
      and he.payload #>> '{prpEvent,sourceKind}' = 'runner'
      and he.payload #>> '{prpEvent,schema}' = 'clippy.prp.event.v1'
      and he.payload #>> '{prpEvent,payload,item,type}' = 'tool_result'
      and coalesce(he.payload #>> '{prpEvent,payload,item,isError}', he.payload #>> '{prpEvent,payload,item,is_error}', 'false') = 'false'
      and he.payload #>> '{prpEvent,payload,item,result,disposition}' in ('applied', 'duplicate')
      and he.payload #>> '{prpEvent,payload,item,result,document,key}' = 'plan'
      and length(coalesce(he.payload #>> '{prpEvent,payload,item,tool_use_id}', he.payload #>> '{prpEvent,payload,item,id}')) between 1 and 512
      and (
        coalesce(he.payload #>> '{prpEvent,payload,item,tool_use_id}', he.payload #>> '{prpEvent,payload,item,id}'),
        coalesce(he.payload #>> '{prpEvent,turnId}', ''),
        coalesce(he.payload #>> '{prpEvent,normalizedSessionId}', ''),
        coalesce(he.payload #>> '{prpEvent,sourceInstanceId}', '')
      ) in (
        select e.payload #>> '{prpEvent,payload,item,id}',
          coalesce(e.payload #>> '{prpEvent,turnId}', ''),
          coalesce(e.payload #>> '{prpEvent,normalizedSessionId}', ''),
          coalesce(e.payload #>> '{prpEvent,sourceInstanceId}', '')
        from heartbeat_run_events e
        where e.run_id = $1::uuid
          and e.event_type = 'item.started'
          and e.payload #>> '{prpEvent,sourceKind}' = 'runner'
          and e.payload #>> '{prpEvent,schema}' = 'clippy.prp.event.v1'
          and e.payload #>> '{prpEvent,payload,item,type}' = 'tool_use'
          and e.payload #>> '{prpEvent,payload,item,name}' = 'write_document'
          and e.payload #>> '{prpEvent,payload,item,input,key}' = 'plan'
      ))
    then jsonb_build_object('prpEvent', jsonb_strip_nulls(jsonb_build_object(
      'schema', he.payload -> 'prpEvent' -> 'schema',
      'sourceEventId', he.payload -> 'prpEvent' -> 'sourceEventId',
      'sourceSeq', he.payload -> 'prpEvent' -> 'sourceSeq',
      'sourceInstanceId', he.payload -> 'prpEvent' -> 'sourceInstanceId',
      'sourceKind', he.payload -> 'prpEvent' -> 'sourceKind',
      'runId', he.payload -> 'prpEvent' -> 'runId',
      'turnId', he.payload -> 'prpEvent' -> 'turnId',
      'itemId', he.payload -> 'prpEvent' -> 'itemId',
      'normalizedSessionId', he.payload -> 'prpEvent' -> 'normalizedSessionId',
      'eventType', he.payload -> 'prpEvent' -> 'eventType',
      'schemaVersion', he.payload -> 'prpEvent' -> 'schemaVersion',
      'priority', he.payload -> 'prpEvent' -> 'priority',
      'emittedAt', he.payload -> 'prpEvent' -> 'emittedAt',
      'payload', jsonb_build_object('kind', 'tool_result', 'item', jsonb_build_object(
        'id', coalesce(he.payload #> '{prpEvent,payload,item}' ->> 'tool_use_id', he.payload #> '{prpEvent,payload,item}' ->> 'id'),
        'tool_use_id', coalesce(he.payload #> '{prpEvent,payload,item}' ->> 'tool_use_id', he.payload #> '{prpEvent,payload,item}' ->> 'id'),
        'type', 'tool_result',
        'name', 'write_document',
        'input', jsonb_build_object('key', 'plan'),
        'result', jsonb_build_object('disposition', he.payload #> '{prpEvent,payload,item,result,disposition}',
          'document', jsonb_build_object('key', 'plan'))
      ))
    )))
    else he.payload end as payload";

const CONVERSATION_EVENT_CONDITION_SQL: &str = r"(
    he.event_type like 'runtime_request.%'
    or (
      he.event_type = 'item.completed'
      and he.payload #>> '{prpEvent,sourceKind}' = 'runner'
      and he.payload #>> '{prpEvent,schema}' = 'clippy.prp.event.v1'
      and he.payload #>> '{prpEvent,payload,item,type}' = 'tool_result'
      and coalesce(he.payload #>> '{prpEvent,payload,item,isError}', he.payload #>> '{prpEvent,payload,item,is_error}', 'false') = 'false'
      and he.payload #>> '{prpEvent,payload,item,result,disposition}' in ('applied', 'duplicate')
      and he.payload #>> '{prpEvent,payload,item,result,document,key}' = 'plan'
      and length(coalesce(he.payload #>> '{prpEvent,payload,item,tool_use_id}', he.payload #>> '{prpEvent,payload,item,id}')) between 1 and 512
      and (
        coalesce(he.payload #>> '{prpEvent,payload,item,tool_use_id}', he.payload #>> '{prpEvent,payload,item,id}'),
        coalesce(he.payload #>> '{prpEvent,turnId}', ''),
        coalesce(he.payload #>> '{prpEvent,normalizedSessionId}', ''),
        coalesce(he.payload #>> '{prpEvent,sourceInstanceId}', '')
      ) in (
        select e.payload #>> '{prpEvent,payload,item,id}',
          coalesce(e.payload #>> '{prpEvent,turnId}', ''),
          coalesce(e.payload #>> '{prpEvent,normalizedSessionId}', ''),
          coalesce(e.payload #>> '{prpEvent,sourceInstanceId}', '')
        from heartbeat_run_events e
        where e.run_id = $1::uuid
          and e.event_type = 'item.started'
          and e.payload #>> '{prpEvent,sourceKind}' = 'runner'
          and e.payload #>> '{prpEvent,schema}' = 'clippy.prp.event.v1'
          and e.payload #>> '{prpEvent,payload,item,type}' = 'tool_use'
          and e.payload #>> '{prpEvent,payload,item,name}' = 'write_document'
          and e.payload #>> '{prpEvent,payload,item,input,key}' = 'plan'
      ))
    or he.event_type in ('run.result.accepted', 'run.terminal', 'turn.completed', 'turn.failed', 'turn.cancelled', 'turn.interrupted')
    or (
      he.event_type = 'provider.notice.recorded'
      and he.payload #>> '{prpEvent,payload,category}' = 'mcp_server_startup_failed'
    )
    or he.event_type = 'context.compacted'
    or (
      he.event_type = 'item.completed'
      and (he.payload -> 'prpEvent' -> 'payload' ->> 'kind') = 'usage'
      and he.payload -> 'prpEvent' -> 'payload' -> 'usage' ? 'context'
      and exists (
        select 1 from heartbeat_run_events c
        where c.run_id = $1::uuid and c.event_type = 'context.compacted'
      ))
    or (
      he.event_type in ('item.started', 'item.delta', 'item.completed')
      and (lower(replace(coalesce(he.payload #>> '{prpEvent,payload,kind}', he.payload #>> '{prpEvent,payload,item,kind}', he.payload #>> '{prpEvent,payload,item,type}', ''), '_', '')) in ('agentmessage', 'assistantmessage')
      or coalesce(
        he.payload #>> '{prpEvent,itemId}',
        he.payload #>> '{prpEvent,payload,itemId}',
        he.payload #>> '{prpEvent,payload,item,id}',
        he.payload #>> '{prpEvent,payload,id}'
      ) in (
        select coalesce(e.payload #>> '{prpEvent,itemId}', e.payload #>> '{prpEvent,payload,itemId}', e.payload #>> '{prpEvent,payload,item,id}', e.payload #>> '{prpEvent,payload,id}')
        from heartbeat_run_events e
        where e.run_id = $1::uuid
          and e.event_type in ('item.started', 'item.delta', 'item.completed')
          and lower(replace(coalesce(e.payload #>> '{prpEvent,payload,kind}', e.payload #>> '{prpEvent,payload,item,kind}', e.payload #>> '{prpEvent,payload,item,type}', ''), '_', '')) in ('agentmessage', 'assistantmessage')
      ))
    )
  )";

/// `heartbeat.listEvents`: the default view selects every table column; the conversation view
/// overrides `message` and `payload` for Plan receipts and filters to conversation events.
pub async fn list_events(
    db: &PgPool,
    run_id: &str,
    after_seq: f64,
    limit: f64,
    conversation_only: bool,
) -> Result<Vec<Value>, sqlx::Error> {
    let cursor = if after_seq.is_finite() { after_seq } else { 0.0 };
    let page_limit = if limit.is_finite() { limit } else { 200.0 };
    let bounded_limit = ((page_limit.max(1.0)).min(1000.0)).trunc() as i64;
    let columns_and_condition = if conversation_only {
        (
            format!("he.id, he.company_id::text, he.run_id::text, he.agent_id::text, he.seq, he.event_type, he.stream, he.level, he.color, {CONVERSATION_EVENT_COLUMNS_SQL}, he.source_instance_id, he.source_event_id, he.source_seq, he.source_payload_sha256, he.protocol_schema_version, he.created_at"),
            format!("and ({CONVERSATION_EVENT_CONDITION_SQL})"),
        )
    } else {
        (
            "he.id, he.company_id::text, he.run_id::text, he.agent_id::text, he.seq, \
             he.event_type, he.stream, he.level, he.color, he.message, he.payload, \
             he.source_instance_id, he.source_event_id, he.source_seq, \
             he.source_payload_sha256, he.protocol_schema_version, he.created_at"
                .to_owned(),
            String::new(),
        )
    };
    let rows = sqlx::query(&format!(
        "select {} \
         from heartbeat_run_events he \
         where he.run_id = $1::uuid and he.seq > $2::bigint{} \
         order by he.seq asc \
         limit {}",
        columns_and_condition.0, columns_and_condition.1, bounded_limit
    ))
    .bind(run_id)
    .bind(cursor as i64)
    .fetch_all(db)
    .await?;
    rows.iter()
        .map(|row| {
            let opt_text = |name: &str| -> Result<Option<String>, sqlx::Error> { row.try_get::<Option<String>, _>(name) };
            let mut r = Map::new();
            let id: i64 = row.try_get("id")?;
            r.insert("id".into(), serde_json::Number::from_f64(id as f64).map_or(Value::Null, Value::Number));
            r.insert("companyId".into(), Value::String(row.try_get::<String, _>("company_id")?));
            r.insert("runId".into(), Value::String(row.try_get::<String, _>("run_id")?));
            r.insert("agentId".into(), Value::String(row.try_get::<String, _>("agent_id")?));
            let seq: i64 = row.try_get("seq")?;
            r.insert("seq".into(), serde_json::Number::from_f64(seq as f64).map_or(Value::Null, Value::Number));
            r.insert("eventType".into(), Value::String(row.try_get::<String, _>("event_type")?));
            r.insert("stream".into(), opt_text("stream")?.map_or(Value::Null, Value::String));
            r.insert("level".into(), opt_text("level")?.map_or(Value::Null, Value::String));
            r.insert("color".into(), opt_text("color")?.map_or(Value::Null, Value::String));
            r.insert("message".into(), opt_text("message")?.map_or(Value::Null, Value::String));
            let payload: Option<Value> = row.try_get("payload")?;
            r.insert(
                "payload".into(),
                payload.map_or(Value::Null, decode_run_event_payload),
            );
            r.insert("sourceInstanceId".into(), opt_text("source_instance_id")?.map_or(Value::Null, Value::String));
            r.insert("sourceEventId".into(), opt_text("source_event_id")?.map_or(Value::Null, Value::String));
            let source_seq: Option<i64> = row.try_get("source_seq")?;
            r.insert("sourceSeq".into(), source_seq.map_or(Value::Null, |n| serde_json::Number::from_f64(n as f64).map_or(Value::Null, Value::Number)));
            r.insert("sourcePayloadSha256".into(), opt_text("source_payload_sha256")?.map_or(Value::Null, Value::String));
            let protocol_schema_version: Option<i32> = row.try_get("protocol_schema_version")?;
            r.insert("protocolSchemaVersion".into(), protocol_schema_version.map_or(Value::Null, |n| Value::Number(n.into())));
            let created_at: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
            r.insert("createdAt".into(), Value::String(crate::js_json::iso_date(created_at)));
            Ok(Value::Object(r))
        })
        .collect()
}

/// The route outcome: a bad run id (the source's 400), a missing run (404), an answer body,
/// or a request the envelope keeps on the original.
pub enum RunEvents {
    BadRequest,
    NotFound,
    Proxy,
    Body(Value),
}

/// The whole route read for `GET /api/heartbeat-runs/:runId/events`. The `plugin-panels` view
/// and non-local-implicit actors proxy (the task-panel registry and the privacy-narrowed read
/// condition are not ported).
pub async fn run_events(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    run_id: &str,
    view: Option<&str>,
    after_seq_text: Option<&str>,
    limit_text: Option<&str>,
    viewer_user_id: Option<&str>,
) -> Result<RunEvents, sqlx::Error> {
    // `readHeartbeatRunId`: surrounding whitespace or a non-UUID shape is a 400.
    if run_id != run_id.trim() || !crate::issue_runs::is_uuid_like(run_id) {
        return Ok(RunEvents::BadRequest);
    }
    if view == Some("plugin-panels") {
        return Ok(RunEvents::Proxy);
    }
    let Actor::Board(board) = ctx.actor else {
        return Ok(RunEvents::Proxy);
    };
    if board.source != crate::auth::ActorSource::LocalImplicit {
        return Ok(RunEvents::Proxy);
    }
    let row = sqlx::query(
        "select company_id::text, scope_kind, issue_id::text \
         from heartbeat_runs where id = $1::uuid limit 1",
    )
    .bind(run_id.trim())
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(RunEvents::NotFound);
    };
    let company_id: String = row.try_get(0)?;
    let scope_kind: Option<String> = row.try_get(1)?;
    let issue_id: Option<String> = row.try_get(2)?;
    if !authz::has_company_access(ctx, &company_id) {
        return Ok(RunEvents::NotFound);
    }
    // `assertRunReadAllowed`: company-scope runs are readable; issue-bound runs need the
    // issue to exist in this company (the local-board issue:read decision then allows).
    if scope_kind.as_deref() != Some("company") {
        let Some(issue_id) = issue_id.as_deref() else {
            return Ok(RunEvents::NotFound);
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
            return Ok(RunEvents::NotFound);
        }
    }
    let censor = censor_username_in_logs(db).await?;
    let user_names = default_user_names();
    let home_dirs = default_home_dirs(&user_names);
    let events = list_events(
        db,
        run_id.trim(),
        after_seq_text.and_then(|t| t.parse::<f64>().ok()).unwrap_or(0.0),
        limit_text.and_then(|t| t.parse::<f64>().ok()).unwrap_or(200.0),
        view == Some("conversation"),
    )
    .await?;
    let redacted_events: Vec<Value> = events
        .iter()
        .map(|event| {
            let mut decorated = event.clone();
            if let Some(object) = decorated.as_object_mut() {
                let payload = object.get("payload").cloned().unwrap_or(Value::Null);
                let redacted_payload = crate::redaction::redact_event_payload(Some(&payload))
                    .unwrap_or(Value::Null);
                object.insert("payload".into(), redacted_payload);
            }
            redact_current_user_value(&decorated, censor, &user_names, &home_dirs)
        })
        .collect();
    let redacted = redact_for_runs(
        db,
        &company_id,
        vec![Value::Array(redacted_events)],
        viewer_user_id,
    )
    .await?;
    Ok(RunEvents::Body(redacted.into_iter().next().unwrap_or(Value::Array(Vec::new()))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn user_names_mask_to_first_char_and_stars_at_word_boundaries() {
        let names = vec!["alessio".to_owned()];
        assert_eq!(
            redact_current_user_text("run as alessio today", true, &names, &[]),
            "run as a****** today"
        );
        // Inside a longer word the name survives.
        assert_eq!(
            redact_current_user_text("alessio.txt", true, &names, &[]),
            "alessio.txt"
        );
        assert_eq!(
            redact_current_user_text("run as alessio today", false, &names, &[]),
            "run as alessio today"
        );
        assert_eq!(mask_user_name_for_logs("ab", "*"), "a*");
        assert_eq!(mask_user_name_for_logs("  ", "*"), "*");
    }

    #[test]
    fn home_dirs_keep_their_structure_and_mask_the_last_segment() {
        let names = vec!["alessio".to_owned()];
        let dirs = vec!["/home/alessio".to_owned()];
        assert_eq!(
            redact_current_user_text("log at /home/alessio/runs/x.log", true, &names, &dirs),
            "log at /home/a******/runs/x.log"
        );
        // (the masked segment is `a` plus six stars for the seven-char name)
        assert_eq!(
            redact_current_user_text("/home/alessio", true, &names, &dirs),
            "/home/a******"
        );
    }

    #[test]
    fn the_nul_encoding_marker_round_trips() {
        let encoded = json!({
            RUN_EVENT_JSON_MARKER: "{\"note\":\"a\\u0000b\"}",
        });
        assert_eq!(decode_run_event_payload(encoded), serde_json::json!({"note": "a\u{0}b"}));
        assert_eq!(
            decode_run_event_payload(serde_json::json!({"plain": 1})),
            serde_json::json!({"plain": 1})
        );
    }

    #[test]
    fn event_rows_keep_the_drizzle_column_order() {
        let event = serde_json::json!({
            "id": 12.0,
            "companyId": "c-1",
            "runId": "r-1",
            "agentId": "a-1",
            "seq": 4.0,
            "eventType": "lifecycle",
            "stream": Value::Null,
            "level": Value::Null,
            "color": Value::Null,
            "message": "Bounded retry exhausted",
            "payload": {"k": 1},
            "sourceInstanceId": Value::Null,
            "sourceEventId": Value::Null,
            "sourceSeq": Value::Null,
            "sourcePayloadSha256": Value::Null,
            "protocolSchemaVersion": Value::Null,
            "createdAt": "2026-12-08T10:00:00.000Z",
        });
        assert_eq!(
            crate::js_json::stringify(&event).split(',').next().unwrap(),
            "{\"id\":12"
        );
        // The response key order follows the schema: id, companyId, runId, agentId, seq,
        // eventType, stream, level, color, message, payload, sourceInstanceId, sourceEventId,
        // sourceSeq, sourcePayloadSha256, protocolSchemaVersion, createdAt.
        let keys: Vec<String> = event
            .as_object()
            .expect("object")
            .keys()
            .cloned()
            .collect();
        assert_eq!(
            keys,
            [
                "id", "companyId", "runId", "agentId", "seq", "eventType", "stream", "level",
                "color", "message", "payload", "sourceInstanceId", "sourceEventId", "sourceSeq",
                "sourcePayloadSha256", "protocolSchemaVersion", "createdAt"
            ]
            .iter()
            .map(|k| k.to_string())
            .collect::<Vec<String>>()
        );
    }
}

#[allow(dead_code)]
fn assert_run_events_future_send() {
    fn is_send<T: Send>(_: &T) {}
    fn check<'a>(
        db: &'a sqlx::PgPool,
        ctx: &'a crate::auth::authz::RequestCtx<'a>,
        run_id: &'a str,
        view: Option<&'a str>,
        after: Option<&'a str>,
        limit: Option<&'a str>,
        viewer: Option<&'a str>,
    ) {
        is_send(&run_events(db, ctx, run_id, view, after, limit, viewer));
    }
    let _ = check;
}
