use std::path::PathBuf;
use std::time::Instant;

use serde_json::{json, Value};

use crate::acpx_provider_backend::{AcpxCommandExecutor, ACPX_PROVIDER_STATE_FILE};
use crate::attachment_download::{AttachmentDownloads, AttachmentGrant, DOWNLOAD_COMMAND};
use crate::credential_observer::CredentialObserver;
use crate::durable::{
    Command, CommandExecution, CommandExecutor, DurableRunnerConfig, DurableRunnerError,
    PolledEvent, TerminalDeliveryReconciliation,
};
use crate::external_provider_backend::{
    ExternalCommandExecutor, ExternalProviderCodec, DOT_PROVIDER_STATE_FILE,
    MUSE_PROVIDER_STATE_FILE,
};
use crate::managed_provider_backend::{
    ManagedProviderCommandExecutor, MANAGED_PROVIDER_STATE_FILE,
};
use crate::provider_backend::{CodexCommandExecutor, CODEX_PROVIDER_STATE_FILE};

fn check_initial_catalog(command: &Command) -> Result<(), DurableRunnerError> {
    if command.command_type != "run.prepare" || command.controller_seq != 1 {
        return Ok(());
    }
    let limit = match command
        .payload
        .pointer("/provider/kind")
        .and_then(Value::as_str)
    {
        Some("aws_agentcore") if command.payload.pointer("/provider/runtimeArn").is_some() => {
            crate::aws_agentcore_runtime_provider::MAX_AWS_AGENTCORE_RUNTIME_TOOLS
        }
        Some("aws_agentcore") => crate::aws_agentcore_provider::MAX_AGENTCORE_TOOLS,
        Some("azure_foundry") => crate::azure_foundry_provider::MAX_AZURE_FOUNDRY_TOOLS,
        Some("claude_managed") => crate::claude_managed_provider::MAX_REMOTE_TOOLS,
        Some("codex" | "acpx" | "cursor_cloud" | "opencode") => {
            crate::provider_bridge::MAX_AUTHORIZED_TOOLS
        }
        _ => return Ok(()),
    };
    let Some(value) = command.payload.get("authorizedTools") else {
        return Ok(());
    };
    if !value
        .get("operations")
        .and_then(Value::as_array)
        .is_some_and(|tools| tools.len() > limit)
    {
        return Ok(());
    }
    use crate::provider_bridge::{
        authorized_tool_catalog_digest, AuthorizedToolSet, TOOL_SET_SCHEMA,
    };
    let Ok(tools) = serde_json::from_value::<AuthorizedToolSet>(value.clone()) else {
        return Ok(());
    };
    if command
        .payload
        .pointer("/provider/kind")
        .and_then(Value::as_str)
        == Some("acpx")
        && tools
            .operations
            .iter()
            .filter(|tool| {
                !crate::acpx_provider_backend::is_reserved_terminal_operation_id(&tool.operation_id)
            })
            .count()
            <= limit
    {
        return Ok(());
    }
    if tools.schema == TOOL_SET_SCHEMA
        && tools.schema_version == 1
        && authorized_tool_catalog_digest(&tools.operations)
            .is_ok_and(|digest| digest == tools.catalog_digest)
    {
        return Err(
            DurableRunnerError::invalid("authorized tool set exceeds the operation limit")
                .with_classification("initial_tool_catalog_capacity"),
        );
    }
    Ok(())
}

enum SelectedExecutor {
    LocalFacade(CodexCommandExecutor),
    Acpx(AcpxCommandExecutor),
    Managed(ManagedProviderCommandExecutor),
    Dot(ExternalCommandExecutor),
}

