/**
 * Development shim for the package-local runner runtime.
 *
 * Source-mode server entry points do not build workspace dependencies first,
 * so this shim loads the package source through the TypeScript runtime. The
 * server build replaces the emitted shim with the package's compiled `dist`
 * tree so published server packages have no workspace runtime dependency.
 * Keep server imports pointed at this relative boundary.
 */
type RunnerModule = typeof import("@paperclipai/paperclip-runner");

export type {
  AntigravityBrowserLoginFailureReason,
  AntigravityBrowserLoginState,
  AntigravityUsageErrorCode,
  AntigravityUsageProcessHandle,
  ReadAntigravityUsageOptions,
  GeneratedAntigravitySwarmChannel,
  GeneratedAntigravitySwarmCredentialFacts,
  NativeCursorCloudConfig,
  AcpxCandidateAdmission,
  DotHarnessDriver,
  DotAssignment,
  PaperclipJsonValue,
  PaperclipQuestionResponse,
  PaperclipSemanticActionBinding,
  PaperclipSemanticActionId,
  PaperclipSemanticAuthorizationRecord,
  PaperclipSemanticRunContext,
  PaperclipSemanticToolCall,
  PaperclipSemanticToolDefinition,
  PaperclipSemanticToolResult,
  PaperclipRunnerAuthorizedToolSet,
  PaperclipQuestionSet,
  PaperclipRuntimeInputRequest,
  CompleteControlPlaneRunInput,
  ControlPlanePort,
  HarnessRuntimeRequestKind,
  HarnessRuntimeRequestResolution,
  LinuxProcessStartOptions,
  NativeAcpxAgent,
  NativeAcpxPermissionMode,
  NativeAzureFoundryTurnInput,
  NativeCodexApprovalPolicy,
  NativeExecutionInput,
  NativeExecutionInputV4,
  NativeExecutionInputV5,
  NativeExecutionInputV6,
  NativeExecutionInputV8,
  NativeExecutionInputV9,
  NativeExecutionInputV10,
  MuseBindingSnapshot,
  DotBindingSnapshot,
  ExternalProviderPort,
  ExternalProviderOperation,
  NativeExecutionInputV7,
  NativeCompletionSource,
  NativeCompletionSources,
  NativeInteractionResponseEnvelope,
  NativeOpenCodePermissionMode,
  NativePlanningContext,
  NativeRunEvent,
  NativeRunResult,
  NativeRuntimeAssetReference,
  RuntimeSkillDelivery,
  RuntimeSkillPackage,
  NativeRunnerCheckpointErrorCode,
  NativeRuntimeContextSnapshot,
  NativeSession,
  NativeSessionBackend,
  NativeSessionGoalControl,
  OpenControlPlaneRunInput,
  PersistedNativeSession,
  PrpEvent,
  PrpIgnoredAttentionRequest,
  PrpNormalizedAttentionRequest,
  PrpStructuredRunResult,
  PrpTerminalState,
  PrpVerificationReasonCode,
  PrpWireConnection,
  ProviderTurnWaitOptions,
  ReplayControlPlaneEventsInput,
  RunnerExecutionDriver,
  RunnerReleaseResumeOutcome,
  RunnerLaunchPreparer,
  DurableRecoveryIdentity,
  DurablePrpCheckpoint,
  RunnerProcessHandle,
  RunnerProcessLaunchSpec,
  StrictCompletionContractInput,
  TransportCloseReason,
} from "@paperclipai/paperclip-runner";
export type DurablePrpControlPlane =
  import("@paperclipai/paperclip-runner").DurablePrpControlPlane;
export type PaperclipSemanticDispatcher =
  import("@paperclipai/paperclip-runner").PaperclipSemanticDispatcher;

const sourceUrl = new URL(
  "../../../../packages/paperclip-runner/src/index.ts",
  import.meta.url,
);
const runner = (await import(sourceUrl.href)) as RunnerModule;
export const taskDocumentKeySchema = runner.taskDocumentKeySchema;

