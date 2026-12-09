//! The company-access gates every company-data route runs, with the exact denial bodies the
//! API answers with: board-only denials carry their remediation text, and resource lookups
//! never leak existence across tenants.

use serde_json::{Value, json};
use sqlx::{PgPool, Row};

use super::actor::{Actor, ActorSource, Membership};

/// An HTTP denial in waiting: the status and the exact JSON body the route answers with.
#[derive(Debug, Clone, PartialEq)]
pub struct HttpDenial {
    pub status: u16,
    pub body: Value,
}

impl HttpDenial {
    pub fn json(status: u16, body: Value) -> Self {
        HttpDenial { status, body }
    }

    /// The body the error handler renders for a thrown `HttpError`: the message as `error`,
    /// then the details object's `code` and `remediation` lifted top-level, then the details
    /// themselves unless the denial is a board access one (whose remediation is already
    /// there).
    fn error(status: u16, message: &str, details: Option<Value>) -> Self {
        let Some(details) = details else {
            return HttpDenial::json(status, json!({ "error": message }));
        };
        let code = details.get("code").and_then(Value::as_str);
        let remediation = details.get("remediation").and_then(Value::as_str);
        let is_board_access_denial = code == Some(BOARD_ACCESS_REQUIRED_CODE);
        let mut body = serde_json::Map::new();
        body.insert("error".into(), Value::String(message.to_owned()));
        if let Some(code) = code {
            body.insert("code".into(), Value::String(code.to_owned()));
        }
        if let Some(remediation) = remediation {
            body.insert("remediation".into(), Value::String(remediation.to_owned()));
        }
        if !is_board_access_denial {
            body.insert("details".into(), details);
        }
        HttpDenial::json(status, Value::Object(body))
    }

    fn unauthorized() -> Self {
        HttpDenial::error(401, "Unauthorized", None)
    }

    fn forbidden(message: &str) -> Self {
        HttpDenial::error(403, message, None)
    }

    fn forbidden_with(message: &str, code: &str) -> Self {
        HttpDenial::error(403, message, Some(json!({ "code": code })))
    }
}

pub const BOARD_ACCESS_REQUIRED_CODE: &str = "board_access_required";
pub const ISSUE_NOT_VISIBLE_CODE: &str = "issue_not_visible";

/// Which settings pages the operator has hidden; a hidden page is never linked in a
/// board-only denial's remediation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HiddenSettings {
    pub instance_experimental: bool,
    pub instance_plugins: bool,
    pub instance_environments: bool,
}

/// A board page as [label, path], where the path keeps `<prefix>` for the agent to fill.
pub type BoardControlPage = (String, String);

/// What a gate needs to know about the request: the method and denied path for the
/// remediation text, the actor, the route parameter named `id` when one exists, and the
/// hidden-settings and shadow-mode flags.
pub struct RequestCtx<'a> {
    pub method: &'a str,
    pub original_url: &'a str,
    pub actor: &'a Actor,
    pub params_id: Option<&'a str>,
    pub hidden: HiddenSettings,
    pub responsible_user_shadow_mode: bool,
}

const AGENT_PROFILE_TABS: [(&str, (&str, &str)); 8] = [
    ("keys", ("API keys", "api-keys")),
    ("permissions", ("permissions", "permissions")),
    ("budgets", ("budget", "budgets")),
    ("identity", ("identity and instructions", "identity")),
    (
        "instructions-bundle",
        ("identity and instructions", "identity"),
    ),
    (
        "instructions-path",
        ("identity and instructions", "identity"),
    ),
    ("configuration", ("harness settings", "runtime")),
    ("runtime-state", ("harness settings", "runtime")),
];

const COMPANY_BUDGETS_PAGE: (&str, &str) = ("budgets", "/<prefix>/activity/budgets");
const COMPANY_COSTS_PAGE: (&str, &str) = ("costs", "/<prefix>/activity/costs");

const PLUGIN_ADMINISTRATION_SCOPE: &str = "Plugin management is board-only throughout: listing, installing, configuring (including choosing a secret for a plugin setting), enabling, disabling, upgrading and removing plugins have no agent route either. ";
const ENVIRONMENT_ADMINISTRATION_SCOPE: &str = "Execution environments are board-only throughout: listing computers, reading which coding harnesses they support, testing (probing) them and changing them have no agent route either. ";

const REMEDIATION_PREFIX: &str = "This action is board-only by design and this denial is final: no agent credential, tool or other API route can do it, so do not search for one. Stop working on this step and reply now: tell the person that a board user must do it. ";
const REMEDIATION_WITH_PAGE: &str = "They can do it in the Clippy web app: link [Open {label}]({path}), with this conversation's company prefix as <prefix>.";
const REMEDIATION_WITHOUT_PAGE: &str = "They can do it in the Clippy web app or with their own board credentials. Link a page only if you already know its route; do not search for one.";

/// `(req.originalUrl ?? "").split("?")[0]` with the `/api` mount point stripped.
fn denied_api_path(original_url: &str) -> &str {
    let path = original_url.split('?').next().unwrap_or(original_url);
    if path.starts_with("/api/") {
        &path["/api".len()..]
    } else {
        path
    }
}

fn uuid_like(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| {
            byte.is_ascii_hexdigit() || [8, 13, 18, 23].contains(&index) && *byte == b'-'
        })
}

/// `/companies/<segment>/` stripped off the front, when present, keeping the leading slash.
fn without_company_prefix(path: &str) -> &str {
    path.strip_prefix("/companies/")
        .and_then(|rest| rest.find('/').map(|slash| &rest[slash..]))
        .unwrap_or(path)
}

/// The segment after a prefix ends at the next `/` or the end.
fn segment_after<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    path.strip_prefix(prefix)
        .map(|rest| rest.split('/').next().unwrap_or(rest))
}

fn ends_segment(rest_after_segment: &str) -> bool {
    rest_after_segment.is_empty() || rest_after_segment.starts_with('/')
}