impl CommandExecutor for SelectedExecutor {
    fn can_reconcile_result_delivery(&mut self) -> Result<bool, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.can_reconcile_result_delivery(),
            Self::Acpx(executor) => executor.can_reconcile_result_delivery(),
            Self::Managed(executor) => executor.can_reconcile_result_delivery(),
            Self::Dot(executor) => executor.can_reconcile_result_delivery(),
        }
    }

    fn retained_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.retained_events(),
            Self::Acpx(executor) => executor.retained_events(),
            Self::Managed(executor) => executor.retained_events(),
            Self::Dot(executor) => executor.retained_events(),
        }
    }
    fn execute(&mut self, command: &Command) -> Result<CommandExecution, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.execute(command),
            Self::Acpx(executor) => executor.execute(command),
            Self::Managed(executor) => executor.execute(command),
            Self::Dot(executor) => executor.execute(command),
        }
    }

    fn poll_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.poll_events(),
            Self::Acpx(executor) => executor.poll_events(),
            Self::Managed(executor) => executor.poll_events(),
            Self::Dot(executor) => executor.poll_events(),
        }
    }

    fn poll_disconnected_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.poll_disconnected_events(),
            Self::Acpx(executor) => executor.poll_disconnected_events(),
            Self::Managed(executor) => executor.poll_disconnected_events(),
            Self::Dot(executor) => executor.poll_disconnected_events(),
        }
    }

    fn maintain_disconnected_provider(&mut self) -> Result<Option<Instant>, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.maintain_disconnected_provider(),
            _ => Ok(None),
        }
    }

    fn rotate_authority(&mut self, config: &DurableRunnerConfig) {
        match self {
            Self::LocalFacade(executor) => executor.rotate_authority(config),
            Self::Acpx(executor) => executor.rotate_authority(config),
            Self::Managed(executor) => executor.rotate_authority(config),
            Self::Dot(executor) => executor.rotate_authority(config),
        }
    }

    fn maintain_backpressured_provider(&mut self) -> Result<(), DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.maintain_backpressured_provider(),
            Self::Acpx(executor) => executor.maintain_backpressured_provider(),
            Self::Managed(executor) => executor.maintain_backpressured_provider(),
            Self::Dot(executor) => executor.maintain_backpressured_provider(),
        }
    }

    fn provider_poll_is_live(&self) -> bool {
        match self {
            Self::LocalFacade(executor) => executor.provider_poll_is_live(),
            Self::Acpx(executor) => executor.provider_poll_is_live(),
            _ => false,
        }
    }

    fn acknowledge_events(&mut self, count: usize) -> Result<(), DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.acknowledge_events(count),
            Self::Acpx(executor) => executor.acknowledge_events(count),
            Self::Managed(executor) => executor.acknowledge_events(count),
            Self::Dot(executor) => executor.acknowledge_events(count),
        }
    }

    fn reconcile_terminal_delivery(
        &mut self,
    ) -> Result<TerminalDeliveryReconciliation, DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.reconcile_terminal_delivery(),
            Self::Acpx(executor) => executor.reconcile_terminal_delivery(),
            Self::Managed(executor) => executor.reconcile_terminal_delivery(),
            Self::Dot(executor) => executor.reconcile_terminal_delivery(),
        }
    }

    fn shutdown(&mut self) -> Result<(), DurableRunnerError> {
        match self {
            Self::LocalFacade(executor) => executor.shutdown(),
            Self::Acpx(executor) => executor.shutdown(),
            Self::Managed(executor) => executor.shutdown(),
            Self::Dot(executor) => executor.shutdown(),
        }
    }
}

/// Selects one durable provider implementation for the lifetime of a runner.
/// Recovery selection comes only from mutually exclusive private state files;
/// fresh selection comes only from the controller's run.prepare descriptor.
pub struct NativeProviderCommandExecutor {
    state_dir: PathBuf,
    config: DurableRunnerConfig,
    selected: Option<SelectedExecutor>,
    recovery_checked: bool,
    credentials: CredentialObserver,
    attachments: AttachmentDownloads,
    attachment_result: Option<PolledEvent>,
}

impl NativeProviderCommandExecutor {
    pub fn with_runner_config(state_dir: impl Into<PathBuf>, config: &DurableRunnerConfig) -> Self {
        let state_dir = state_dir.into();
        let credentials = CredentialObserver::new(&state_dir, &config.normalized_session_id);
        Self {
            attachments: AttachmentDownloads::new(&state_dir),
            attachment_result: None,
            state_dir,
            config: config.clone(),
            selected: None,
            recovery_checked: false,
            credentials,
        }
    }

