export { TelemetryClient } from "./client.js";
export type { TelemetryOutgoingBatch, TelemetrySendResult, TelemetryTransport } from "./client.js";
export { isTelemetryOptOutRequested, resolveTelemetryConfig, resolveCaps, TELEMETRY_DEFAULTS } from "./config.js";
export type { TelemetryConfigOverrides } from "./config.js";
export { loadOrCreateState } from "./state.js";
export {
  trackInstallStarted,
  trackInstallCompleted,
  trackCompanyImported,
  trackProjectCreated,
  trackRoutineCreated,
  trackRoutineRun,
  trackGoalCreated,
  trackAgentCreated,
  trackSkillImported,
  trackSkillCatalogViewed,
  trackSkillCatalogInstalled,
  trackSkillCreated,
  trackSkillUpdated,
  trackSkillForked,
  trackSkillDeleted,
  trackSkillSearched,
  trackSkillAgentSynced,
  trackSkillStudioAction,
  trackSkillSourceAction,
  trackSkillUsed,
  trackAgentFirstHeartbeat,
  trackAgentTaskCompleted,
  trackAgentTaskRun,
  trackErrorHandlerCrash,
  trackInteractionCreated,
  trackInteractionResolved,
  trackConnectionCreated,
  trackConnectionUpdated,
  trackConnectionInvoked,
  trackConnectionAppLinked,
  trackConnectionAppRequested,
  trackServerStarted,
  trackModelConnected,
  trackTaskCreated,
  trackTaskCompleted,
  trackTaskBlocked,
  trackPlanCreated,
  trackPlanApproved,
  trackArtifactCreated,
} from "./events.js";
export type {
  TelemetryConfig,
  TelemetryBackoffConfig,
  TelemetryState,
  TelemetryEvent,
  TelemetryEventEnvelope,
  TelemetryDimensions,
  TelemetryDimensionValue,
  TelemetryEventDimensions,
  TelemetryEventName,
  RegisteredPluginEventName,
} from "./types.js";
export type {
  AnyPaperclipTelemetryEvent,
  EventDimensionsMap,
  PaperclipEventName,
} from "./generated/paperclip-telemetry.js";
export { PAPERCLIP_EVENTS, PAPERCLIP_ENUM_DESCRIPTIONS } from "./generated/paperclip-telemetry.js";
export { EVENT_RETENTION_CLASS, RETENTION_DAYS } from "./retention.js";
export type { RetentionClass } from "./retention.js";