export const CURSOR_CLOUD_DEFAULT_TIMEOUT_MS = runner.CURSOR_CLOUD_DEFAULT_TIMEOUT_MS;
export const RUNNER_TOOL_SCOPE_TOKEN_HEADER = runner.RUNNER_TOOL_SCOPE_TOKEN_HEADER;
export const DurablePrpControlPlane = runner.DurablePrpControlPlane;
export const providerFailureFromError = runner.providerFailureFromError;
export const isPrpAutomaticallyContinuedBlocker = runner.isPrpAutomaticallyContinuedBlocker;
export const safeErrorCauseCode = runner.safeErrorCauseCode;
export const nativeRunnerCheckpointError = runner.nativeRunnerCheckpointError;
export const isNativeRunnerCheckpointOwnershipLossCode = runner.isNativeRunnerCheckpointOwnershipLossCode;
export const decodeDurablePrpCheckpoint = runner.decodeDurablePrpCheckpoint;
export const captureLegacyDurablePrpCheckpoint = runner.captureLegacyDurablePrpCheckpoint;
export const inspectDurablePrpCheckpointHeader = runner.inspectDurablePrpCheckpointHeader;
export const inspectDurablePrpCheckpointRunner = runner.inspectDurablePrpCheckpointRunner;
export const revertUnattachedRelaunchRotation = runner.revertUnattachedRelaunchRotation;
export const inspectUnclaimedBootstrapCheckpoint = runner.inspectUnclaimedBootstrapCheckpoint;
export const inspectUnauthenticatedBootstrapCheckpoint = runner.inspectUnauthenticatedBootstrapCheckpoint;
export const inspectUnauthenticatedContinuationCheckpoint = runner.inspectUnauthenticatedContinuationCheckpoint;
export const inspectUnclaimedBootstrapState = runner.inspectUnclaimedBootstrapState;
export const RUNNER_PRP_PROTOCOL_MIN = runner.RUNNER_PRP_PROTOCOL_MIN;
export const RUNNER_PRP_PROTOCOL_MAX = runner.RUNNER_PRP_PROTOCOL_MAX;
export const acpxProfileSupportsHostParking = runner.acpxProfileSupportsHostParking;
export const runnerHarnessSupportsHostParking = runner.runnerHarnessSupportsHostParking;
export const runnerProviderSupportsHostParking = runner.runnerProviderSupportsHostParking;
export type AcpxHostParkingProfileInput = import("@paperclipai/paperclip-runner").AcpxHostParkingProfileInput;
export const rejectedInitialCatalogCommand = runner.rejectedInitialCatalogCommand;
export const selectRunnerDirectTools = runner.selectRunnerDirectTools;
export const runnerCodexDynamicToolsFit = runner.runnerCodexDynamicToolsFit;
export const nativeRunAttachReservedBytes = runner.nativeRunAttachReservedBytes;
export const admitToolInputSchema = runner.admitToolInputSchema;
export const TOOL_INPUT_SCHEMA_MAX_BYTES = runner.TOOL_INPUT_SCHEMA_MAX_BYTES;
export const canonicalToolInputSchema = runner.canonicalToolInputSchema;
export const runnerLaunchPreparationDigest = runner.runnerLaunchPreparationDigest;
export const validatePreparedRunnerLaunch = runner.validatePreparedRunnerLaunch;
export const runnerLaunchRunDigest = runner.runnerLaunchRunDigest;
export const inspectWarmRunTransition = runner.inspectWarmRunTransition;
export const inspectStagedRunAttachment = runner.inspectStagedRunAttachment;
export const inspectRetainedRunInstructions = runner.inspectRetainedRunInstructions;
export const inspectStagedRunAttachmentHeader = runner.inspectStagedRunAttachmentHeader;
export const inspectReconcilableSuspendReceiptState = runner.inspectReconcilableSuspendReceiptState;
export const isDefinitivelyFailedRecoveryProbeDrainCommand = runner.isDefinitivelyFailedRecoveryProbeDrainCommand;
export type ReconcilableSuspendReceipt = import("@paperclipai/paperclip-runner").ReconcilableSuspendReceipt;
export type StagedRunAttachment = import("@paperclipai/paperclip-runner").StagedRunAttachment;
export const readRunnerdArtifactBinding = runner.readRunnerdArtifactBinding;
export const readLinuxProcessStartedAt = runner.readLinuxProcessStartedAt;
export const NativeSessionCloseUnrecoverableError =
  runner.NativeSessionCloseUnrecoverableError;
export const NativeSessionCleanupQuarantinedError =
  runner.NativeSessionCleanupQuarantinedError;
export const NativeSessionProtocolIntegrityError =
  runner.NativeSessionProtocolIntegrityError;