    fn select_recovery(&mut self) -> Result<(), DurableRunnerError> {
        if !self.recovery_checked
            && self
                .config
                .acpx_launch_profile
                .as_ref()
                .is_some_and(|profile| {
                    profile
                        .candidate_admission
                        .as_ref()
                        .is_some_and(|admission| admission.agent == "antigravity")
                })
            && [
                CODEX_PROVIDER_STATE_FILE,
                ACPX_PROVIDER_STATE_FILE,
                MANAGED_PROVIDER_STATE_FILE,
                DOT_PROVIDER_STATE_FILE,
                MUSE_PROVIDER_STATE_FILE,
                "credential-observer-state.json",
            ]
            .iter()
            .any(|file| self.state_dir.join(file).exists())
        {
            return Err(DurableRunnerError::invalid(
                "ACPX candidate cannot adopt a prior durable runner activation",
            ));
        }
        self.credentials.restore()?;
        if self.recovery_checked {
            return Ok(());
        }
        self.attachments.initialize()?;
        self.recovery_checked = true;
        let codex = self.state_dir.join(CODEX_PROVIDER_STATE_FILE).exists();
        let acpx = self.state_dir.join(ACPX_PROVIDER_STATE_FILE).exists();
        let managed = self.state_dir.join(MANAGED_PROVIDER_STATE_FILE).exists();
        let dot = self.state_dir.join(DOT_PROVIDER_STATE_FILE).exists();
        let muse = self.state_dir.join(MUSE_PROVIDER_STATE_FILE).exists();
        if [codex, acpx, managed, dot, muse]
            .into_iter()
            .filter(|present| *present)
            .count()
            > 1
        {
            return Err(DurableRunnerError::invalid(
                "runner state contains conflicting provider authorities",
            ));
        }
        self.selected = if muse {
            Some(SelectedExecutor::Dot(ExternalCommandExecutor::with_codec(
                &self.state_dir,
                &self.config,
                ExternalProviderCodec::Muse,
            )))
        } else if dot {
            Some(SelectedExecutor::Dot(
                ExternalCommandExecutor::with_runner_config(&self.state_dir, &self.config),
            ))
        } else if managed {
            Some(SelectedExecutor::Managed(
                ManagedProviderCommandExecutor::with_runner_config(&self.state_dir, &self.config),
            ))
        } else if acpx {
            Some(SelectedExecutor::Acpx(
                AcpxCommandExecutor::with_runner_config(&self.state_dir, &self.config),
            ))
        } else if codex {
            Some(SelectedExecutor::LocalFacade(
                CodexCommandExecutor::with_runner_config(&self.state_dir, &self.config),
            ))
        } else {
            None
        };
        Ok(())
    }

    fn poll_with_credentials(
        &mut self,
        poll: fn(&mut SelectedExecutor) -> Result<Vec<PolledEvent>, DurableRunnerError>,
    ) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.credentials.poll(false)?;
        if let Some(event) = self.credentials.pending() {
            return Ok(vec![event]);
        }
        if self.attachment_result.is_none() {
            self.attachment_result = self.attachments.take_result_event();
        }
        if let Some(event) = &self.attachment_result {
            return Ok(vec![event.clone()]);
        }
        let events = self
            .selected
            .as_mut()
            .map_or_else(|| Ok(Vec::new()), poll)?;
        let terminal = events.iter().any(|event| {
            matches!(
                event.event_type.as_str(),
                "turn.completed"
                    | "turn.failed"
                    | "turn.interrupted"
                    | "turn.cancelled"
                    | "harness.exited"
            )
        });
        if terminal {
            self.attachments.finish_turn();
        }
        self.credentials.poll(terminal)?;
        Ok(self
            .credentials
            .pending()
            .map_or(events, |event| vec![event]))
    }

    fn select_from_payload(&mut self, payload: &Value) -> Result<(), DurableRunnerError> {
        let kind = payload
            .pointer("/provider/kind")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                DurableRunnerError::invalid(
                    "run.prepare requires a supported provider kind before runner execution",
                )
            })?;
        if let Some(admission) = self
            .config
            .acpx_launch_profile
            .as_ref()
            .and_then(|profile| profile.candidate_admission.as_ref())
        {
            if kind != "acpx" {
                return Err(DurableRunnerError::invalid(
                    "ACPX candidate cannot authorize another provider kind",
                ));
            }
            admission
                .validate_binding(
                    payload
                        .pointer("/provider/agent")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    payload
                        .pointer("/provider/model")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    &self.config.run_id,
                    &self.config.normalized_session_id,
                )
                .map_err(|error| DurableRunnerError::invalid(error.to_string()))?;
        }
        self.selected = Some(match kind {
            "muse" => SelectedExecutor::Dot(ExternalCommandExecutor::with_codec(
                &self.state_dir,
                &self.config,
                ExternalProviderCodec::Muse,
            )),
            "openai_dot" => SelectedExecutor::Dot(ExternalCommandExecutor::with_runner_config(
                &self.state_dir,
                &self.config,
            )),
            "claude_duet" => SelectedExecutor::Dot(ExternalCommandExecutor::with_codec(
                &self.state_dir,
                &self.config,
                ExternalProviderCodec::Duet,
            )),
            "grok_bot" => SelectedExecutor::Dot(ExternalCommandExecutor::with_codec(
                &self.state_dir,
                &self.config,
                ExternalProviderCodec::Grok,
            )),
            "codex" | "opencode" | "cursor_cloud" => SelectedExecutor::LocalFacade(
                CodexCommandExecutor::with_runner_config(&self.state_dir, &self.config),
            ),
            "acpx" => SelectedExecutor::Acpx(AcpxCommandExecutor::with_runner_config(
                &self.state_dir,
                &self.config,
            )),
            "claude_managed" | "aws_agentcore" | "azure_foundry" => SelectedExecutor::Managed(
                ManagedProviderCommandExecutor::with_runner_config(&self.state_dir, &self.config),
            ),
            _ => {
                return Err(DurableRunnerError::invalid(format!(
                    "provider kind {kind} is not executable through the local runnerd boundary"
                )))
            }
        });
        Ok(())
    }
}

