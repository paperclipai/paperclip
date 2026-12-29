use std::time::Instant;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    reserved_terminal_tool_bridge, sidecar_run_tool_operations, AcpxProviderSession,
    AcpxProviderSessionConfig, AcpxProviderSessionIdentity,
};
use crate::acpx_provider_state::AcpxProviderState;
use crate::generated_acpx_sidecar_contract::{
    read_generated_acpx_background_tasks, GeneratedAcpxSidecarCommand,
    GeneratedAcpxSidecarEventType,
};
use crate::local_runner::LocalRunnerError;
use crate::provider_bridge::ProviderToolBridge;

fn generation_digest(config: &AcpxProviderSessionConfig) -> String {
    let mut runtime_context = config.runtime_context.clone();
    let mcp_bound = runtime_context
        .pointer("/mcp/bindingId")
        .is_some_and(|binding| !binding.is_null());
    if let Some(object) = runtime_context.as_object_mut() {
        object.remove("mcp");
        object.remove("aggregateDigest");
    }
    let shape = json!({
        "candidateAdmission": config.candidate_admission,
        "command": config.transport.command,
        "args": config.transport.args,
        "agent": config.agent,
        "model": config.model,
        "catalogRevision": config.catalog_revision,
        "runtimeDirectory": config.runtime_directory,
        "normalizedSessionId": config.normalized_session_id,
        "workingDirectory": config.working_directory,
        "permissionMode": config.permission_mode,
        "mode": config.mode,
        "piThinkingLevel": config.pi_thinking_level,
        "claudeEffort": config.claude_effort,
        "grokEffort": config.grok_effort,
        "grokDisableWebSearch": config.grok_disable_web_search,
        "permissionModePinned": config.permission_mode_pinned,
        "providerPolicy": config.provider_policy,
        "systemInstructions": config.system_instructions,
        "runtimeContext": runtime_context,
        "mcpBound": mcp_bound,
        "toolSet": config.tool_set,
    });
    let mut shape = shape;
    if let Some(directory) = &config.harness_state_directory {
        shape["harnessStateDirectory"] = json!(directory);
    }
    format!("sha256:{:x}", Sha256::digest(shape.to_string().as_bytes()))
}

pub(super) fn reports_no_live_background_tasks(payload: &Value) -> bool {
    payload
        .get("backgroundTasks")
        .and_then(read_generated_acpx_background_tasks)
        == Some(0)
}

impl AcpxProviderSession {
    pub fn can_continue_after_turn(&self) -> bool {
        self.config.mode.as_deref() != Some("swarm")
            && self.quiet_turn_observed
            && self.can_restart_after_turn()
    }

    pub fn continue_after_quiet_turn(&mut self) -> bool {
        if !self.continues_in_process {
            self.continues_in_process = self.can_continue_after_turn();
        }
        self.continues_in_process
    }

    pub fn continues_in_process(&self) -> bool {
        self.continues_in_process
    }

    pub fn has_prepared_generation(&self) -> bool {
        self.prepared_generation.is_some()
    }

    pub(crate) fn can_rebind_in_process(&self) -> bool {
        self.generation_has_run_turn
            && self.config.mode.as_deref() != Some("swarm")
            && (self.continues_in_process || self.can_continue_after_turn())
            && !self.closed
            && self.failure.is_none()
            && !self.transport_terminated
            && !self.runtime_retired
            && self.config.candidate_admission.is_none()
            && self.state.active_turn_id().is_none()
            && !self.state.has_pending_requests()
            && !self.state.has_pending_tools()
            && !self.has_held_tool_rejections()
            && !self.state.settled_turn_identity_capacity_reached()
            && !self.tool_bridge.replay_history_blocks_admission()
            && !self.reserved_tool_bridge.replay_history_blocks_admission()
    }

    pub fn turn_start_replaced_provider(&self) -> bool {
        self.turn_start_replaced_provider
    }