export const NativeEnvironmentProbeCleanupError = runner.NativeEnvironmentProbeCleanupError;
export const NativeEnvironmentProbeInterruptedError = runner.NativeEnvironmentProbeInterruptedError;
export const SemanticToolOutcomeUnknownError = runner.SemanticToolOutcomeUnknownError;
export const dispatchToolCallback = runner.dispatchToolCallback;
export const recoverToolCallback = runner.recoverToolCallback;
export const interruptedToolCallbackOutcome = runner.interruptedToolCallbackOutcome;
export const toolCallbackOwnedByThisProcess = runner.toolCallbackOwnedByThisProcess;
export const toolCallbackRunningInThisProcess = runner.toolCallbackRunningInThisProcess;
export type SemanticInputAdmission = import("@paperclipai/paperclip-runner").SemanticInputAdmission;
export const PaperclipSemanticDispatcher = runner.PaperclipSemanticDispatcher;
export const CAPABILITY_SEMANTIC_TOOL_CATALOG =
  runner.CAPABILITY_SEMANTIC_TOOL_CATALOG;
export const toolInputVariantError = runner.toolInputVariantError;
export const providerToolSchemaShapeIssues = runner.providerToolSchemaShapeIssues;
export const CAPABILITY_CANONICAL_OPERATIONS = runner.CAPABILITY_CANONICAL_OPERATIONS;
export const HarnessRuntimeRequestResolutionError =
  runner.HarnessRuntimeRequestResolutionError;
export const NATIVE_RUNTIME_ASSET_SCHEMA = runner.NATIVE_RUNTIME_ASSET_SCHEMA;
export const PAPERCLIP_EXECUTION_PROMPT = runner.PAPERCLIP_EXECUTION_PROMPT;
export const PAPERCLIP_EXECUTION_PROMPT_REVISION =
  runner.PAPERCLIP_EXECUTION_PROMPT_REVISION;
export const acpxRuntimeSessionDirectoryName =
  runner.acpxRuntimeSessionDirectoryName;
export const resolveAcpxRuntimeRoot = runner.resolveAcpxRuntimeRoot;
export const OPENCODE_ISOLATED_HOMES_DIRECTORY =
  runner.OPENCODE_ISOLATED_HOMES_DIRECTORY;
export const opencodeRuntimeSessionDirectoryName =
  runner.opencodeRuntimeSessionDirectoryName;
export const canonicalNativeRuntimeContextDigest =
  runner.canonicalNativeRuntimeContextDigest;
export const createNativeSessionBackend = runner.createNativeSessionBackend;
export const describeRunnerdNativeSessionBackend = runner.describeRunnerdNativeSessionBackend;
export const nativePreparedTaskConstraints = runner.nativePreparedTaskConstraints;
export const createPaperclipRunnerAuthorizedToolSet =
  runner.createPaperclipRunnerAuthorizedToolSet;
export const createRunnerdCodexTransport: (
  options?: import("@paperclipai/paperclip-runner").RunnerdCodexTransportOptions,
) => import("@paperclipai/paperclip-runner").RunnerdCodexTransport =
  runner.createRunnerdCodexTransport;
export const defaultCapabilityRunnerdBinary =
  runner.defaultCapabilityRunnerdBinary;
export const defaultCapabilityRunnerdBinaryAsync =
  runner.defaultCapabilityRunnerdBinaryAsync;
export const runnerBinaryTarget = runner.runnerBinaryTarget;
export const coldAdmissionTimeoutMs = runner.coldAdmissionTimeoutMs;
export const releasedResumeAdmissionTimeoutMs = runner.releasedResumeAdmissionTimeoutMs;
export const unreadSteeredMessageIds = runner.unreadSteeredMessageIds;
export const executeNativeSession = runner.executeNativeSession;
export const applyNativeSessionGoalControl =
  runner.applyNativeSessionGoalControl;
export const completeRetainedNativeSessionCleanup = runner.completeRetainedNativeSessionCleanup;
export const settleRetainedRunnerdSession = runner.settleRetainedRunnerdSession;
export const retainedRunnerdMaintenanceIsIdle =
  runner.retainedRunnerdMaintenanceIsIdle;
export const drainRetainedRunnerdMaintenanceOperations =
  runner.drainRetainedRunnerdMaintenanceOperations;
