//! The actor a request carries. In local-trusted mode every request starts as the implicit
//! local board; the local peer classification strips that to no actor when the peer belongs
//! to an agent run, and any run id header rides along on whichever actor survives.

use serde_json::Value;

use super::bearer::has_bearer_credentials;
use super::boundary::LocalAgentProcessBoundary;
use crate::boundary::PeerSocket;

/// The run id header a request may carry on any actor (`x-clippy-run-id`).
pub const RUN_ID_HEADER: &str = "x-clippy-run-id";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Membership {
    pub company_id: String,
    pub membership_role: Option<String>,
    pub status: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct KeyScopes {
    pub channels: Option<Vec<String>>,
    pub actions: Option<Vec<String>>,
}

/// Where an authenticated actor's credentials came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActorSource {
    None,
    LocalImplicit,
    Session,
    BoardKey,
    AgentKey,
    AgentJwt,
    McpOauth,
    CloudTenant,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BoardActor {
    pub user_id: String,
    pub session_id: Option<String>,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub company_ids: Vec<String>,
    pub memberships: Vec<Membership>,
    pub is_instance_admin: bool,
    /// A restricted key pretends not to be an instance admin even when its user is one.
    pub ignore_instance_admin: bool,
    pub key_id: Option<String>,
    pub key_company_id: Option<String>,
    pub key_locked_profile: Option<String>,
    pub key_scopes: Option<KeyScopes>,
    pub run_id: Option<String>,
    pub source: ActorSource,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AgentActor {
    pub agent_id: Option<String>,
    pub company_id: Option<String>,
    pub key_id: Option<String>,
    pub key_scope: Option<String>,
    pub run_id: Option<String>,
    pub on_behalf_of_user_id: Option<String>,
    pub on_behalf_of_memberships: Vec<Membership>,
    pub identity_context_id: Option<String>,
    pub authorizing_user_id: Option<String>,
    pub source: ActorSource,
}

#[derive(Clone, Debug, PartialEq)]
pub struct NoneActor {
    pub run_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Actor {
    None(NoneActor),
    Board(BoardActor),
    Agent(AgentActor),
}

impl Actor {
    pub fn source(&self) -> ActorSource {
        match self {
            Actor::None(_) => ActorSource::None,
            Actor::Board(board) => board.source,
            Actor::Agent(agent) => agent.source,
        }
    }

    /// The run id the request carried, attached to whichever actor resolved.
    pub fn run_id(&self) -> Option<&str> {
        match self {
            Actor::None(none) => none.run_id.as_deref(),
            Actor::Board(board) => board.run_id.as_deref(),
            Actor::Agent(agent) => agent.run_id.as_deref(),
        }
    }

    pub fn set_run_id(&mut self, run_id: &str) {
        match self {
            Actor::None(none) => none.run_id = Some(run_id.to_owned()),
            Actor::Board(board) => board.run_id = Some(run_id.to_owned()),
            Actor::Agent(agent) => agent.run_id = Some(run_id.to_owned()),
        }
    }

    /// The JSON shape the activity log records an actor with.
    pub fn to_log_value(&self) -> Value {
        match self {
            Actor::None(_) => Value::Null,
            Actor::Board(board) => {
                let mut value = serde_json::Map::new();
                value.insert("type".into(), Value::String("board".into()));
                value.insert("userId".into(), Value::String(board.user_id.clone()));
                if let Some(name) = &board.user_name {
                    value.insert("userName".into(), Value::String(name.clone()));
                }
                value.insert(
                    "isInstanceAdmin".into(),
                    Value::Bool(board.is_instance_admin),
                );
                Value::Object(value)
            }
            Actor::Agent(agent) => {
                let mut value = serde_json::Map::new();
                value.insert("type".into(), Value::String("agent".into()));
                if let Some(agent_id) = &agent.agent_id {
                    value.insert("agentId".into(), Value::String(agent_id.clone()));
                }
                Value::Object(value)
            }
        }
    }
}

/// The local-trusted default every request starts with.
pub fn implicit_board() -> Actor {
    Actor::Board(BoardActor {
        user_id: "local-board".into(),
        session_id: None,
        user_name: Some("Local Board".into()),
        user_email: None,
        company_ids: Vec::new(),
        memberships: Vec::new(),
        is_instance_admin: true,
        ignore_instance_admin: false,
        key_id: None,
        key_company_id: None,
        key_locked_profile: None,
        key_scopes: None,
        run_id: None,
        source: ActorSource::LocalImplicit,
    })
}

/// The fallback: unauthenticated, and what an agent-run peer is stripped to.
pub fn none_actor() -> Actor {
    Actor::None(NoneActor { run_id: None })
}

/// The bits of a request the resolver reads.
pub struct RequestBits<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub authorization: Option<&'a str>,
    pub run_id_header: Option<&'a str>,
}

/// What actor resolution produced: an actor, or a bearer credential for the credential
/// handlers (which in this wave can only reject).
#[derive(Debug, PartialEq)]
pub enum Resolution {
    Actor(Box<Actor>),
    Bearer(String),
}

/// `POST /api/routine-triggers/public/<24 hex>/fire` with optional trailing slash.
fn is_public_routine_webhook_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/routine-triggers/public/") else {
        return false;
    };
    let Some(rest) = strip_hex(rest, 24) else {
        return false;
    };
    let Some(rest) = rest.strip_prefix("/fire") else {
        return false;
    };
    rest == "/" || rest.is_empty()
}

