//! `GET /api/issues/:issueId/live-runs`: the queued/running runs a task's chat shows. The
//! access gate (identifier or UUID resolution, company scope, dashboard-conversation privacy)
//! is ported fully; the run enrichment itself (runtime-status decoration, execution
//! projections, output silence) reads the run engine's in-process state, which a Rust front
//! door cannot see, so the envelope answers the exact `[]` only when no queued/running run
//! exists and hands everything else to the original.

use crate::auth::actor::Actor;
use crate::auth::authz::{self, RequestCtx};
use sqlx::{PgPool, Row};

/// `normalizeIssueIdentifier`: trim, uppercase, then the closed identifier shape.
pub fn normalize_issue_identifier(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_uppercase();
    // ^[A-Z][A-Z0-9]*-\d+$
    let re = regex::Regex::new("^[A-Z][A-Z0-9]*-[0-9]+$").ok()?;
    if re.is_match(&trimmed) {
        Some(trimmed)
    } else {
        None
    }
}

/// `isUuidLike`: a strict versioned UUID (`[1-5]` version, `[89ab]` variant).
pub fn is_uuid_like(raw: &str) -> bool {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, &byte) in bytes.iter().enumerate() {
        let hex = byte.is_ascii_hexdigit();
        let dash = [8, 13, 18, 23].contains(&index) && byte == b'-';
        let version = index == 14 && matches!(byte, b'1'..=b'5');
        let variant = index == 19 && matches!(byte, b'8' | b'9' | b'a' | b'b');
        if index == 14 {
            if !version {
                return false;
            }
        } else if index == 19 {
            if !variant {
                return false;
            }
        } else if dash {
            continue;
        } else if !hex {
            return false;
        }
    }
    true
}

/// The issue fields the access gate and the presence query need.
#[derive(Clone)]
pub struct IssueLookup {
    pub id: String,
    pub company_id: String,
    pub assignee_agent_id: Option<String>,
    pub origin_kind: Option<String>,
    pub origin_id: Option<String>,
    pub responsible_user_id: Option<String>,
}

/// `issueService.getById`: identifier (uppercased) wins, then a strict UUID, else `None`.
pub async fn resolve_issue(db: &PgPool, raw_id: &str) -> Result<Option<IssueLookup>, sqlx::Error> {
    let trimmed = raw_id.trim();
    if let Some(identifier) = normalize_issue_identifier(trimmed) {
        return issue_by(db, "identifier", &identifier).await;
    }
    if is_uuid_like(trimmed) {
        return issue_by(db, "id", trimmed).await;
    }
    Ok(None)
}

async fn issue_by(db: &PgPool, column: &str, value: &str) -> Result<Option<IssueLookup>, sqlx::Error> {
    let where_clause = match column {
        "identifier" => "identifier = $1",
        _ => "id = $1::uuid",
    };
    let row = sqlx::query(&format!(
        "select id::text, company_id::text, assignee_agent_id::text, origin_kind, origin_id::text, \
                responsible_user_id \
         from issues where {where_clause} limit 1"
    ))
    .bind(value)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(IssueLookup {
        id: row.try_get(0)?,
        company_id: row.try_get(1)?,
        assignee_agent_id: row.try_get(2)?,
        origin_kind: row.try_get(3)?,
        origin_id: row.try_get(4)?,
        responsible_user_id: row.try_get(5)?,
    }))
}

/// `dashboardConversationReadable`: personal dashboard conversations are visible only to
/// their owner (the acting board user) or the assigned agent.
pub fn dashboard_conversation_readable(actor: &Actor, issue: &IssueLookup) -> bool {
    let personal = matches!(
        issue.origin_kind.as_deref(),
        Some("responsibility_dashboard" | "responsibility_bar" | "responsibility_status_update" | "automation_conversation")
    );
    if !personal {
        return true;
    }
    let owner = if issue.origin_kind.as_deref() == Some("responsibility_dashboard") {
        issue.origin_id.as_deref()
    } else {
        issue.responsible_user_id.as_deref()
    };
    let Some(owner) = owner else {
        return false;
    };
    match actor {
        Actor::Board(board) => board.user_id == owner,
        Actor::Agent(agent) => {
            issue.assignee_agent_id.as_deref() == agent.agent_id.as_deref()
                && agent.agent_id.is_some()
                && agent.on_behalf_of_user_id.as_deref().map_or(true, |id| id == owner)
                && agent.authorizing_user_id.as_deref().map_or(true, |id| id == owner)
        }
        Actor::None(_) => false,
    }
}