fn page(label: &str, path: &str) -> BoardControlPage {
    (label.to_owned(), path.to_owned())
}

fn plugin_control_page(path: &str, hidden: &HiddenSettings) -> Option<BoardControlPage> {
    let rest = path.strip_prefix("/plugins")?;
    let segment = match rest {
        "" | "/" => None,
        _ if rest.starts_with('/') => {
            let segment = rest.trim_start_matches('/');
            Some(segment.split('/').next().unwrap_or(segment))
        }
        _ => return None,
    };
    if hidden.instance_plugins {
        return None;
    }
    const MANAGER_SEGMENTS: [&str; 4] = ["examples", "install", "tools", "ui-contributions"];
    let is_plugin_reference = |segment: &str| {
        let mut chars = segment.chars();
        matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    match segment {
        Some(segment) if is_plugin_reference(segment) && !MANAGER_SEGMENTS.contains(&segment) => {
            Some(page(
                "the plugin's settings",
                &format!("/<prefix>/company/settings/instance/plugins/{segment}"),
            ))
        }
        _ => Some(page(
            "plugin settings",
            "/<prefix>/company/settings/instance/plugins",
        )),
    }
}

fn is_environment_route(path: &str) -> bool {
    // ^\/environment-(?:leases|custom-image-setup-sessions)(?:\/|$)
    if let Some(rest) = path.strip_prefix("/environment-") {
        return ["leases", "custom-image-setup-sessions"]
            .iter()
            .any(|name| rest.strip_prefix(name).is_some_and(ends_segment));
    }
    // ^\/(?:companies\/[^/]+\/)?environments(?:\/|$)
    if let Some(after) = path.strip_prefix("/environments") {
        return ends_segment(after);
    }
    if let Some(rest) = path.strip_prefix("/companies/")
        && let Some((_, after_company)) = rest.split_once('/')
        && let Some(after) = after_company.strip_prefix("environments")
    {
        return ends_segment(after);
    }
    false
}

fn environment_control_page(path: &str, hidden: &HiddenSettings) -> Option<BoardControlPage> {
    if !is_environment_route(path) || hidden.instance_environments {
        return None;
    }
    Some(page(
        "environment settings",
        "/<prefix>/company/settings/instance/environments",
    ))
}

fn segment_then_boundary(rest: &str, names: &[&str]) -> Option<()> {
    for name in names {
        if let Some(after) = rest.strip_prefix(name)
            && ends_segment(after)
        {
            return Some(());
        }
    }
    None
}

fn board_control_page(ctx: &RequestCtx) -> Option<BoardControlPage> {
    let path = denied_api_path(ctx.original_url);
    if let Some(plugin_page) = plugin_control_page(path, &ctx.hidden) {
        return Some(plugin_page);
    }
    if let Some(environment_page) = environment_control_page(path, &ctx.hidden) {
        return Some(environment_page);
    }

    // /(?:companies\/[^/]+\/)?secrets?(?:[-/]|$)
    let rest = without_company_prefix(path);
    if let Some(after) = rest
        .strip_prefix("/secrets")
        .or_else(|| rest.strip_prefix("/secret"))
        && (after.starts_with('-') || ends_segment(after))
    {
        return Some(page(
            "company secrets",
            "/<prefix>/company/settings/secrets",
        ));
    }

    // /companies\/[^/]+\/(budgets|budget-incidents|costs|prompt-injection-prevention|
    //                decision-model|members|invites|join-requests|(tools\/)?gateways)
    if let Some(rest) = path.strip_prefix("/companies/")
        && let Some((_, rest)) = rest.split_once('/')
    {
        if segment_then_boundary(rest, &["budgets", "budget-incidents"]).is_some() {
            return Some(page(COMPANY_BUDGETS_PAGE.0, COMPANY_BUDGETS_PAGE.1));
        }
        if segment_then_boundary(rest, &["costs"]).is_some() {
            return Some(page(COMPANY_COSTS_PAGE.0, COMPANY_COSTS_PAGE.1));
        }
        if segment_then_boundary(rest, &["prompt-injection-prevention", "decision-model"]).is_some()
        {
            return Some(page(
                "connection settings",
                "/<prefix>/company/settings/connections",
            ));
        }
        if segment_then_boundary(rest, &["members", "invites", "join-requests"]).is_some() {
            return Some(page(
                "company members",
                "/<prefix>/company/settings/members",
            ));
        }
        let gateways = rest.strip_prefix("tools/").unwrap_or(rest);
        if segment_then_boundary(gateways, &["gateways"]).is_some() {
            return Some(page("tool gateways", "/<prefix>/apps/gateways"));
        }
    }
    if path.starts_with("/tool-gateway/") {
        return Some(page("tool gateways", "/<prefix>/apps/gateways"));
    }

    // /approvals\/([^/]+)
    if let Some(id) = segment_after(path, "/approvals/").filter(|id| !id.is_empty()) {
        return Some(page("the approval", &format!("/<prefix>/approvals/{id}")));
    }

    // /projects\/([^/]+)\/access-members(?:\/|$)
    if let Some(rest) = path.strip_prefix("/projects/")
        && let Some((project_id, after)) = rest.split_once('/')
        && after.starts_with("access-members")
        && ends_segment(&after["access-members".len()..])
    {
        let project_id = [Some(project_id), ctx.params_id]
            .into_iter()
            .flatten()
            .find(|id| uuid_like(id));
        if let Some(project_id) = project_id {
            return Some(page(
                "the project's access settings",
                &format!("/<prefix>/projects/{project_id}/configuration"),
            ));
        }
    }

    // /agents\/([0-9a-f-]{36})(?:\/([^/]+))?(?:\/|$)
    if let Some(rest) = path.strip_prefix("/agents/") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 36
            && bytes[..36]
                .iter()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F' | b'-'))
        {
            let agent_id = &rest[..36];
            let after = &rest[36..];
            let tab = after.strip_prefix('/').map(|tab| {
                let (name, remainder) = tab.split_once('/').unwrap_or((tab, ""));
                (name, remainder)
            });
            let tab = tab
                .filter(|(_, remainder)| ends_segment(remainder))
                .and_then(|(name, _)| {
                    AGENT_PROFILE_TABS
                        .iter()
                        .find(|(key, _)| *key == name)
                        .map(|(_, page)| *page)
                });
            return Some(match tab {
                Some((label, path)) => page(
                    &format!("the agent's {label}"),
                    &format!("/<prefix>/agents/{agent_id}/{path}"),
                ),
                None => page(
                    "the agent's profile",
                    &format!("/<prefix>/agents/{agent_id}"),
                ),
            });
        }
    }

    // /companies\/[^/]+(?:\/(?:archive|branding|settings))?\/?$
    if let Some(rest) = path.strip_prefix("/companies/") {
        let (segment, after) = rest.split_once('/').unwrap_or((rest, ""));
        if !segment.is_empty() {
            let after = after.strip_suffix('/').unwrap_or(after);
            if after.is_empty() || after == "archive" || after == "branding" || after == "settings"
            {
                return Some(page("company settings", "/<prefix>/company/settings"));
            }
        }
    }

    // /instance\/settings\/experimental\/?$
    if path == "/instance/settings/experimental" || path == "/instance/settings/experimental/" {
        if !ctx.hidden.instance_experimental {
            return Some(page(
                "Experimental settings",
                "/<prefix>/company/settings/instance/experimental",
            ));
        }
        return None;
    }

    None
}