/// `/mcp/gateways/gw_<32 hex>` with optional trailing slash.
fn is_public_mcp_gateway_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/mcp/gateways/gw_") else {
        return false;
    };
    let Some(rest) = strip_hex(rest, 32) else {
        return false;
    };
    rest == "/" || rest.is_empty()
}

fn strip_hex(text: &str, count: usize) -> Option<&str> {
    let bytes = text.as_bytes();
    if bytes.len() < count
        || !bytes[..count]
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    Some(&text[count..])
}

/// The local-trusted actor resolution: implicit board by default, the public webhook and
/// gateway bypasses first, the peer classification stripping a run's peer to no actor, and
/// the run id header attached last.
pub fn resolve_local_trusted(
    request: &RequestBits,
    boundary: &LocalAgentProcessBoundary,
    socket: Option<&PeerSocket>,
) -> Result<Resolution, super::authz::HttpDenial> {
    if request.method == "POST" && is_public_routine_webhook_path(request.path) {
        return Ok(Resolution::Actor(Box::new(none_actor())));
    }

    let has_bearer = has_bearer_credentials(request.authorization);

    // Public gateway protocol requests carry their own credential, verified by the gateway
    // route; it must not be read as a board key or agent token here.
    if has_bearer && is_public_mcp_gateway_path(request.path) {
        let mut actor = implicit_board();
        if let Some(run_id) = request.run_id_header {
            actor.set_run_id(run_id);
        }
        return Ok(Resolution::Actor(Box::new(actor)));
    }

    if !has_bearer {
        let mut actor = implicit_board();
        if !boundary.grants_implicit_board(socket) {
            actor = none_actor();
        }
        if let Some(run_id) = request.run_id_header {
            actor.set_run_id(run_id);
        }
        return Ok(Resolution::Actor(Box::new(actor)));
    }

    let header = request.authorization.unwrap_or_default();
    let token = super::bearer::bearer_token(header);
    let Some(token) = token.filter(|token| !token.is_empty()) else {
        return Err(super::bearer::reject_empty_bearer());
    };
    Ok(Resolution::Bearer(token.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::boundary::Classification;

    fn boundary() -> LocalAgentProcessBoundary {
        LocalAgentProcessBoundary::new(std::process::id())
    }

    fn socket() -> PeerSocket {
        PeerSocket {
            remote_address: "127.0.0.1".into(),
            remote_port: 45678,
            local_address: "127.0.0.1".into(),
            local_port: 3100,
        }
    }

    fn request<'a>(
        method: &'a str,
        path: &'a str,
        authorization: Option<&'a str>,
        run_id: Option<&'a str>,
    ) -> RequestBits<'a> {
        RequestBits {
            method,
            path,
            authorization,
            run_id_header: run_id,
        }
    }

    #[test]
    fn a_bearer_free_local_request_is_the_implicit_board_with_the_run_id() {
        let peer = socket();
        let boundary = boundary();
        boundary.memoize_classification(&peer, Classification::Operator);
        let resolution = resolve_local_trusted(
            &request("GET", "/api/companies", None, Some("run-9")),
            &boundary,
            Some(&peer),
        )
        .unwrap_or_else(|denial| panic!("{denial:?}"));
        match resolution {
            Resolution::Actor(boxed) => {
                let Actor::Board(board) = &*boxed else {
                    unreachable!()
                };
                assert_eq!(board.user_id, "local-board");
                assert_eq!(board.user_name.as_deref(), Some("Local Board"));
                assert!(board.is_instance_admin);
                assert_eq!(board.source, ActorSource::LocalImplicit);
                assert_eq!(board.run_id.as_deref(), Some("run-9"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_peer_from_an_agent_run_is_stripped_to_none_but_keeps_the_run_id() {
        let peer = socket();
        let boundary = boundary();
        boundary.memoize_classification(&peer, Classification::AgentRun);
        let resolution = resolve_local_trusted(
            &request("GET", "/api/companies", None, Some("run-9")),
            &boundary,
            Some(&peer),
        )
        .unwrap_or_else(|denial| panic!("{denial:?}"));
        match resolution {
            Resolution::Actor(boxed) => {
                let Actor::None(none) = &*boxed else {
                    unreachable!()
                };
                assert_eq!(none.run_id.as_deref(), Some("run-9"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_public_routine_webhook_path_stays_unauthenticated() {
        let resolution = resolve_local_trusted(
            &request(
                "POST",
                "/api/routine-triggers/public/abcdef0123456789abcdef01/fire",
                None,
                None,
            ),
            &boundary(),
            None,
        )
        .unwrap_or_else(|denial| panic!("{denial:?}"));
        assert_eq!(
            resolution,
            Resolution::Actor(Box::new(Actor::None(NoneActor { run_id: None })))
        );
    }

    #[test]
    fn the_public_routine_webhook_path_is_strict() {
        assert!(!is_public_routine_webhook_path(
            "/api/routine-triggers/public/ABCDEF0123456789ABCDEF01/fire"
        ));
        assert!(!is_public_routine_webhook_path(
            "/api/routine-triggers/public/abcdef0123456789abcdef0/fire"
        ));
        assert!(!is_public_routine_webhook_path(
            "/api/routine-triggers/public/abcdef0123456789abcdef01/fire/x"
        ));
        assert!(is_public_routine_webhook_path(
            "/api/routine-triggers/public/abcdef0123456789abcdef01/fire/"
        ));
    }

    #[test]
    fn the_public_gateway_path_keeps_the_implicit_board_and_its_bearer_alone() {
        let resolution = resolve_local_trusted(
            &request(
                "POST",
                "/mcp/gateways/gw_0123456789abcdef0123456789abcdef",
                Some("bearer pcgw_token"),
                Some("run-2"),
            ),
            &boundary(),
            None,
        )
        .unwrap_or_else(|denial| panic!("{denial:?}"));
        match resolution {
            Resolution::Actor(boxed) => {
                let Actor::Board(board) = &*boxed else {
                    unreachable!()
                };
                assert_eq!(board.source, ActorSource::LocalImplicit);
                assert_eq!(board.run_id.as_deref(), Some("run-2"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_bearer_token_hands_off_to_the_credential_handlers() {
        let resolution = resolve_local_trusted(
            &request("GET", "/api/companies", Some("Bearer  clp_board_abc"), None),
            &boundary(),
            None,
        )
        .unwrap_or_else(|denial| panic!("{denial:?}"));
        assert_eq!(resolution, Resolution::Bearer("clp_board_abc".to_owned()));
    }

    #[test]
    fn an_empty_bearer_credential_is_rejected() {
        let denial = resolve_local_trusted(
            &request("GET", "/api/companies", Some("bearer"), None),
            &boundary(),
            None,
        )
        .expect_err("empty bearer");
        assert_eq!(denial.status, 401);
    }
}
