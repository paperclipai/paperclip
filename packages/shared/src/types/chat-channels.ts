import type { TaskWorkspaceSelection } from "./task-workspace.js";

export interface ChatExecutionDefaults {
  projectId?: string | null;
  workspace?: TaskWorkspaceSelection | null;
}

/** Provider-neutral contracts for Paperclip's native external chat subsystem. */
export const CHAT_PROVIDERS = [
  "slack",
  "github",
  "discord",
  "microsoft-teams",
  "telegram",
  "speko",
  "agentmail",
  "imessage-photon",
] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];

export const CHAT_ENDPOINT_STATUSES = [
  "draft",
  "verifying",
  "active",
  "paused",
  "attention",
  "revoked",
  "archived",
] as const;
export type ChatEndpointStatus = (typeof CHAT_ENDPOINT_STATUSES)[number];

export const CHAT_DEPLOYMENT_MODES = ["direct", "relay"] as const;
export type ChatDeploymentMode = (typeof CHAT_DEPLOYMENT_MODES)[number];

export const CHAT_CONCURRENCY_POLICIES = [
  "burst",
  "queue",
  "debounce",
  "drop",
  "concurrent",
] as const;
export type ChatConcurrencyPolicy = (typeof CHAT_CONCURRENCY_POLICIES)[number];

export const CHAT_EVENT_KINDS = [
  "mention",
  "message",
  "direct_message",
  "message_updated",
  "message_deleted",
  "message_restored",
  "reaction_added",
  "reaction_removed",
  "action",
  "modal_submitted",
  "modal_closed",
  "slash_command",
  "file_shared",
  "installation",
  "uninstallation",
  "unknown",
] as const;
export type ChatEventKind = (typeof CHAT_EVENT_KINDS)[number];

export const CHAT_DELIVERY_STATES = [
  "received",
  "filtered",
  "processing",
  "processed",
  "retry",
  "failed",
] as const;
export type ChatDeliveryState = (typeof CHAT_DELIVERY_STATES)[number];

export const CHAT_PUBLICATION_STATES = [
  "pending",
  "awaiting_consent",
  "streaming",
  "published",
  "retry",
  "delivery_unknown",
  "failed",
  "cancelled",
] as const;
export type ChatPublicationState = (typeof CHAT_PUBLICATION_STATES)[number];

export const CHAT_FILE_TRANSFER_PHASES = [
  "consent_pending",
  "consent_sending",
  "consent_unknown",
  "awaiting_consent",
  "upload_pending",
  "uploading",
  "upload_unknown",
  "file_info_pending",
  "file_info_sending",
  "file_info_unknown",
  "delivered",
  "declined",
  "expired",
  "cancelled",
  "conflict",
] as const;
export type ChatFileTransferPhase = (typeof CHAT_FILE_TRANSFER_PHASES)[number];

/** Closed presentation only: never provider URLs, credentials or private state. */
export interface ChatFileTransferSummary {
  provider: "microsoft-teams";
  phase: ChatFileTransferPhase;
  filename: string;
  expiresAt?: string | null;
  /** Monotonic durable row revision, not a schema version. */
  version: number;
}

export type ChatFileTransferResolutionPrecondition = Pick<
  ChatFileTransferSummary,
  "phase" | "version"
>;

export const CHAT_CONVERSATION_STATES = [
  "active",
  "waiting",
  "completed",
  "unavailable",
  "endpoint_removed",
] as const;
export type ChatConversationState = (typeof CHAT_CONVERSATION_STATES)[number];

export const CHAT_PRINCIPAL_KINDS = ["user", "bot", "app", "system"] as const;
export type ChatPrincipalKind = (typeof CHAT_PRINCIPAL_KINDS)[number];

export const CHAT_IDENTITY_LINK_STATUSES = [
  "pending",
  "linked",
  "revoked",
  "expired",
] as const;
export type ChatIdentityLinkStatus =
  (typeof CHAT_IDENTITY_LINK_STATUSES)[number];

export const CHAT_RESOURCE_AVAILABILITIES = [
  "available",
  "unavailable",
  "removed",
] as const;
export type ChatResourceAvailability =
  (typeof CHAT_RESOURCE_AVAILABILITIES)[number];