fn remediation_where(control_page: Option<&BoardControlPage>) -> String {
    match control_page {
        Some((label, path)) => REMEDIATION_WITH_PAGE
            .replace("{label}", label)
            .replace("{path}", path),
        None => REMEDIATION_WITHOUT_PAGE.to_owned(),
    }
}

/// A board-only denial: agents get the final, actionable remediation; everyone else the
/// bare message.
pub fn board_access_required(
    ctx: &RequestCtx<'_>,
    control_page: Option<BoardControlPage>,
) -> HttpDenial {
    if !matches!(ctx.actor, Actor::Agent(_)) {
        return HttpDenial::forbidden("Board access required");
    }
    let denied_path = denied_api_path(ctx.original_url);
    let page = control_page.or_else(|| board_control_page(ctx));
    let scope = if denied_path == "/plugins" || denied_path.starts_with("/plugins/") {
        PLUGIN_ADMINISTRATION_SCOPE
    } else if is_environment_route(denied_path) {
        ENVIRONMENT_ADMINISTRATION_SCOPE
    } else {
        ""
    };
    let remediation = format!(
        "{REMEDIATION_PREFIX}{scope}{}",
        remediation_where(page.as_ref())
    );
    HttpDenial::error(
        403,
        "Board access required",
        Some(json!({
            "code": BOARD_ACCESS_REQUIRED_CODE,
            "remediation": remediation,
        })),
    )
}

pub fn assert_authenticated(ctx: &RequestCtx) -> Result<(), HttpDenial> {
    if matches!(ctx.actor, Actor::None(_)) {
        return Err(HttpDenial::unauthorized());
    }
    Ok(())
}

/// Board-only. Pass `control_page` when the board control lives on a different page from
/// the one the route path implies.
pub fn assert_board(
    ctx: &RequestCtx<'_>,
    control_page: Option<BoardControlPage>,
) -> Result<(), HttpDenial> {
    if !matches!(ctx.actor, Actor::Board(_)) {
        return Err(board_access_required(ctx, control_page));
    }
    Ok(())
}

pub fn has_board_org_access(ctx: &RequestCtx) -> bool {
    let Actor::Board(board) = ctx.actor else {
        return false;
    };
    if board.source == ActorSource::LocalImplicit || board.is_instance_admin {
        return true;
    }
    !board.company_ids.is_empty()
}

pub fn assert_board_org_access(ctx: &RequestCtx) -> Result<(), HttpDenial> {
    assert_board(ctx, None)?;
    if has_board_org_access(ctx) {
        return Ok(());
    }
    Err(HttpDenial::forbidden(
        "Company membership or instance admin access required",
    ))
}

pub fn assert_board_or_agent(ctx: &RequestCtx) -> Result<(), HttpDenial> {
    match ctx.actor {
        Actor::Agent(_) => Ok(()),
        Actor::Board(_) => assert_board_org_access(ctx),
        Actor::None(_) => Err(HttpDenial::forbidden("Board or agent access required")),
    }
}

pub fn assert_instance_admin(ctx: &RequestCtx) -> Result<(), HttpDenial> {
    assert_board(ctx, None)?;
    let Actor::Board(board) = ctx.actor else {
        return Ok(());
    };
    if board.source == ActorSource::LocalImplicit || board.is_instance_admin {
        return Ok(());
    }
    Err(HttpDenial::forbidden("Instance admin access required"))
}

fn safe_method(method: &str) -> bool {
    let method = method.to_ascii_uppercase();
    method == "GET" || method == "HEAD" || method == "OPTIONS"
}

fn is_viewer(membership: &Membership) -> bool {
    membership.membership_role.as_deref() == Some("viewer")
}

/// The responsible-user denial: enforced throws, shadow mode only logs (the log itself is
/// the server's, not part of the response).
fn responsible_user_deny(
    ctx: &RequestCtx<'_>,
    code: &str,
    message: &str,
) -> Result<(), HttpDenial> {
    if ctx.responsible_user_shadow_mode {
        return Ok(());
    }
    Err(HttpDenial::error(
        403,
        message,
        Some(json!({ "code": code })),
    ))
}