impl CommandExecutor for NativeProviderCommandExecutor {
    fn host_park_ready(&mut self) -> Result<bool, DurableRunnerError> {
        // Observe credentials without selecting or restoring a provider.
        self.credentials.poll(true)?;
        if self.credentials.pending().is_some() {
            return Ok(false);
        }
        match self.selected.as_mut() {
            Some(SelectedExecutor::LocalFacade(executor)) => executor.host_park_ready(),
            Some(SelectedExecutor::Acpx(executor)) => executor.host_park_ready(),
            _ => Ok(false),
        }
    }

    fn prepare_for_park(&mut self, deadline: Instant) -> Result<bool, DurableRunnerError> {
        match self.selected.as_mut() {
            Some(SelectedExecutor::Acpx(executor)) => executor.prepare_for_park(deadline),
            _ => Ok(false),
        }
    }

    fn prepare_idle_provider(&mut self, deadline: Instant) -> Result<bool, DurableRunnerError> {
        if self.config.turn_scoped {
            return Ok(true);
        }
        match self.selected.as_mut() {
            Some(SelectedExecutor::Acpx(executor)) => {
                if !executor.prepares_idle_provider() {
                    return Ok(true);
                }
                self.credentials.poll(true)?;
                if self.credentials.pending().is_some() || !executor.idle_provider_ready()? {
                    return Ok(false);
                }
                executor.prepare_idle_session(deadline)?;
                Ok(true)
            }
            _ => Ok(true),
        }
    }

    fn prepare_next_turn(&mut self) -> Result<(), DurableRunnerError> {
        // A per-turn Runner exits with its run. Restarting the provider after
        // its turn would only spawn a generation for teardown; a later turn of
        // the same run still restarts lazily at its start.
        if self.config.turn_scoped {
            return Ok(());
        }
        match self.selected.as_mut() {
            Some(SelectedExecutor::Acpx(executor)) => executor.prepare_next_turn(),
            _ => Ok(()),
        }
    }

    fn take_turn_end_restart_failure(&mut self) -> Option<String> {
        match self.selected.as_mut() {
            Some(SelectedExecutor::Acpx(executor)) => executor.take_turn_end_restart_failure(),
            _ => None,
        }
    }

    fn observe_recovery_state(
        &mut self,
        state: &crate::durable::DurableState,
    ) -> Result<(), DurableRunnerError> {
        if state.warm_transition.is_some() {
            return Ok(());
        }
        self.select_recovery()?;
        match self.selected.as_mut() {
            Some(SelectedExecutor::LocalFacade(executor)) => executor.observe_recovery_state(state),
            Some(SelectedExecutor::Acpx(executor)) => executor.observe_recovery_state(state),
            _ => {}
        }
        Ok(())
    }

    fn observe_fresh_durable_state(&mut self) -> Result<(), DurableRunnerError> {
        if self.state_dir.join(CODEX_PROVIDER_STATE_FILE).exists() {
            CodexCommandExecutor::with_runner_config(&self.state_dir, &self.config)
                .await_new_run_attach()?;
        }
        Ok(())
    }