export interface ChatAdapterCapabilities {
  threads: boolean;
  directMessages: boolean;
  nativeStreaming: boolean;
  messageEdits: boolean;
  messageDeletes: boolean;
  reactions: boolean;
  files: boolean;
  cards: boolean;
  actions: boolean;
  modals: boolean;
  slashCommands: boolean;
  ephemeralMessages: boolean;
  proactiveDirectMessages: boolean;
}

export interface ChatEndpointBehaviorPolicy {
  /** Defaults to queue and is not exposed in the initial settings UI. */
  concurrency: ChatConcurrencyPolicy;
  allowDirectMessages: boolean;
  requireAtMention: boolean;
  allowGroupChats: boolean;
  allowUnlinkedPeople: boolean;
}

export const CHAT_CALLBACK_SURFACE_STATUSES = [
  "current",
  "stale",
  "unverified",
] as const;
export type ChatCallbackSurfaceStatus =
  (typeof CHAT_CALLBACK_SURFACE_STATUSES)[number];

export interface ChatEndpointCallbackSurfaceState {
  status: ChatCallbackSurfaceStatus;
  observedAt?: string | null;
}

export interface ChatEndpointCallbackSurfaces {
  events: ChatEndpointCallbackSurfaceState;
  interactivity: ChatEndpointCallbackSurfaceState;
  slashCommands: ChatEndpointCallbackSurfaceState;
}

export interface SlackAppConfiguration {
  appName: string;
  botName: string;
  command: string;
}

export interface MicrosoftTeamsAppConfiguration {
  shortName: string;
  fullName: string;
  shortDescription: string;
  fullDescription: string;
  version?: string;
}

export type MicrosoftTeamsAppScope = "personal" | "team" | "groupChat";

export type MicrosoftTeamsRscPermissionName =
  | "ChannelMessage.Read.Group"
  | "ChatMessage.Read.Chat"
  | "ChannelSettings.Read.Group";

export interface MicrosoftTeamsAppManifest {
  $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.25/MicrosoftTeams.schema.json";
  manifestVersion: "1.25";
  version: string;
  id: string;
  supportsChannelFeatures: "tier1";
  developer: {
    name: string;
    websiteUrl: string;
    privacyUrl: string;
    termsOfUseUrl: string;
  };
  name: {
    short: string;
    full: string;
  };
  description: {
    short: string;
    full: string;
  };
  icons: {
    color: "color.png";
    outline: "outline.png";
  };
  accentColor: string;
  bots: Array<{
    botId: string;
    scopes: MicrosoftTeamsAppScope[];
    supportsFiles: boolean;
    isNotificationOnly: boolean;
    commandLists: Array<{
      scopes: MicrosoftTeamsAppScope[];
      commands: Array<{
        title: string;
        description: string;
      }>;
    }>;
  }>;
  permissions: Array<"identity" | "messageTeamMembers">;
  validDomains: string[];
  webApplicationInfo: {
    id: string;
    resource: "https://paperclip.ing";
  };
  authorization: {
    permissions: {
      resourceSpecific: Array<{
        name: MicrosoftTeamsRscPermissionName;
        type: "Application";
      }>;
    };
  };
}