pub fn assert_company_access(ctx: &RequestCtx<'_>, company_id: &str) -> Result<(), HttpDenial> {
    assert_authenticated(ctx)?;
    let Actor::Agent(agent) = ctx.actor else {
        return board_company_access(ctx, company_id);
    };
    if agent.company_id.as_deref() != Some(company_id) {
        return Err(HttpDenial::forbidden(
            "Agent key cannot access another company",
        ));
    }
    if agent
        .on_behalf_of_user_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty())
    {
        let membership = agent.on_behalf_of_memberships.iter().find(|membership| {
            membership.company_id == company_id && membership.status == "active"
        });
        let Some(membership) = membership else {
            return responsible_user_deny(
                ctx,
                "RESPONSIBLE_USER_UNAVAILABLE",
                "Responsible user is unavailable for this company",
            );
        };
        if !safe_method(ctx.method) && is_viewer(membership) {
            return responsible_user_deny(
                ctx,
                "RESPONSIBLE_USER_UNAUTHORIZED",
                "Responsible user is not authorized for write access",
            );
        }
    }
    Ok(())
}

/// The board half of `assertCompanyAccess`: everything the local-implicit branch skips.
fn board_company_access(ctx: &RequestCtx<'_>, company_id: &str) -> Result<(), HttpDenial> {
    let Actor::Board(board) = ctx.actor else {
        return Ok(());
    };
    if board.source == ActorSource::LocalImplicit {
        return Ok(());
    }
    if board.source == ActorSource::BoardKey {
        if board
            .key_company_id
            .as_deref()
            .is_some_and(|key_company| key_company != company_id)
        {
            return Err(HttpDenial::forbidden_with(
                "Board API key is scoped to another company",
                "company_scope_denied",
            ));
        }
        if let Some(scopes) = &board.key_scopes {
            let has_channel_restriction = scopes.channels.is_some();
            let allows_wildcard_action = scopes
                .actions
                .as_ref()
                .is_some_and(|actions| actions.iter().any(|action| action.trim() == "*"));
            if has_channel_restriction || (scopes.actions.is_some() && !allows_wildcard_action) {
                return Err(HttpDenial::forbidden_with(
                    "Scoped board API key cannot access unrestricted company routes",
                    "scope_denied",
                ));
            }
        }
    }
    if !board.company_ids.iter().any(|id| id == company_id) {
        return Err(HttpDenial::forbidden(
            "User does not have access to this company",
        ));
    }
    if !safe_method(ctx.method) && !board.is_instance_admin {
        let membership = board
            .memberships
            .iter()
            .find(|membership| membership.company_id == company_id);
        let Some(membership) = membership else {
            return Err(HttpDenial::forbidden(
                "User does not have active company access",
            ));
        };
        if membership.status != "active" {
            return Err(HttpDenial::forbidden(
                "User does not have active company access",
            ));
        }
        if is_viewer(membership) {
            return Err(HttpDenial::forbidden("Viewer access is read-only"));
        }
    }
    Ok(())
}

/// The non-throwing access check behind the existence-oracle-free 404 pattern. Signed-in
/// instance admins do NOT get blanket access to companies they are not a member of.
pub fn has_company_access(ctx: &RequestCtx<'_>, company_id: &str) -> bool {
    match ctx.actor {
        Actor::None(_) => false,
        Actor::Agent(agent) => agent.company_id.as_deref() == Some(company_id),
        Actor::Board(board) => {
            board.source == ActorSource::LocalImplicit
                || board.company_ids.iter().any(|id| id == company_id)
        }
    }
}

/// The 404 for a task lookup: deleted, private and other-company tasks all answer the same,
/// so it never says which.
pub fn issue_not_found_body(ctx: &RequestCtx) -> Value {
    let Actor::Agent(_) = ctx.actor else {
        return json!({ "error": "Issue not found" });
    };
    json!({
        "error": "Issue not found",
        "code": ISSUE_NOT_VISIBLE_CODE,
        "remediation": "No task with this ID or identifier is visible to you. A deleted task, a private task you were not given and a task in another company all get this same answer, so this lookup is final: do not search for the task through other routes, lists, activity, files or hosts, and do not open a similarly named task in its place. Reply now: tell the person you cannot open it here, and that if it still exists they can share it with you from its sharing controls or paste the parts they need.",
    })
}

/// A company-scoped resource as `getAccessibleResource` sees it.
pub trait CompanyScoped {
    fn company_id(&self) -> &str;
    /// The conversation-privacy verdict, which the responsibility-privacy service owns.
    fn conversation_readable(&self, _actor: &Actor) -> bool {
        true
    }
}

/// The existence-oracle-free 404 pattern: missing and cross-tenant resources answer the
/// same body, accessible ones still run the write-path gates.
pub fn accessible_resource<T: CompanyScoped>(
    ctx: &RequestCtx<'_>,
    resource: Option<&T>,
    not_found_message: &str,
) -> Result<(), HttpDenial> {
    let Some(resource) = resource else {
        return Err(HttpDenial::json(404, json!({ "error": not_found_message })));
    };
    if !has_company_access(ctx, resource.company_id()) || !resource.conversation_readable(ctx.actor)
    {
        return Err(HttpDenial::json(404, json!({ "error": not_found_message })));
    }
    assert_company_access(ctx, resource.company_id())
}

/// One `agents:create` permission decision, as `accessService.decide` reports it for a board
/// actor. Only the fields the denial body carries are kept.
#[derive(Clone, Debug, PartialEq)]
pub struct GrantDecision {
    pub allowed: bool,
    pub reason: &'static str,
    pub explanation: String,
}

/// The `principal_permission_grants` row for one principal and permission key, or `None`.
async fn find_user_grant(
    db: &PgPool,
    company_id: &str,
    user_id: &str,
    permission_key: &str,
) -> Result<Option<Value>, sqlx::Error> {
    // The source selects the whole row and takes the first; `scope` is the only field the
    // decision reads, and there is no order clause, so `limit 1` sees the same row the same
    // way the source does.
    let row = sqlx::query(
        "select scope from principal_permission_grants \
         where company_id = $1::uuid and principal_type = 'user' \
           and principal_id = $2 and permission_key = $3 \
         limit 1",
    )
    .bind(company_id)
    .bind(user_id)
    .bind(permission_key)
    .fetch_optional(db)
    .await?;
    Ok(row.and_then(|row| row.get::<Option<Value>, _>(0)))
}

