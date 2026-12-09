//! Who a request is: the actor a request carries, the local peer classification behind the
//! implicit board, the company-access gates, and the rejection of credentials this wave does
//! not yet understand.

pub mod actor;
pub mod authz;
pub mod bearer;
pub mod boundary;
pub mod credentials;
pub mod session;

pub use actor::{Actor, ActorSource, AgentActor, BoardActor, KeyScopes, Membership, Resolution};
pub use authz::{
    BoardControlPage, HiddenSettings, HttpDenial, RequestCtx, accessible_resource,
    assert_authenticated, assert_board, assert_board_or_agent, assert_board_org_access,
    assert_company_access, assert_instance_admin, board_access_required, has_board_org_access,
    has_company_access, issue_not_found_body,
};
pub use bearer::{
    bearer_token, has_bearer_credentials, invalid_agent_token_message, reject_empty_bearer,
    reject_unknown_token,
};
pub use boundary::LocalAgentProcessBoundary;