export interface ChatEndpointSetupState {
  slackSetupMethod?: "managed" | "automatic" | "manual" | "existing";
  slackManagerError?: string;
  slackRegistration?: import("../slack-app-manifest.js").SlackRegistrationState;
  /** Provider-confirmed app icon outcome; configuration tokens are never retained. */
  slackAvatar?: import("../slack-app-manifest.js").SlackAvatarState;
  slackAccount?: import("../slack-app-manifest.js").SlackAccountState;
  slackOAuthCallbackUri?: string | null;
  github?: {
    stage: "setup" | "connect" | "install" | "repositories" | "verify" | "identity" | "behavior" | "test";
    appSlug?: string;
    /** Verified by GitHub GET /app, distinct from draft ownership choices. */
    appOwnerType?: "personal" | "organization";
    appOwnerLogin?: string;
    installationUrl?: string;
    managementUrl?: string;
    registrationStatus?: "pending" | "completed" | "failed";
    ownerType?: "personal" | "organization";
    ownerLogin?: string;
    appName?: string;
    cloudRegistrationId?: string;
    initialRepositoriesImported?: boolean;
    repositorySelectionSaved?: boolean;
    initialRepositoryImportPending?: boolean;
    initialSetupPending?: boolean;
  };
  step: "choose_agent" | "provider_setup" | "test" | "complete";
  /** Server-generated boundary; only provider events at or after this time can complete setup. */
  testStartedAt?: string | null;
  /** Onboarding was finished without requiring a full conversation test. */
  testSkipped?: boolean;
  /** Set only after the provider has delivered a signed callback challenge. */
  webhookVerifiedAt?: string | null;
  /** Active Telegram inbound transport mode: HTTPS webhook or local long-polling. */
  telegramTransport?: "webhook" | "long_polling" | null;
  /** Nonsecret generation used to resume a requested signing-secret rotation. */
  credentialRotationId?: string | null;
  authorizationUrl?: string | null;
  providerUrl?: string | null;
  command?: string | null;
  slackApp?: SlackAppConfiguration;
  teamsApp?: MicrosoftTeamsAppConfiguration;
  /** Internal last-generated Teams package version and content hash used to auto-bump semver on updates. */
  teamsAppPackage?: {
    version: string;
    contentHash: string;
  };
  webhookUrl?: string | null;
  messagingEndpoint?: string | null;
  /** Safe presence signal only; the secret value is returned once by its generation endpoint. */
  webhookSecretConfigured?: boolean;
  /** Safe presence signal only; indicates a Telegram BotFather token is persisted. */
  botTokenConfigured?: boolean;
  /** Set when Paperclip automatically synced the agent's avatar to Telegram via setMyProfilePhoto. */
  avatarSyncedAt?: string | null;
  /** Reported by Telegram getMe (can_read_all_group_messages); true when Group Privacy is disabled. */
  canReadAllGroupMessages?: boolean | null;
  /** Provider callback surfaces observed at the endpoint's current public URL. */
  callbackSurfaces?: ChatEndpointCallbackSurfaces;
  /** True when at least one previously observed callback still targets an old public URL. */
  callbacksNeedUpdate?: boolean;
}

export interface TelegramTestMessageResult {
  status: "sent";
  telegramUrl?: string | null;
}

export interface TelegramSyncAvatarResult {
  avatarSyncedAt: string;
}

export interface ChatEndpointSetupSecret {
  webhookSecret: string;
  credentialRotationId?: string;
}

export type ChannelPublicationMode = "automatic" | "explicit";
export type ExternalMessageExecutionPolicy = "restricted" | "agent";