/// The user's active membership row for a company, or `None`.
async fn active_user_membership(
    db: &PgPool,
    company_id: &str,
    user_id: &str,
) -> Result<Option<String>, sqlx::Error> {
    let row = sqlx::query(
        "select membership_role from company_memberships \
         where company_id = $1::uuid and principal_type = 'user' \
           and principal_id = $2 and status = 'active' \
         limit 1",
    )
    .bind(company_id)
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(row.and_then(|row| row.get::<Option<String>, _>(0)))
}

/// `readInstanceAdmin`: any `instance_admin` role row for the user.
async fn db_instance_admin(db: &PgPool, user_id: &str) -> Result<bool, sqlx::Error> {
    let row = sqlx::query(
        "select 1 as one from instance_user_roles \
         where user_id = $1 and role = 'instance_admin' limit 1",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(row.is_some())
}

/// `decidePrincipalGrant` for a user principal. With no requested scope (the only shape this
/// route passes), a grant with any scope fails closed and an unscoped grant passes.
fn decide_user_grant(
    membership_role: Option<String>,
    grant_scope: Option<&Value>,
) -> GrantDecision {
    let Some(_role) = membership_role else {
        return GrantDecision {
            allowed: false,
            reason: "deny_missing_membership",
            explanation: "This user is not an active member of this company.".into(),
        };
    };
    let unscoped = match grant_scope {
        None | Some(Value::Null) => true,
        Some(Value::Object(scope)) => scope.is_empty(),
        Some(_) => false,
    };
    if !unscoped {
        return GrantDecision {
            allowed: false,
            reason: "deny_scope",
            explanation: "Permission agents:create does not cover the requested scope.".into(),
        };
    }
    GrantDecision {
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by explicit grant agents:create.".into(),
    }
}

/// The board-actor `decideBase` slice these run-read routes need. `agents:create` decides on
/// an explicit permission grant; `company_scope:read` and `issue:read` are the membership-key
/// actions (no permission key in the source's map). Everything else in the source's board
/// branch (attention routing, cloud-tenant membership, task-assignment policy, MCP scopes)
/// never runs for these actions; those branches stay unported.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoardAction {
    AgentsCreate,
    CompanyScopeRead,
    IssueRead,
}

/// `decideBase` for a board actor.
pub async fn decide_base_board(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
    action: BoardAction,
) -> Result<GrantDecision, sqlx::Error> {
    let Actor::Board(board) = ctx.actor else {
        return Ok(GrantDecision {
            allowed: false,
            reason: "deny_unauthenticated",
            explanation: "Authentication required.".into(),
        });
    };
    if board.source == ActorSource::LocalImplicit {
        return Ok(GrantDecision {
            allowed: true,
            reason: "allow_local_board",
            explanation: "Allowed because the actor is the local implicit board.".into(),
        });
    }
    // MCP grants never use the instance-admin elevation, and a cloud-tenant actor trusts only
    // its attested flag, never the database rows.
    if !board.ignore_instance_admin
        && board.source != ActorSource::McpOauth
        && (board.is_instance_admin
            || (board.source != ActorSource::CloudTenant && db_instance_admin(db, &board.user_id).await?))
    {
        return Ok(GrantDecision {
            allowed: true,
            reason: "allow_instance_admin",
            explanation: "Allowed because the actor is an instance admin.".into(),
        });
    }
    if board.user_id.is_empty() {
        return Ok(GrantDecision {
            allowed: false,
            reason: "deny_unauthenticated",
            explanation: "Board user id is required.".into(),
        });
    }
    match action {
        BoardAction::AgentsCreate => {
            let membership_role = active_user_membership(db, company_id, &board.user_id).await?;
            let grant_scope = find_user_grant(db, company_id, &board.user_id, "agents:create").await?;
            Ok(decide_user_grant(membership_role, grant_scope.as_ref()))
        }
        // The membership-key actions allow any active company membership, viewer included;
        // without one the denial names the missing membership.
        BoardAction::CompanyScopeRead | BoardAction::IssueRead => {
            let membership = active_user_membership(db, company_id, &board.user_id).await?;
            if membership.is_some() {
                Ok(GrantDecision {
                    allowed: true,
                    reason: "allow_simple_company_member",
                    explanation: "Allowed by standard same-company board membership visibility.".into(),
                })
            } else {
                Ok(GrantDecision {
                    allowed: false,
                    reason: "deny_missing_membership",
                    explanation: "This user is not an active member of this company.".into(),
                })
            }
        }
    }
}

/// `assertRunTelemetryReadAllowed`'s denial: a plain 403 body, no code or remediation.
pub fn run_telemetry_denial() -> HttpDenial {
    HttpDenial::json(
        403,
        json!({ "error": "Run telemetry is outside this actor's authorization boundary" }),
    )
}

/// The board `company_scope:read` decision, as `assertRunTelemetryReadAllowed` uses it.
pub async fn decide_run_telemetry_read(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
) -> Result<GrantDecision, sqlx::Error> {
    decide_base_board(db, ctx, company_id, BoardAction::CompanyScopeRead).await
}