    pub(super) fn background_work_is_quiet(&mut self) -> bool {
        let Ok(snapshot) = self
            .transport
            .request(GeneratedAcpxSidecarCommand::SessionSnapshot, json!({}))
        else {
            return false;
        };
        serde_json::from_value::<AcpxProviderSessionIdentity>(snapshot["identity"].clone())
            .is_ok_and(|identity| identity == self.identity)
            && snapshot["runId"].as_str() == Some(self.config.run_id.as_str())
            && snapshot["turnId"].is_null()
            && snapshot["pendingToolCount"].as_u64() == Some(0)
            && snapshot["pendingInputCount"].as_u64() == Some(0)
            && snapshot["pendingRuntimeRequests"]
                .as_array()
                .is_some_and(Vec::is_empty)
            && reports_no_live_background_tasks(&snapshot)
    }

    pub fn generation_has_run_turn(&self) -> bool {
        self.generation_has_run_turn
    }

    pub fn restarted_after_turn_from(&self) -> Option<u32> {
        self.restarted_after_turn_from
    }

    pub fn awaits_run_rebind(&self) -> bool {
        self.prepared_generation.is_some() || self.can_rebind_in_process()
    }

    pub fn awaits_next_turn(&self) -> bool {
        self.prepared_generation.is_some() || self.restarted_after_turn_from.is_some()
    }

    pub(super) fn park_tail_is_quiet(&self) -> bool {
        if !self.awaits_next_turn() {
            return self.transport.buffered_events().len() == 0;
        }
        self.transport.buffered_events().all(|event| {
            event.turn_id.is_none()
                && matches!(
                    event.event_type,
                    GeneratedAcpxSidecarEventType::RuntimeProcess
                        | GeneratedAcpxSidecarEventType::RuntimeDiagnostic
                )
        })
    }

    fn at_settled_turn_boundary(&self) -> bool {
        !self.closed
            && self.failure.is_none()
            && !self.transport_terminated
            && !self.runtime_retired
            && self.completed_turn_observed
            && self.prepared_generation.is_none()
            && self.config.candidate_admission.is_none()
            && self.state.active_turn_id().is_none()
            && !self.state.has_pending_requests()
            && !self.state.has_pending_tools()
            && self.park_tail_is_quiet()
    }

    pub fn can_restart_after_turn(&self) -> bool {
        self.generation_has_run_turn && self.at_settled_turn_boundary()
    }

    pub fn can_prepare_next_generation(&self) -> bool {
        (self.generation_has_run_turn || self.restarted_after_turn_from.is_some())
            && self.at_settled_turn_boundary()
    }

    pub fn restart_after_turn(
        &mut self,
        deadline: Option<Instant>,
    ) -> Result<(), LocalRunnerError> {
        if !self.can_restart_after_turn() {
            return Err(LocalRunnerError::invalid(
                "ACPX provider is not at a settled turn boundary",
            ));
        }
        let previous_process_id = self.process_id();
        if let Err(error) = self.restart_idle_provider(deadline) {
            return Err(self.fail_closed(error));
        }
        self.restarted_after_turn_from = Some(previous_process_id);
        Ok(())
    }

    pub fn prepare_next_generation(&mut self, deadline: Instant) -> Result<bool, LocalRunnerError> {
        if !self.can_prepare_next_generation() {
            return Err(LocalRunnerError::invalid(
                "ACPX provider is not at a reusable generation boundary",
            ));
        }
        if self.can_rebind_in_process() && self.background_work_is_quiet() {
            if let Err(error) = self.verify_dormant_session() {
                return Err(self.fail_closed(error));
            }
            self.continues_in_process = true;
            self.completed_turn_observed = false;
            self.prepared_generation = Some(generation_digest(&self.config));
            return Ok(false);
        }
        self.continues_in_process = false;
        self.quiet_turn_observed = false;
        let restarted = self.generation_has_run_turn;
        if restarted {
            self.restart_after_turn(Some(deadline))?;
            if let Err(error) = self.verify_dormant_session() {
                return Err(self.fail_closed(error));
            }
            self.transport.bound_requests_by(None);
        }
        self.completed_turn_observed = false;
        self.prepared_generation = Some(generation_digest(&self.config));
        Ok(restarted)
    }