    fn defer_parked_acpx_restore(&mut self) -> Result<(), DurableRunnerError> {
        match self.selected.as_mut() {
            Some(SelectedExecutor::Acpx(executor)) => executor.defer_parked_acpx_restore(),
            _ => Err(DurableRunnerError::invalid(
                "parked ACPX recovery requires an ACPX checkpoint",
            )),
        }
    }

    fn can_reconcile_result_delivery(&mut self) -> Result<bool, DurableRunnerError> {
        self.select_recovery()?;
        self.selected
            .as_mut()
            .map_or(Ok(false), CommandExecutor::can_reconcile_result_delivery)
    }

    fn retained_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.credentials.restore()?;
        if let Some(event) = self.credentials.pending() {
            return Ok(vec![event]);
        }
        if let Some(event) = &self.attachment_result {
            return Ok(vec![event.clone()]);
        }
        self.selected
            .as_mut()
            .map_or_else(|| Ok(Vec::new()), CommandExecutor::retained_events)
    }
    fn retained_runner_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.credentials.restore()?;
        Ok(self.credentials.pending().into_iter().collect())
    }
    fn execute(&mut self, command: &Command) -> Result<CommandExecution, DurableRunnerError> {
        self.select_recovery()?;
        if command.command_type == DOWNLOAD_COMMAND {
            if !matches!(
                self.selected,
                Some(SelectedExecutor::LocalFacade(_) | SelectedExecutor::Acpx(_))
            ) {
                return Err(DurableRunnerError::invalid(
                    "attachment downloads require a workspace provider",
                ));
            }
            let grant: AttachmentGrant =
                serde_json::from_value(command.payload.clone()).map_err(|_| {
                    DurableRunnerError::invalid("attachment download command is invalid")
                })?;
            let download_id = self.attachments.start(grant, &self.config.turn_id)?;
            return Ok(CommandExecution::result(
                json!({"status": "pending", "downloadId": download_id.to_string()}),
            ));
        }
        if self.selected.is_none()
            && matches!(command.command_type.as_str(), "run.prepare" | "run.attach")
        {
            check_initial_catalog(command)?;
            self.select_from_payload(&command.payload)?;
        }
        if matches!(
            command.command_type.as_str(),
            "session.close"
                | "session.destroy"
                | "runner.suspend"
                | "runner.shutdown"
                | "turn.stop"
                | "run.cancel"
        ) {
            let _ = self.credentials.poll(true);
        }
        let mut result = self
            .selected
            .as_mut()
            .ok_or_else(|| {
                DurableRunnerError::invalid(
                    "run.prepare must select a provider before provider commands execute",
                )
            })?
            .execute(command);
        if command.command_type == "turn.start" && result.is_ok() {
            self.attachments.open_next_turn();
        }
        if command.command_type == "session.snapshot"
            && matches!(
                self.selected,
                Some(SelectedExecutor::LocalFacade(_) | SelectedExecutor::Acpx(_))
            )
        {
            if let Ok(execution) = &mut result {
                execution.result["attachmentDownloadVersion"] = json!(1);
            }
        }
        if result.is_ok()
            && matches!(
                command.command_type.as_str(),
                "turn.stop"
                    | "run.cancel"
                    | "session.close"
                    | "session.destroy"
                    | "runner.suspend"
                    | "runner.shutdown"
            )
        {
            self.attachments.close();
        }
        if result.is_ok() && matches!(command.command_type.as_str(), "run.prepare" | "run.attach") {
            self.credentials.configure(&command.payload)?;
        }
        if matches!(command.command_type.as_str(), "session.open" | "run.attach") {
            self.credentials.activate()?;
        }
        if !matches!(command.command_type.as_str(), "run.prepare") {
            self.credentials.poll(true)?;
        }
        result
    }

    fn poll_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.select_recovery()?;
        self.poll_with_credentials(CommandExecutor::poll_events)
    }

    fn poll_disconnected_events(&mut self) -> Result<Vec<PolledEvent>, DurableRunnerError> {
        self.poll_with_credentials(CommandExecutor::poll_disconnected_events)
    }

    fn maintain_disconnected_provider(&mut self) -> Result<Option<Instant>, DurableRunnerError> {
        self.selected
            .as_mut()
            .map_or(Ok(None), CommandExecutor::maintain_disconnected_provider)
    }

    fn provider_poll_is_live(&self) -> bool {
        self.selected
            .as_ref()
            .is_some_and(CommandExecutor::provider_poll_is_live)
    }

    fn retained_output_command_seq(&self) -> Option<u64> {
        match &self.selected {
            Some(SelectedExecutor::Dot(executor)) => executor.retained_output_command_seq(),
            _ => None,
        }
    }

    fn maintain_backpressured_provider(&mut self) -> Result<(), DurableRunnerError> {
        // A provider that has not yet been selected/restored cannot have
        // in-process cleanup to advance. Never launch one merely for ACK debt.
        self.selected
            .as_mut()
            .map_or_else(|| Ok(()), CommandExecutor::maintain_backpressured_provider)
    }

    fn rotate_authority(&mut self, config: &DurableRunnerConfig) {
        self.attachments.reset();
        self.config = config.clone();
        if let Some(executor) = self.selected.as_mut() {
            executor.rotate_authority(config);
        }
    }

    fn acknowledge_events(&mut self, count: usize) -> Result<(), DurableRunnerError> {
        self.select_recovery()?;
        if count > 0 && self.credentials.pending().is_some() {
            return self.credentials.acknowledge(count);
        }
        if count == 1 && self.attachment_result.is_some() {
            self.attachment_result = None;
            return Ok(());
        }
        if let Some(executor) = self.selected.as_mut() {
            executor.acknowledge_events(count)
        } else if count == 0 {
            Ok(())
        } else {
            Err(DurableRunnerError::invalid(
                "cannot acknowledge provider events before provider selection",
            ))
        }
    }

    fn reconcile_terminal_delivery(
        &mut self,
    ) -> Result<TerminalDeliveryReconciliation, DurableRunnerError> {
        // Selection only loads the provider authority. The selected executor
        // decides whether terminal delivery can settle without a cold launch.
        self.select_recovery()?;
        let outcome = self.selected.as_mut().map_or_else(
            || Ok(TerminalDeliveryReconciliation::CleanupCompleted),
            CommandExecutor::reconcile_terminal_delivery,
        )?;
        self.credentials.poll(true)?;
        Ok(outcome)
    }

    fn shutdown(&mut self) -> Result<(), DurableRunnerError> {
        // Terminal delivery can be reconciled by a replacement runner whose
        // executor has not processed a provider command. Select the durable
        // provider authority before cleanup so an absent in-memory selection
        // can never turn the cleanup fence into a successful no-op.
        self.select_recovery()?;
        let cleanup = if let Some(executor) = self.selected.as_mut() {
            executor.shutdown()
        } else {
            Ok(())
        };
        self.attachments.close();
        cleanup.and(self.credentials.poll(true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::durable::{AcpxLaunchProfile, DurableRunnerConfig, QualifiedLaunchArtifact};
    use std::time::Duration;

    fn config(state_dir: &std::path::Path, profile: AcpxLaunchProfile) -> DurableRunnerConfig {
        DurableRunnerConfig {
            connect_url: "ws://127.0.0.1/runner".to_owned(),
            ca_bundle_path: None,
            state_dir: state_dir.to_owned(),
            runner_instance_id: "runner-1".to_owned(),
            environment_lease_id: "lease-1".to_owned(),
            run_id: "run-1".to_owned(),
            normalized_session_id: "session-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            item_id: "item-1".to_owned(),
            runner_version: "0.0.0".to_owned(),
            runner_digest: "sha256:test".to_owned(),
            acpx_launch_profile: Some(profile),
            opencode_launch_profile: None,
            cursor_cloud_launch_profile: None,
            max_outbox_bytes: 1024 * 1024,
            p0_reserve_bytes: 64 * 1024,
            max_frame_bytes: 1024 * 1024,
            reconnect_delay: Duration::from_millis(1),
            reconnect_grace: None,
            max_runtime: Duration::from_secs(60),
            turn_scoped: false,
            controller_silence: crate::durable::DEFAULT_CONTROLLER_SILENCE,
        }
    }

    #[test]
    fn initial_catalog_rejection_precedes_provider_selection() {
        use crate::provider_bridge::{
            authorized_tool_catalog_digest, AuthorizedTool, AuthorizedToolSet, TOOL_SET_SCHEMA,
        };
        for (provider, limit) in [
            ("aws_agentcore", 64),
            ("claude_managed", 128),
            ("codex", 256),
            ("acpx", 256),
        ] {
            let directory =
                std::env::temp_dir().join(format!("catalog-admission-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&directory).unwrap();
            let mut configuration = config(
                &directory,
                AcpxLaunchProfile {
                    candidate_admission: None,
                    authority_digest: format!("sha256:{}", "a".repeat(64)),
                    command: PathBuf::from("/fixture/node"),
                    args: vec![],
                    artifacts: vec![],
                },
            );
            configuration.acpx_launch_profile = None;
            let mut runner =
                NativeProviderCommandExecutor::with_runner_config(&directory, &configuration);
            let catalog = |count| {
                let operations = (0..count)
                    .map(|index| AuthorizedTool {
                        operation_id: format!("operation_{index}"),
                        version: 1,
                        description: "Check".into(),
                        input_schema: json!({}),
                        response_schema: json!({}),
                    })
                    .collect::<Vec<_>>();
                AuthorizedToolSet {
                    schema: TOOL_SET_SCHEMA.into(),
                    schema_version: 1,
                    catalog_digest: authorized_tool_catalog_digest(&operations).unwrap(),
                    operations,
                }
            };
            let mut command = Command {
                schema: "paperclip.prp.command.v1".to_owned(),
                command_id: "first".to_owned(),
                controller_seq: 1,
                command_type: "run.prepare".to_owned(),
                issued_at: "2020-01-01T00:00:00.000Z".to_owned(),
                deadline_at: None,
                precondition: None,
                payload: json!({"provider":{"kind":provider},"authorizedTools":catalog(limit)}),
            };
            check_initial_catalog(&command).unwrap();
            command.payload["authorizedTools"] = json!(catalog(limit + 1));
            let error = runner.execute(&command).err().unwrap();
            assert_eq!(
                error.classification(),
                Some("initial_tool_catalog_capacity"),
                "{error}"
            );
            assert!(runner.selected.is_none());
            command.controller_seq = 2;
            check_initial_catalog(&command).unwrap();
            command.controller_seq = 1;
            command.command_type = "run.attach".to_owned();
            check_initial_catalog(&command).unwrap();
            command.command_type = "run.prepare".to_owned();
            std::fs::remove_dir_all(directory).unwrap();
            command.payload["authorizedTools"]["catalogDigest"] = json!("corrupted");
            check_initial_catalog(&command).unwrap();
        }
    }

    // The candidate refusal to adopt a prior activation keys on an Antigravity
    // grant. Once the profile is released no grant is admitted, and an
    // ordinary runner recovers the prior activation.
    #[test]
    #[cfg(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn released_antigravity_without_grant_recovers_a_prior_activation() {
        assert!(
            !crate::generated_acpx_profiles::acpx_release_profile("antigravity")
                .unwrap()
                .qualification_pending
        );
        let directory = std::env::temp_dir().join(format!(
            "paperclip-native-released-antigravity-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join(CODEX_PROVIDER_STATE_FILE), b"{}").unwrap();
        let ordinary = AcpxLaunchProfile {
            candidate_admission: None,
            authority_digest: format!("sha256:{}", "a".repeat(64)),
            command: PathBuf::from("/fixture/node"),
            args: vec!["/fixture/sidecar.cjs".to_owned()],
            artifacts: vec![QualifiedLaunchArtifact {
                path: PathBuf::from("/fixture/node"),
                sha256: format!("sha256:{}", "b".repeat(64)),
            }],
        };
        let candidate = config(
            &directory,
            AcpxLaunchProfile {
                candidate_admission: Some(crate::acpx_candidate_admission::test_admission(
                    "run-1",
                    "session-1",
                )),
                ..ordinary.clone()
            },
        );
        assert!(candidate.validate().is_err());
        let ordinary = config(&directory, ordinary);
        ordinary.validate().unwrap();
        let mut recovered =
            NativeProviderCommandExecutor::with_runner_config(&directory, &ordinary);
        recovered.select_recovery().unwrap();
        assert!(matches!(
            recovered.selected,
            Some(SelectedExecutor::LocalFacade(_))
        ));
        std::fs::remove_dir_all(directory).unwrap();
    }
}