/// Whether the task has any queued or running run (the case the original must answer, since
/// its enrichment reads the run engine's live state).
pub async fn has_live_runs(db: &PgPool, issue: &IssueLookup) -> Result<bool, sqlx::Error> {
    let row = sqlx::query(
        "select 1 as one from heartbeat_runs \
         where company_id = $1::uuid and issue_id = $2::uuid \
           and status in ('queued', 'running') limit 1",
    )
    .bind(&issue.company_id)
    .bind(&issue.id)
    .fetch_optional(db)
    .await?;
    Ok(row.is_some())
}

/// `svc.listConversations`'s emptiness for `GET /api/companies/:companyId/chats`: the exact
/// `[]` answer holds when the user has no personal conversation tasks; a non-empty list
/// needs the batched issue:read decisions and the read-state enrichment, which proxy.
pub async fn has_personal_conversations(
    db: &PgPool,
    company_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let row = sqlx::query(
        "select 1 as one from issues \
         where company_id = $1::uuid and conversation_user_id = $2 \
           and conversation_agent_id is not null \
         order by updated_at desc, id asc limit 1",
    )
    .bind(company_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(row.is_some())
}

/// The route outcome for `GET /api/issues/:issueId/live-runs`.
pub enum IssueLiveRuns {
    /// The exact 404 body the access gate answers.
    NotFound,
    /// A live run exists: the original must answer (its enrichment is process-local).
    Proxy,
    /// No queued or running run: the exact body is `[]`.
    Empty,
}

/// The whole route read up to the 1:1 boundary: resolve the issue, run the access gate, then
/// decide whether the empty-`[]` envelope applies.
pub async fn issue_live_runs(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    raw_id: &str,
) -> Result<IssueLiveRuns, sqlx::Error> {
    let Some(issue) = resolve_issue(db, raw_id).await? else {
        return Ok(IssueLiveRuns::NotFound);
    };
    if !authz::has_company_access(ctx, &issue.company_id)
        || !dashboard_conversation_readable(ctx.actor, &issue)
    {
        return Ok(IssueLiveRuns::NotFound);
    }
    if let Err(denial) = authz::assert_company_access(ctx, &issue.company_id) {
        let _ = denial;
        return Ok(IssueLiveRuns::NotFound);
    }
    // `assertCompanyAccess` throws rather than answering 404; for the local board it always
    // passes. A non-board denial is outside this envelope: answer nothing and let the caller
    // proxy (marked by treating it like Proxy).
    if !matches!(ctx.actor, Actor::Board(_)) {
        return Ok(IssueLiveRuns::Proxy);
    }
    if has_live_runs(db, &issue).await? {
        return Ok(IssueLiveRuns::Proxy);
    }
    Ok(IssueLiveRuns::Empty)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::actor::{none_actor, AgentActor, BoardActor, ActorSource};

    fn board(user: &str) -> Actor {
        Actor::Board(BoardActor {
            user_id: user.into(),
            session_id: None,
            user_name: None,
            user_email: None,
            company_ids: vec!["c-1".into()],
            memberships: Vec::new(),
            is_instance_admin: false,
            ignore_instance_admin: false,
            key_id: None,
            key_company_id: None,
            key_locked_profile: None,
            key_scopes: None,
            run_id: None,
            source: ActorSource::Session,
        })
    }

    #[test]
    fn issue_identifiers_normalize_to_uppercase_and_closed_shape() {
        assert_eq!(normalize_issue_identifier(" pap-9 "), Some("PAP-9".to_owned()));
        assert_eq!(normalize_issue_identifier("ABC-12"), Some("ABC-12".to_owned()));
        assert_eq!(normalize_issue_identifier("abc-007"), Some("ABC-007".to_owned()));
        assert_eq!(normalize_issue_identifier("PAP-"), None);
        assert_eq!(normalize_issue_identifier("1PAP-9"), None);
        assert_eq!(normalize_issue_identifier("PAP-A"), None);
        assert_eq!(normalize_issue_identifier(""), None);
        assert_eq!(normalize_issue_identifier("018f0a00-0000-7000-8000-000000000001"), None);
    }

    #[test]
    fn uuid_like_is_strict_about_version_and_variant() {
        assert!(is_uuid_like("ea1712a9-4a49-4bbd-a88b-d425c1b92f1a"));
        assert!(is_uuid_like(" ea1712a9-4a49-4bbd-a88b-d425c1b92f1a "));
        assert!(!is_uuid_like("ea1712a9-4a49-9bbd-a88b-d425c1b92f1a")); // version 9
        assert!(!is_uuid_like("ea1712a9-4a49-4bbd-c88b-d425c1b92f1a")); // variant c
        assert!(!is_uuid_like("ea1712a9-4a494bbd-a88b-d425c1b92f1a"));
        assert!(!is_uuid_like("not-a-uuid"));
    }

    #[test]
    fn personal_conversations_are_owner_only_and_other_issues_are_public() {
        let owner = board("u-1");
        let other = board("u-2");
        let dashboard = IssueLookup { // (constructed fresh each time below)
            id: "i-1".into(),
            company_id: "c-1".into(),
            assignee_agent_id: None,
            origin_kind: Some("responsibility_dashboard".into()),
            origin_id: Some("u-1".into()),
            responsible_user_id: None,
        };
        assert!(dashboard_conversation_readable(&owner, &dashboard));
        assert!(!dashboard_conversation_readable(&other, &dashboard));
        // Ownerless personal conversations hide from everyone.
        let ownerless = IssueLookup {
            origin_id: None,
            responsible_user_id: None,
            ..dashboard.clone()
        };
        assert!(!dashboard_conversation_readable(&owner, &ownerless));
        // Bars and updates read the responsible user, not the origin id.
        let bar = IssueLookup {
            origin_kind: Some("responsibility_bar".into()),
            origin_id: Some("someone-else".into()),
            responsible_user_id: Some("u-1".into()),
            ..dashboard.clone()
        };
        assert!(dashboard_conversation_readable(&owner, &bar));
        assert!(!dashboard_conversation_readable(&other, &bar));
        // Ordinary issues are public to the company.
        let ordinary = IssueLookup {
            origin_kind: None,
            origin_id: None,
            responsible_user_id: None,
            ..dashboard
        };
        assert!(dashboard_conversation_readable(&other, &ordinary));
        // The source checks the conversation kind before the actor, so even an
        // unauthenticated actor passes this hook (the company gate still applies).
        assert!(dashboard_conversation_readable(&none_actor(), &ordinary));
    }

    #[test]
    fn agent_actors_read_assigned_personal_conversations_only() {
        let agent = Actor::Agent(AgentActor {
            agent_id: Some("a-1".into()),
            company_id: Some("c-1".into()),
            key_id: None,
            key_scope: None,
            run_id: None,
            on_behalf_of_user_id: None,
            on_behalf_of_memberships: Vec::new(),
            identity_context_id: None,
            authorizing_user_id: None,
            source: ActorSource::AgentKey,
        });
        let mine = IssueLookup {
            id: "i-1".into(),
            company_id: "c-1".into(),
            assignee_agent_id: Some("a-1".into()),
            origin_kind: Some("automation_conversation".into()),
            origin_id: None,
            responsible_user_id: Some("u-9".into()),
        };
        assert!(dashboard_conversation_readable(&agent, &mine));
        let unassigned = IssueLookup {
            assignee_agent_id: Some("a-2".into()),
            ..mine
        };
        assert!(!dashboard_conversation_readable(&agent, &unassigned));
    }
}