export interface ChatEndpoint {
  executionDefaults?: ChatExecutionDefaults | null;
  /** Additional presentation instructions captured only for newly created tasks. */
  communicationInstructions?: string;
  id: string;
  companyId: string;
  connectionId: string;
  /** Older clients omit these fields; defaults are automatic/restricted. */
  publicationMode?: ChannelPublicationMode;
  externalExecutionPolicy?: ExternalMessageExecutionPolicy;
  provider: ChatProvider;
  publicId: string;
  status: ChatEndpointStatus;
  deploymentMode: ChatDeploymentMode;
  assignedAgentId: string;
  assignedAgentName?: string | null;
  sponsorUserId?: string | null;
  ownerTeamId?: string | null;
  providerAccountId?: string | null;
  providerAccountLabel?: string | null;
  botExternalId?: string | null;
  botUsername?: string | null;
  botLabel?: string | null;
  botAvatarUrl?: string | null;
  photonAllocation?: "dedicated" | "shared";
  allowDirectMessages: boolean;
  requireAtMention: boolean;
  allowGroupChats: boolean;
  allowUnlinkedPeople: boolean;
  replyMode: "subscribed";
  capabilities: ChatAdapterCapabilities;
  setup: ChatEndpointSetupState;
  healthMessage?: string | null;
  lastError?: string | null;
  lastActivityAt?: string | null;
  lastPublicationAt?: string | null;
  activatedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatEndpointResource {
  executionDefaults?: ChatExecutionDefaults | null;
  id: string;
  companyId: string;
  endpointId: string;
  type: string;
  providerResourceId: string;
  parentProviderResourceId?: string | null;
  label: string;
  detail?: string | null;
  providerUrl?: string | null;
  availability: ChatResourceAvailability;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  participants?: string[];
}

export interface GitHubRepositoryPage {
  items: ChatEndpointResource[];
  nextOffset: number | null;
  totalCount: number;
  enabledCount: number;
  availableCount: number;
}

export interface ChatExternalPrincipal {
  id: string;
  companyId: string;
  provider: ChatProvider;
  providerAccountId: string;
  externalId: string;
  kind: ChatPrincipalKind;
  displayName?: string | null;
  handle?: string | null;
  avatarUrl?: string | null;
  isBot: boolean;
  lastSeenAt?: string | null;
}

export interface ChatIdentityLink {
  id: string;
  companyId: string;
  endpointId: string;
  principalId: string;
  /** Latest discovery-only connect command received by this endpoint. */
  lastConnectAt?: string | null;
  externalLabel: string;
  externalDetail?: string | null;
  paperclipUserId?: string | null;
  paperclipUserLabel?: string | null;
  paperclipUserImage?: string | null;
  status: ChatIdentityLinkStatus;
  expiresAt?: string | null;
  confirmedAt?: string | null;
  revokedAt?: string | null;
}

export interface ChatConversation {
  id: string;
  companyId: string;
  endpointId: string;
  resourceId?: string | null;
  issueId: string;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  externalConversationId: string;
  externalThreadId: string;
  sessionGeneration: number;
  externalLabel: string;
  externalUrl?: string | null;
  isDirectMessage: boolean;
  state: ChatConversationState;
  lastPublicationStatus?: ChatPublicationState | null;
  lastActivityAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatDelivery {
  id: string;
  companyId: string;
  endpointId: string;
  conversationId?: string | null;
  principalId?: string | null;
  providerEventId: string;
  deduplicationKey: string;
  eventKind: ChatEventKind;
  state: ChatDeliveryState;
  attempts: number;
  summary?: string | null;
  redactedError?: string | null;
  receivedAt: string;
  processedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SafeExternalChatCardKind = "status" | "question" | "confirmation";

export type SafeExternalChatCardAction =
  | {
      type: "callback";
      actionId: string;
      label: string;
      style?: "default" | "primary" | "danger";
    }
  | {
      type: "link";
      label: string;
      url: string;
    };

export interface SafeExternalChatCard {
  schema: "paperclip.chat.card.v1";
  kind: SafeExternalChatCardKind;
  title: string;
  body?: string;
  actions?: SafeExternalChatCardAction[];
  /** A compact choice whose opaque option tokens use the normal action ledger. */
  selection?: {
    actionId: string;
    label: string;
    multiple?: boolean;
    submitLabel?: string;
    prevActionId?: string;
    nextActionId?: string;
    options: Array<{ actionId: string; label: string; description?: string; selected?: boolean }>;
  };
}

export interface SafeChatPublicationPayload {
  text: string;
  attachmentIds?: string[];
  interactionId?: string;
  card?: SafeExternalChatCard;
  /** Server-managed metadata for a logical publication split into durable messages. */
  transportPart?: {
    batchId: string;
    count: number;
    index: number;
    /** Server-managed provider rendering for this transport part. */
    mode?:
      "inline" | "discord_markdown_attachment" | "telegram_markdown_attachment";
    orderKey: string;
    /** Closed, server-generated Markdown fence wrappers; text remains an exact source slice. */
    prefix?: string;
    suffix?: string;
  };
  progressState?:
    | "queued"
    | "working"
    | "waiting_for_input"
    | "approval_needed"
    | "completed"
    | "failed";
}

export interface ChatPublication {
  id: string;
  companyId: string;
  endpointId: string;
  conversationId: string;
  issueId: string;
  commentId?: string | null;
  idempotencyKey: string;
  state: ChatPublicationState;
  providerMessageId?: string | null;
  providerUrl?: string | null;
  attempts: number;
  redactedError?: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string | null;
}

export interface ChatPublicationSummary {
  id: string;
  state: ChatPublicationState;
  providerUrl?: string | null;
  attempts: number;
  redactedError?: string | null;
  nextAttemptAt?: string | null;
  publishedAt?: string | null;
  fileTransfer?: ChatFileTransferSummary;
}

export interface ChatPublicationBatchStatus {
  /** First unresolved part; a terminal nonpublished part for mixed outcomes. */
  publication: ChatPublicationSummary;
  total: number;
  published: number;
  /** Additive during rolling upgrades; missing settlement proof is not permission to dismiss. */
  parts?: ChatPublicationSummary[];
  awaitingConsent?: number;
  declined?: number;
  expired?: number;
  /** Excludes declined and expired. */
  cancelled?: number;
  /** published + declined + expired + cancelled, never failed or uncertain. */
  settled?: number;
  canDismiss?: boolean;
}

export interface ChatActivityItem {
  id: string;
  kind: "delivery" | "publication" | "action" | "health" | "repair";
  actionType?:
    | "slash_task_start"
    | "provider_effect"
    | "github_webhook_ingress"
    | "slack_session_sync"
    | "slack_session_stop";
  status: string;
  summary: string;
  detail?: string | null;
  createdAt: string;
  replayable?: boolean;
  resolutionActions?: Array<"mark_delivered" | "retry_anyway" | "cancel">;
  fileTransfer?: ChatFileTransferSummary;
}

export interface ExternalChannelBindingSummary {
  endpointId: string;
  provider: ChatProvider;
  botLabel?: string | null;
  externalLabel: string;
  externalUrl?: string | null;
  conversationId: string;
  publicationState?: ChatPublicationState | null;
  assignedAgentLocked: true;
}

export interface CreateChatEndpointInput {
  provider: ChatProvider;
  assignedAgentId: string;
  applicationId?: string;
  name?: string;
  ownerTeamId?: string | null;
  slackApp?: SlackAppConfiguration;
  slackSetupMethod?: "managed" | "automatic" | "manual" | "existing";
  teamsApp?: MicrosoftTeamsAppConfiguration;
}

export interface UpdateChatEndpointInput {
  executionDefaults?: ChatExecutionDefaults | null;
  ownerTeamId?: string | null;
  slackSetupMethod?: "managed" | "automatic" | "manual" | "existing";
  slackApp?: SlackAppConfiguration;
  teamsApp?: MicrosoftTeamsAppConfiguration;
  communicationInstructions?: string;
  allowDirectMessages?: boolean;
  requireAtMention?: boolean;
  allowGroupChats?: boolean;
  allowUnlinkedPeople?: boolean;
}

export interface ConfigureChatEndpointInput {
  action: "configure" | "verify" | "pause" | "resume" | "reconnect" | "remove";
  credentials?: Record<string, string>;
  photon?: PhotonChannelConfiguration;
}

export interface NormalizedChatEvent {
  providerEventId: string;
  kind: ChatEventKind;
  providerAccountId: string;
  principal: {
    externalId: string;
    kind: ChatPrincipalKind;
    displayName?: string;
    handle?: string;
    isBot?: boolean;
  };
  resource: {
    type: string;
    providerResourceId: string;
    parentProviderResourceId?: string;
    label: string;
    providerUrl?: string;
  };
  conversation: {
    externalConversationId: string;
    externalThreadId?: string;
    label: string;
    providerUrl?: string;
    isDirectMessage?: boolean;
  };
  message?: {
    providerMessageId: string;
    text: string;
    mentionedBot?: boolean;
    replyToProviderMessageId?: string;
    attachmentUrls?: string[];
  };
  raw: Record<string, unknown>;
}

/** Safe Photon project inspection; credentials and line tokens are never serialized. */
export interface PhotonProjectInspection {
  projectId: string;
  projectName: string;
  allocation: "dedicated" | "shared";
  eligible: boolean;
  lines: Array<{ lineId: string; phoneNumber: string; eligible: boolean; unavailableReason?: string }>;
}
export type PhotonChannelConfiguration =
  | { allocation?: "dedicated"; projectId: string; lineId: string }
  | { allocation: "shared"; projectId: string };