    pub fn rebind_run(
        &mut self,
        next: &AcpxProviderSessionConfig,
    ) -> Result<bool, LocalRunnerError> {
        if self.closed
            || self.failure.is_some()
            || self.transport_terminated
            || self.runtime_retired
            || self.config.candidate_admission.is_some()
            || next.candidate_admission.is_some()
            || self.state.active_turn_id().is_some()
            || self.state.has_pending_requests()
            || self.state.has_pending_tools()
            || self.has_held_tool_rejections()
            || next.run_id == self.config.run_id
            || next.expected_identity.as_ref() != Some(&self.identity)
            || next.validate().is_err()
        {
            return Ok(false);
        }
        let rebind_in_process = self.generation_has_run_turn;
        let expected_digest = if rebind_in_process {
            if !self.can_rebind_in_process() {
                return Ok(false);
            }
            self.prepared_generation
                .clone()
                .unwrap_or_else(|| generation_digest(&self.config))
        } else {
            let Some(prepared) = self.prepared_generation.clone() else {
                return Ok(false);
            };
            prepared
        };
        if generation_digest(next) != expected_digest {
            return Ok(false);
        }
        if rebind_in_process && !self.background_work_is_quiet() {
            return Ok(false);
        }
        let (state, tool_bridge, reserved_tool_bridge) = if rebind_in_process {
            let mut next_state = self.state.clone();
            next_state.rebind_run(&next.run_id)?;
            let mut next_tool_bridge = self.tool_bridge.clone();
            next_tool_bridge
                .prepare(next.tool_set.clone())
                .map_err(|error| {
                    LocalRunnerError::invalid(format!("ACPX authorized tools are invalid: {error}"))
                })?;
            (
                next_state,
                next_tool_bridge,
                self.reserved_tool_bridge.clone(),
            )
        } else {
            let state = AcpxProviderState::new(&next.run_id)?;
            let mut tool_bridge = ProviderToolBridge::default();
            tool_bridge
                .prepare(next.tool_set.clone())
                .map_err(|error| {
                    LocalRunnerError::invalid(format!("ACPX authorized tools are invalid: {error}"))
                })?;
            let reserved_tool_bridge = reserved_terminal_tool_bridge()?;
            (state, tool_bridge, reserved_tool_bridge)
        };
        let previous_run_id = self.config.run_id.clone();
        let attached = match self.transport.request(
            GeneratedAcpxSidecarCommand::RunAttach,
            json!({
                "runId": next.run_id,
                "catalogRevision": next.catalog_revision,
                "tools": sidecar_run_tool_operations(&next.tool_set),
            }),
        ) {
            Ok(attached) => attached,
            Err(error) => return Err(self.fail_closed(error)),
        };
        if attached.get("runId").and_then(Value::as_str) != Some(next.run_id.as_str())
            || attached.get("catalogRevision").and_then(Value::as_u64)
                != Some(next.catalog_revision)
        {
            return Err(self.fail_closed(LocalRunnerError::invalid(
                "ACPX sidecar did not confirm the rebound run",
            )));
        }
        if self.transport.buffered_events().any(|event| {
            event.turn_id.is_some() || event.run_id.as_deref() == Some(previous_run_id.as_str())
        }) {
            return Err(self.fail_closed(LocalRunnerError::invalid(
                "ACPX prepared provider emitted work bound to its previous run",
            )));
        }
        self.state = state;
        self.tool_bridge = tool_bridge;
        self.reserved_tool_bridge = reserved_tool_bridge;
        self.config = next.clone();
        self.catalog_revision = next.catalog_revision;
        self.working_directory = next.working_directory.clone();
        self.run_result_reported = None;
        self.cancelled_turn_id = None;
        self.provider_turn_offer = None;
        self.restarted_after_turn_from = None;
        self.prepared_generation = None;
        if rebind_in_process {
            self.continues_in_process = true;
        }
        if let Err(error) = self.verify_dormant_session() {
            return Err(self.fail_closed(error));
        }
        Ok(true)
    }
}