/// `assertBoardCanManageAgentsForCompany` as the read routes use it. The route has already run
/// `assertBoard`, so the actor branch for agent keys with a connection-request context
/// (`connectionRequestContext` + `context.reauthorize()`, wave 5+) is unreachable in this
/// envelope; it is stubbed with the denial its missing context would throw. Board actors pass
/// `assertCompanyAccess` and then need the company-scope `agents:create` grant (or the local
/// implicit board / instance-admin elevation).
///
/// `Ok(None)` is allowed; `Ok(Some(denial))` is the exact body to answer with.
pub async fn assert_board_can_manage_agents_for_company(
    db: &PgPool,
    ctx: &RequestCtx<'_>,
    company_id: &str,
) -> Result<Option<HttpDenial>, sqlx::Error> {
    if matches!(ctx.actor, Actor::Agent(_)) {
        // Unreachable after `assertBoard`: an agent key here has no connection-request
        // context, which is exactly the denial the source throws for it.
        return Ok(Some(HttpDenial::forbidden(
            "Connection management authority is required",
        )));
    }
    if let Err(denial) = assert_board(ctx, None) {
        return Ok(Some(denial));
    }
    if let Err(denial) = assert_company_access(ctx, company_id) {
        return Ok(Some(denial));
    }
    let decision = decide_base_board(db, ctx, company_id, BoardAction::AgentsCreate).await?;
    if decision.allowed {
        return Ok(None);
    }
    // `authorizationDeniedDetails` keeps the reason (and code when present); this decision
    // never carries an interaction denial.
    Ok(Some(HttpDenial::error(
        403,
        &decision.explanation,
        Some(json!({ "reason": decision.reason })),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::actor::{AgentActor, BoardActor, KeyScopes};

    fn board(source: ActorSource) -> Actor {
        Actor::Board(BoardActor {
            user_id: "u-1".into(),
            session_id: None,
            user_name: None,
            user_email: None,
            company_ids: vec!["c-1".into()],
            memberships: vec![Membership {
                company_id: "c-1".into(),
                membership_role: Some("operator".into()),
                status: "active".into(),
            }],
            is_instance_admin: false,
            ignore_instance_admin: false,
            key_id: None,
            key_company_id: None,
            key_locked_profile: None,
            key_scopes: None,
            run_id: None,
            source,
        })
    }

    fn agent(company_id: &str) -> Actor {
        Actor::Agent(AgentActor {
            agent_id: Some("a-1".into()),
            company_id: Some(company_id.into()),
            key_id: None,
            key_scope: None,
            run_id: None,
            on_behalf_of_user_id: None,
            on_behalf_of_memberships: Vec::new(),
            identity_context_id: None,
            authorizing_user_id: None,
            source: ActorSource::AgentKey,
        })
    }

    fn ctx<'a>(actor: &'a Actor, method: &'a str, url: &'a str) -> RequestCtx<'a> {
        RequestCtx {
            method,
            original_url: url,
            actor,
            params_id: None,
            hidden: HiddenSettings::default(),
            responsible_user_shadow_mode: false,
        }
    }

    #[test]
    fn denied_api_path_strips_the_mount_and_query() {
        assert_eq!(
            denied_api_path("/api/companies/c1/cases?x=1"),
            "/companies/c1/cases"
        );
        assert_eq!(denied_api_path("/api"), "/api");
        assert_eq!(denied_api_path("/mcp/gateways/gw_x"), "/mcp/gateways/gw_x");
    }

    #[test]
    fn assert_authenticated_answers_the_default_unauthorized_body() {
        let none = super::super::actor::none_actor();
        let denial = assert_authenticated(&ctx(&none, "GET", "/api/x")).expect_err("denied");
        assert_eq!(denial.status, 401);
        assert_eq!(denial.body.to_string(), r#"{"error":"Unauthorized"}"#);
    }

    #[test]
    fn a_board_only_denial_for_a_board_actor_is_the_bare_message() {
        let b = board(ActorSource::Session);
        let denial = board_access_required(&ctx(&b, "GET", "/api/companies"), None);
        assert_eq!(denial.status, 403);
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Board access required"}"#
        );
    }

    #[test]
    fn an_agent_board_only_denial_carries_the_remediation() {
        let a = agent("c-1");
        let denial = board_access_required(&ctx(&a, "GET", "/api/companies"), None);
        assert_eq!(
            denial.body.to_string(),
            format!(
                r#"{{"error":"Board access required","code":"board_access_required","remediation":"{}They can do it in the Clippy web app or with their own board credentials. Link a page only if you already know its route; do not search for one."}}"#,
                REMEDIATION_PREFIX
            )
        );
    }

    #[test]
    fn the_denied_route_chooses_the_remediation_page_link() {
        let a = agent("c-1");
        let denial = board_access_required(&ctx(&a, "GET", "/api/approvals/abc123"), None);
        let remediation = denial
            .body
            .get("remediation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            remediation.contains("[Open the approval](/<prefix>/approvals/abc123)"),
            "{remediation}"
        );

        let denial = board_access_required(&ctx(&a, "GET", "/api/companies/c1/budgets"), None);
        let remediation = denial
            .body
            .get("remediation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            remediation.contains("[Open budgets](/<prefix>/activity/budgets)"),
            "{remediation}"
        );

        let denial = board_access_required(
            &ctx(
                &a,
                "GET",
                "/api/agents/0123456789abcdef0123456789abcdef0123/budgets",
            ),
            None,
        );
        let remediation = denial
            .body
            .get("remediation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(remediation.contains("[Open the agent's budget](/<prefix>/agents/0123456789abcdef0123456789abcdef0123/budgets)"), "{remediation}");

        let denial = board_access_required(&ctx(&a, "GET", "/api/plugins"), None);
        let remediation = denial
            .body
            .get("remediation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            remediation.contains(PLUGIN_ADMINISTRATION_SCOPE.trim_end()),
            "{remediation}"
        );
        assert!(
            remediation
                .contains("[Open plugin settings](/<prefix>/company/settings/instance/plugins)"),
            "{remediation}"
        );

        let denial = board_access_required(&ctx(&a, "GET", "/api/companies/c1/environments"), None);
        let remediation = denial
            .body
            .get("remediation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            remediation.contains(ENVIRONMENT_ADMINISTRATION_SCOPE.trim_end()),
            "{remediation}"
        );
    }

    #[test]
    fn an_explicit_control_page_overrides_the_route_derived_one() {
        let a = agent("c-1");
        let denial = board_access_required(
            &ctx(&a, "GET", "/api/companies/c1"),
            Some(page("budgets", "/<prefix>/activity/budgets")),
        );
        let remediation = denial
            .body
            .get("remediation")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            remediation.contains("[Open budgets](/<prefix>/activity/budgets)"),
            "{remediation}"
        );
    }

    #[test]
    fn board_org_access_follows_the_source_rules() {
        let implicit = board(ActorSource::LocalImplicit);
        assert!(has_board_org_access(&ctx(&implicit, "GET", "/api/x")));
        let admin = Actor::Board(BoardActor {
            is_instance_admin: true,
            company_ids: Vec::new(),
            ..match board(ActorSource::Session) {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        assert!(has_board_org_access(&ctx(&admin, "GET", "/api/x")));
        let mut scoped = match board(ActorSource::BoardKey) {
            Actor::Board(b) => b,
            _ => unreachable!(),
        };
        scoped.company_ids = Vec::new();
        let scoped = Actor::Board(scoped);
        assert!(!has_board_org_access(&ctx(&scoped, "GET", "/api/x")));
        let denial = assert_board_org_access(&ctx(&scoped, "GET", "/api/x")).expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Company membership or instance admin access required"}"#
        );
    }

    #[test]
    fn board_or_agent_denies_everything_else() {
        let none = super::super::actor::none_actor();
        let denial = assert_board_or_agent(&ctx(&none, "GET", "/api/x")).expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Board or agent access required"}"#
        );
    }

    #[test]
    fn instance_admin_required_for_plain_sessions() {
        let session = board(ActorSource::Session);
        let denial = assert_instance_admin(&ctx(&session, "GET", "/api/x")).expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Instance admin access required"}"#
        );
        let implicit = board(ActorSource::LocalImplicit);
        assert!(assert_instance_admin(&ctx(&implicit, "GET", "/api/x")).is_ok());
    }

    #[test]
    fn an_agent_key_cannot_reach_another_company() {
        let a = agent("c-2");
        let denial = assert_company_access(&ctx(&a, "GET", "/api/x"), "c-1").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Agent key cannot access another company"}"#
        );
    }

    #[test]
    fn the_local_implicit_branch_skips_the_board_checks() {
        let implicit = board(ActorSource::LocalImplicit);
        // Not in company_ids, not a key, non-safe method: still allowed.
        assert!(assert_company_access(&ctx(&implicit, "DELETE", "/api/x"), "c-9").is_ok());
    }

    #[test]
    fn scoped_board_keys_hit_the_scope_denials() {
        let key_scoped = Actor::Board(BoardActor {
            key_company_id: Some("c-2".into()),
            ..match board(ActorSource::BoardKey) {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        let denial =
            assert_company_access(&ctx(&key_scoped, "GET", "/api/x"), "c-1").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Board API key is scoped to another company","code":"company_scope_denied","details":{"code":"company_scope_denied"}}"#
        );

        let channel_scoped = Actor::Board(BoardActor {
            key_scopes: Some(KeyScopes {
                channels: Some(vec!["slack".into()]),
                actions: None,
            }),
            company_ids: vec!["c-1".into()],
            ..match board(ActorSource::BoardKey) {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        let denial = assert_company_access(&ctx(&channel_scoped, "GET", "/api/x"), "c-1")
            .expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Scoped board API key cannot access unrestricted company routes","code":"scope_denied","details":{"code":"scope_denied"}}"#
        );

        // A wildcard action alone does not restrict.
        let wildcard = Actor::Board(BoardActor {
            key_scopes: Some(KeyScopes {
                channels: None,
                actions: Some(vec![" * ".into()]),
            }),
            company_ids: vec!["c-1".into()],
            ..match board(ActorSource::BoardKey) {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        assert!(assert_company_access(&ctx(&wildcard, "GET", "/api/x"), "c-1").is_ok());
    }

    #[test]
    fn session_actors_need_membership_and_active_non_viewer_writes() {
        let session = board(ActorSource::Session);
        let denial =
            assert_company_access(&ctx(&session, "GET", "/api/x"), "c-9").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"User does not have access to this company"}"#
        );

        let inactive = Actor::Board(BoardActor {
            memberships: vec![Membership {
                company_id: "c-1".into(),
                membership_role: Some("operator".into()),
                status: "invited".into(),
            }],
            ..match board(ActorSource::Session) {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        let denial =
            assert_company_access(&ctx(&inactive, "POST", "/api/x"), "c-1").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"User does not have active company access"}"#
        );

        let viewer = Actor::Board(BoardActor {
            memberships: vec![Membership {
                company_id: "c-1".into(),
                membership_role: Some("viewer".into()),
                status: "active".into(),
            }],
            ..match board(ActorSource::Session) {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        let denial =
            assert_company_access(&ctx(&viewer, "POST", "/api/x"), "c-1").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Viewer access is read-only"}"#
        );
        // Reads stay allowed for viewers.
        assert!(assert_company_access(&ctx(&viewer, "GET", "/api/x"), "c-1").is_ok());
        // And admins skip the membership write check.
        let admin = Actor::Board(BoardActor {
            is_instance_admin: true,
            ..match viewer {
                Actor::Board(b) => b,
                _ => unreachable!(),
            }
        });
        assert!(assert_company_access(&ctx(&admin, "POST", "/api/x"), "c-1").is_ok());
    }

    #[test]
    fn responsible_user_intersections_deny_enforced_and_pass_shadow() {
        let a = Actor::Agent(AgentActor {
            company_id: Some("c-1".into()),
            on_behalf_of_user_id: Some("u-9".into()),
            on_behalf_of_memberships: Vec::new(),
            ..match agent("c-1") {
                Actor::Agent(a) => a,
                _ => unreachable!(),
            }
        });
        let denial = assert_company_access(&ctx(&a, "GET", "/api/x"), "c-1").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Responsible user is unavailable for this company","code":"RESPONSIBLE_USER_UNAVAILABLE","details":{"code":"RESPONSIBLE_USER_UNAVAILABLE"}}"#
        );

        let viewer = Actor::Agent(AgentActor {
            company_id: Some("c-1".into()),
            on_behalf_of_user_id: Some("u-9".into()),
            on_behalf_of_memberships: vec![Membership {
                company_id: "c-1".into(),
                membership_role: Some("viewer".into()),
                status: "active".into(),
            }],
            ..match agent("c-1") {
                Actor::Agent(a) => a,
                _ => unreachable!(),
            }
        });
        let denial =
            assert_company_access(&ctx(&viewer, "POST", "/api/x"), "c-1").expect_err("denied");
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Responsible user is not authorized for write access","code":"RESPONSIBLE_USER_UNAUTHORIZED","details":{"code":"RESPONSIBLE_USER_UNAUTHORIZED"}}"#
        );
        // Reads stay allowed for the viewer's responsible user.
        assert!(assert_company_access(&ctx(&viewer, "GET", "/api/x"), "c-1").is_ok());

        // Shadow mode defers the same denial to the log.
        let mut shadow = ctx(&a, "GET", "/api/x");
        shadow.responsible_user_shadow_mode = true;
        assert!(assert_company_access(&shadow, "c-1").is_ok());
    }

    #[test]
    fn has_company_access_never_grants_across_tenants() {
        let none = super::super::actor::none_actor();
        let session = board(ActorSource::Session);
        let implicit = board(ActorSource::LocalImplicit);
        let a = agent("c-2");
        assert!(!has_company_access(&ctx(&none, "GET", "/api/x"), "c-1"));
        assert!(has_company_access(&ctx(&session, "GET", "/api/x"), "c-1"));
        assert!(!has_company_access(&ctx(&session, "GET", "/api/x"), "c-9"));
        assert!(has_company_access(
            &ctx(&implicit, "GET", "/api/x"),
            "c-anything"
        ));
        assert!(has_company_access(&ctx(&a, "GET", "/api/x"), "c-2"));
        assert!(!has_company_access(&ctx(&a, "GET", "/api/x"), "c-1"));
    }

    #[test]
    fn the_issue_404_hides_existence_from_agents_only() {
        let session = board(ActorSource::Session);
        assert_eq!(
            issue_not_found_body(&ctx(&session, "GET", "/api/x")).to_string(),
            r#"{"error":"Issue not found"}"#
        );
        let a = agent("c-1");
        let body = issue_not_found_body(&ctx(&a, "GET", "/api/x"));
        assert_eq!(
            body.get("code").and_then(Value::as_str),
            Some(ISSUE_NOT_VISIBLE_CODE)
        );
        assert_eq!(
            body.get("remediation").and_then(Value::as_str),
            Some(
                "No task with this ID or identifier is visible to you. A deleted task, a private task you were not given and a task in another company all get this same answer, so this lookup is final: do not search for the task through other routes, lists, activity, files or hosts, and do not open a similarly named task in its place. Reply now: tell the person you cannot open it here, and that if it still exists they can share it with you from its sharing controls or paste the parts they need."
            )
        );
    }

    struct Resource {
        company: &'static str,
    }

    impl CompanyScoped for Resource {
        fn company_id(&self) -> &str {
            self.company
        }
    }

    #[test]
    fn accessible_resource_answers_the_same_404_for_missing_and_cross_tenant() {
        let session = board(ActorSource::Session);
        let of = || ctx(&session, "GET", "/api/x");
        let missing_denial =
            accessible_resource(&of(), None::<&Resource>, "Goal not found").expect_err("missing");
        let foreign = Resource { company: "c-9" };
        let cross_denial =
            accessible_resource(&of(), Some(&foreign), "Goal not found").expect_err("cross-tenant");
        assert_eq!(missing_denial.status, 404);
        assert_eq!(missing_denial, cross_denial);
        assert_eq!(
            missing_denial.body.to_string(),
            r#"{"error":"Goal not found"}"#
        );

        let mine = Resource { company: "c-1" };
        assert!(accessible_resource(&of(), Some(&mine), "Goal not found").is_ok());
    }

    fn lazy_pool() -> sqlx::PgPool {
        sqlx::postgres::PgPoolOptions::new().connect_lazy_with(
            "postgres://clippy:clippy@127.0.0.1:1/none"
                .parse()
                .expect("a test url"),
        )
    }

    #[test]
    fn an_unscoped_grant_allows_and_a_scoped_grant_fails_closed_without_a_requested_scope() {
        let allowed = decide_user_grant(Some("operator".into()), Some(&json!({})));
        assert_eq!(allowed.reason, "allow_explicit_grant");
        assert!(allowed.allowed);

        let scoped = decide_user_grant(Some("operator".into()), Some(&json!({"projectId": "p-1"})));
        assert_eq!(scoped.reason, "deny_scope");

        let missing = decide_user_grant(None, None);
        assert_eq!(missing.reason, "deny_missing_membership");
        assert_eq!(
            missing.explanation,
            "This user is not an active member of this company."
        );
    }

    #[tokio::test]
    async fn the_local_implicit_board_passes_without_touching_the_grant_tables() {
        let db = lazy_pool();
        let implicit = board(ActorSource::LocalImplicit);
        let outcome = assert_board_can_manage_agents_for_company(
            &db,
            &ctx(&implicit, "GET", "/api/agents/x/task-sessions"),
            "c-1",
        )
        .await
        .expect("no database error");
        assert!(outcome.is_none());
    }

    #[tokio::test]
    async fn an_agent_actor_gets_the_connection_authority_denial_as_a_stub() {
        let db = lazy_pool();
        let a = agent("c-1");
        let denial = assert_board_can_manage_agents_for_company(
            &db,
            &ctx(&a, "GET", "/api/agents/x/task-sessions"),
            "c-1",
        )
        .await
        .expect("no database error")
        .expect("denied");
        assert_eq!(denial.status, 403);
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Connection management authority is required"}"#
        );
    }

    #[tokio::test]
    async fn the_denial_body_carries_the_decision_reason_in_details() {
        // The rendering of a deny decision through the error handler: message as error, the
        // details object top-level, no code to lift.
        let denial = HttpDenial::error(
            403,
            "Missing permission: agents:create.",
            Some(json!({ "reason": "deny_missing_grant" })),
        );
        assert_eq!(
            denial.body.to_string(),
            r#"{"error":"Missing permission: agents:create.","details":{"reason":"deny_missing_grant"}}"#
        );
    }
}