export const nativeRuntimePromptDigest = runner.nativeRuntimePromptDigest;
export const normalizePrpResultSignals = runner.normalizePrpResultSignals;
export const parseCodexTurnDiff = runner.parseCodexTurnDiff;
export const parseHarnessRuntimeRequestResolution =
  runner.parseHarnessRuntimeRequestResolution;
export const parseNativeExecutionInput = runner.parseNativeExecutionInput;
export const buildNativeModelEnvelope = runner.buildNativeModelEnvelope;
export const NATIVE_EXECUTION_INPUT_SCHEMA_V6 = runner.NATIVE_EXECUTION_INPUT_SCHEMA_V6;
export const NATIVE_MODEL_ENVELOPE_SCHEMA = runner.NATIVE_MODEL_ENVELOPE_SCHEMA;
export const isProviderMode = runner.isProviderMode;
export const codexUsageBaselineForNextRun = runner.codexUsageBaselineForNextRun;
export const parseNativeRuntimeContext = runner.parseNativeRuntimeContext;
export const parsePaperclipQuestionSet = runner.parsePaperclipQuestionSet;
export const parsePaperclipQuestionResponse =
  runner.parsePaperclipQuestionResponse;
export const resolveQualifiedAcpxProfile = runner.resolveQualifiedAcpxProfile;
export const runnerProviderLaunchRequirements = runner.runnerProviderLaunchRequirements;
export const createRunnerProviderLaunch = runner.createRunnerProviderLaunch;
export const parseAcpxCandidateAdmission = runner.parseAcpxCandidateAdmission;
export const isAntigravityNativeTarget = runner.isAntigravityNativeTarget;
export const resolveClaudeEffort = runner.resolveClaudeEffort;
export const resolveGrokEffort = runner.resolveGrokEffort;
export const QUALIFIED_ACPX_PROFILES = runner.QUALIFIED_ACPX_PROFILES;
export const QUALIFIED_ACPX_VERSION = runner.QUALIFIED_ACPX_VERSION;
export const CURSOR_DISTRIBUTION_PINS = runner.CURSOR_DISTRIBUTION_PINS;
export const ANTIGRAVITY_DISTRIBUTION_PINS = runner.ANTIGRAVITY_DISTRIBUTION_PINS;
export const KIMI_DISTRIBUTION_CLOSURE_SHA256 = runner.KIMI_DISTRIBUTION_CLOSURE_SHA256;
export const COPILOT_CLOSURE_SHA256 = runner.COPILOT_CLOSURE_SHA256;
export const SANDBOX_DISK_FULL_FAILURE_CODE = runner.SANDBOX_DISK_FULL_FAILURE_CODE;
export const isSandboxDiskFullFailure = runner.isSandboxDiskFullFailure;
export const resolveSourceCodexHome = runner.resolveSourceCodexHome;
export const resolveCodexCommand = runner.resolveCodexCommand;
export const resolvePinnedCodexCommand = runner.resolvePinnedCodexCommand;
export const validatePrpEvent = runner.validatePrpEvent;
export const parseProviderPerformanceSpans = runner.parseProviderPerformanceSpans;
export const validatePrpStructuredRunResult =
  runner.validatePrpStructuredRunResult;

export const NativeFinalizationMissingError = runner.NativeFinalizationMissingError;
export const NativeProviderTerminalFailure = runner.NativeProviderTerminalFailure;
export const NativeGovernedWaitSettlementPendingError = runner.NativeGovernedWaitSettlementPendingError;
export const runAttachRecoveryClass = runner.runAttachRecoveryClass;
export const NativeProviderStateIncompatibleError = runner.NativeProviderStateIncompatibleError;
export const NativeProviderSideEffectPendingError = runner.NativeProviderSideEffectPendingError;
export const NativeRunnerSourceReconciliationRequiredError = runner.NativeRunnerSourceReconciliationRequiredError;
export const nativeRestartInterruptedTurnId = runner.nativeRestartInterruptedTurnId;
export const nativeRestartContinuationInFlight = runner.nativeRestartContinuationInFlight;
export const PROVIDER_TURN_WAIT_CAP_MS = runner.PROVIDER_TURN_WAIT_CAP_MS;

export const completeTerminatedRemoteNativeSessionCleanup = runner.completeTerminatedRemoteNativeSessionCleanup;
export const completeTerminatedLocalNativeSessionCleanup = runner.completeTerminatedLocalNativeSessionCleanup;
export const completeTerminatedRemoteNativeSessionCleanupForTask = runner.completeTerminatedRemoteNativeSessionCleanupForTask;
export const nativeSessionCleanupRemoteScopes = runner.nativeSessionCleanupRemoteScopes;
export const nativeSessionCleanupBlock = runner.nativeSessionCleanupBlock;
export const onNativeSessionCleanupSettled = runner.onNativeSessionCleanupSettled;
export const onNativeSessionCleanupQuarantined = runner.onNativeSessionCleanupQuarantined;

export const exitedRunnerLineageStopped = runner.exitedRunnerLineageStopped;
export const probeAcpxClaudeInstallation = runner.probeAcpxClaudeInstallation;
export const probeAcpxGrokInstallation = runner.probeAcpxGrokInstallation;
export const probeAcpxPiInstallation = runner.probeAcpxPiInstallation;
export const startAntigravityBrowserLogin = runner.startAntigravityBrowserLogin;
export const verifyAntigravityCredential = runner.verifyAntigravityCredential;
export const sanitizeAntigravityCredential = runner.sanitizeAntigravityCredential;
export const GENERATED_ANTIGRAVITY_SWARM_CHANNELS = runner.GENERATED_ANTIGRAVITY_SWARM_CHANNELS;
export const GENERATED_ANTIGRAVITY_SWARM_CREDENTIAL_FACTS_FIELD = runner.GENERATED_ANTIGRAVITY_SWARM_CREDENTIAL_FACTS_FIELD;
export const GENERATED_ANTIGRAVITY_SWARM_DEFAULT_CHANNEL = runner.GENERATED_ANTIGRAVITY_SWARM_DEFAULT_CHANNEL;
export const readGeneratedAntigravitySwarmCredentialFacts = runner.readGeneratedAntigravitySwarmCredentialFacts;
export const discoverAntigravityModels = runner.discoverAntigravityModels;
export const AntigravityUsageError = runner.AntigravityUsageError;
export const antigravityUsageArgs = runner.antigravityUsageArgs;
export const readAntigravityUsage = runner.readAntigravityUsage;
export const AntigravityModelDiscoveryCleanupError = runner.AntigravityModelDiscoveryCleanupError;
export const AntigravityRuntimeUnavailableError = runner.AntigravityRuntimeUnavailableError;
export const PROVIDER_PACK_COMPATIBILITY = runner.PROVIDER_PACK_COMPATIBILITY;
export const bundledRemoteProviderPackManifestPath = runner.bundledRemoteProviderPackManifestPath;
export const bundledRemoteRunnerBinary = runner.bundledRemoteRunnerBinary;
export const bundledRemoteRunnerRelease = runner.bundledRemoteRunnerRelease;
export const BUNDLED_REMOTE_RUNNER_IDENTITY_MISMATCH = runner.BUNDLED_REMOTE_RUNNER_IDENTITY_MISMATCH;

export const externalOperationDigest = runner.externalOperationDigest;
export const digestPaperclipSemanticContent = runner.digestPaperclipSemanticContent;
export const redactPaperclipSemanticValue = runner.redactPaperclipSemanticValue;
export const CONFIGURED_ENVIRONMENT_KEYS = runner.CONFIGURED_ENVIRONMENT_KEYS;
export const GENERATED_RUNTIME_ENVIRONMENT_KEYS = runner.GENERATED_RUNTIME_ENVIRONMENT_KEYS;
export const configuredEnvironmentProjection = runner.configuredEnvironmentProjection;
export const configuredSecretEnvironment = runner.configuredSecretEnvironment;
export const configuredEnvironment = runner.configuredEnvironment;
export const PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS = runner.PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS;

export const probeNativeRunnerEnvironment = runner.probeNativeRunnerEnvironment;

export const resolveGrokDisableWebSearch = runner.resolveGrokDisableWebSearch;

export const CursorCloudClient = runner.CursorCloudClient;
export const parseNativeCursorCloudConfig = runner.parseNativeCursorCloudConfig;

export const archiveCursorCloudSessionCheckpoint = runner.archiveCursorCloudSessionCheckpoint;
export const materializeNativeRuntimeSkills = runner.materializeNativeRuntimeSkills;
export const remoteSkillNameFormatter = runner.remoteSkillNameFormatter;
export const withInteractiveDecisionViewRequestHumanInput = runner.withInteractiveDecisionViewRequestHumanInput;
