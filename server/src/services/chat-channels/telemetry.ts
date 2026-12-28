import { afterTransactionCommit } from "@paperclipai/db";
import type {
  ChatDeploymentMode,
  ChatEndpointSetupState,
  ChatEndpointStatus,
  ChatProvider,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { emitServerTelemetryPluginEvent, getTelemetryClient } from "../../telemetry.js";
import { resolveTelemetryPerson } from "../../telemetry-company-scope.js";
import { chatConnectionTransport } from "./provider-catalog.js";

/**
 * Cloud-only PostHog events for chat channel lifecycle and message traffic.
 *
 * Emitted from the shared chat-channel orchestration layers (endpoint
 * activation/disconnection, inbound message persistence, and outbound
 * publication commit) plus the AgentMail email-channel service so every
 * current and future chat channel connector reports identical, normalized
 * analytics without per-provider boilerplate.
 *
 * Privacy contract: NEVER emit message bodies, subjects, channel/thread names,
 * email addresses, handles, tokens, or raw external user IDs. Only internal
 * IDs, provider/transport enums, counts/booleans, and per-install secret-salted
 * digests of external sender IDs (via `TelemetryClient.hashPrivateRef`) leave
 * the process.
 */
export const CHAT_CHANNEL_CONNECTED_EVENT = "chat_channel.connected";
export const CHAT_CHANNEL_DISCONNECTED_EVENT = "chat_channel.disconnected";
export const CHAT_CHANNEL_MESSAGE_EVENT = "chat_channel.message";

export type ChatChannelConnectionTransition = "activated" | "resumed";
export type ChatChannelDisconnectReason = "paused" | "removed" | "revoked";
export type ChatChannelMessageDirection = "inbound" | "outbound";
export type ChatChannelMessageKind =
  | "message"
  | "reply"
  | "progress"
  | "interaction"
  | "control"
  | "email"
  | "voice"
  | "attachment"
  | "other";
export type ChatChannelActorKind =
  | "linked_user"
  | "external_guest"
  | "agent"
  | "system";

export type ChatChannelTelemetryEndpoint = {
  id: string;
  companyId: string;
  provider: ChatProvider;
  assignedAgentId: string;
  sponsorUserId?: string | null;
  deploymentMode?: ChatDeploymentMode | string | null;
  publicationMode?: string | null;
  setup?: ChatEndpointSetupState | null;
};

const SAFE_SETUP_METHOD_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function normalizeTelemetryUserId(userId: string | null | undefined): string | undefined {
  return resolveTelemetryPerson({ runOwnerUserId: userId })?.userId;
}

/**
 * Derives a safe, low-cardinality setup method label from normalized endpoint
 * setup metadata (or an explicit caller override such as AgentMail's receive
 * mode). Falls back to `"standard"` for any provider without a specialized
 * setup mode.
 */
export function resolveChatChannelSetupMethod(
  endpoint: Pick<ChatChannelTelemetryEndpoint, "provider" | "setup">,
  override?: string | null,
): string {
  const explicit = override?.trim().toLowerCase();
  if (explicit && SAFE_SETUP_METHOD_PATTERN.test(explicit)) return explicit;

  const slackMethod = endpoint.setup?.slackSetupMethod;
  if (typeof slackMethod === "string" && SAFE_SETUP_METHOD_PATTERN.test(slackMethod)) {
    return slackMethod;
  }

  if (endpoint.setup?.github?.cloudRegistrationId) return "cloud";
  if (endpoint.provider === "github") return "manual";

  return "standard";
}

/**
 * Produces a stable, non-reversible 16-hex-char pseudonym for an external chat
 * sender scoped to `(companyId, provider)` and keyed with the per-install
 * secret telemetry salt (`TelemetryClient.hashPrivateRef`). Returns `undefined`
 * when no telemetry client/salt is initialized so an unkeyed, dictionary-
 * reversible hash of guessable identities (such as email addresses) never
 * leaves the process.
 */
export function hashExternalChatUserId(input: {
  companyId: string;
  provider: string;
  externalId: string | null | undefined;
}): string | undefined {
  const normalized = input.externalId?.trim();
  if (!normalized) return undefined;
  const client = getTelemetryClient();
  if (!client) return undefined;
  return client.hashPrivateRef(
    `${input.companyId}\0${input.provider}\0${normalized}`,
  );
}

/**
 * Classifies an outbound chat publication into a safe enum `message_kind`
 * without inspecting or leaking message text.
 */
export function classifyOutboundChatMessageKind(input: {
  provider: ChatProvider;
  idempotencyKey?: string | null;
  payload?: Pick<SafeChatPublicationPayload, "interactionId" | "card" | "progressState" | "attachmentIds"> | null;
}): ChatChannelMessageKind {
  if (input.idempotencyKey?.startsWith("control:")) return "control";
  if (input.payload?.interactionId || input.payload?.card) return "interaction";
  if (input.payload?.progressState) return "progress";
  if (input.provider === "speko") return "voice";
  if (input.provider === "agentmail") return "email";
  if (Array.isArray(input.payload?.attachmentIds) && input.payload.attachmentIds.length > 0) {
    return "attachment";
  }
  return "reply";
}

function emitCloudEventAfterCommit(
  event: string,
  properties: Record<string, unknown>,
  context: { companyId: string; userId?: string },
): void {
  afterTransactionCommit(() => {
    try {
      void emitServerTelemetryPluginEvent(event, properties, context);
    } catch (err) {
      logger.warn({ err, event }, "failed to emit chat channel telemetry");
    }
  });
}

/**
 * Emits `chat_channel.connected` after the enclosing transaction commits (or
 * immediately if outside a transaction). Non-fatal: never throws.
 */
export function emitChatChannelConnectedAfterCommit(input: {
  endpoint: ChatChannelTelemetryEndpoint;
  transition: ChatChannelConnectionTransition;
  setupMethod?: string | null;
  actorUserId?: string | null;
  testSkipped?: boolean;
}): void {
  try {
    const { endpoint } = input;
    const userId = normalizeTelemetryUserId(input.actorUserId ?? endpoint.sponsorUserId);
    const properties: Record<string, unknown> = {
      provider: endpoint.provider,
      transport: chatConnectionTransport(endpoint.provider),
      purpose: "channel",
      transition: input.transition,
      setup_method: resolveChatChannelSetupMethod(endpoint, input.setupMethod),
      endpoint_id: endpoint.id,
      agent_id: endpoint.assignedAgentId,
      ...(endpoint.deploymentMode ? { deployment_mode: endpoint.deploymentMode } : {}),
      ...(endpoint.publicationMode ? { publication_mode: endpoint.publicationMode } : {}),
      ...(typeof input.testSkipped === "boolean" ? { test_skipped: input.testSkipped } : {}),
    };
    emitCloudEventAfterCommit(CHAT_CHANNEL_CONNECTED_EVENT, properties, {
      companyId: endpoint.companyId,
      ...(userId ? { userId } : {}),
    });
  } catch (err) {
    logger.warn(
      { err, event: CHAT_CHANNEL_CONNECTED_EVENT, endpointId: input.endpoint.id },
      "failed to schedule chat channel telemetry",
    );
  }
}

/**
 * Emits `chat_channel.disconnected` after the enclosing transaction commits
 * (or immediately if outside a transaction). Non-fatal: never throws.
 */
export function emitChatChannelDisconnectedAfterCommit(input: {
  endpoint: ChatChannelTelemetryEndpoint;
  reason: ChatChannelDisconnectReason;
  previousStatus: ChatEndpointStatus | string;
  actorUserId?: string | null;
}): void {
  try {
    const { endpoint } = input;
    const userId = normalizeTelemetryUserId(input.actorUserId ?? endpoint.sponsorUserId);
    const properties: Record<string, unknown> = {
      provider: endpoint.provider,
      transport: chatConnectionTransport(endpoint.provider),
      purpose: "channel",
      reason: input.reason,
      previous_status: input.previousStatus,
      endpoint_id: endpoint.id,
      agent_id: endpoint.assignedAgentId,
      ...(endpoint.deploymentMode ? { deployment_mode: endpoint.deploymentMode } : {}),
    };
    emitCloudEventAfterCommit(CHAT_CHANNEL_DISCONNECTED_EVENT, properties, {
      companyId: endpoint.companyId,
      ...(userId ? { userId } : {}),
    });
  } catch (err) {
    logger.warn(
      { err, event: CHAT_CHANNEL_DISCONNECTED_EVENT, endpointId: input.endpoint.id },
      "failed to schedule chat channel telemetry",
    );
  }
}

/**
 * Emits `chat_channel.message` after the enclosing transaction commits (or
 * immediately if outside a transaction). Covers both `inbound` and `outbound`
 * directions across all chat channel providers. Non-fatal: never throws.
 */
export function emitChatChannelMessageAfterCommit(input: {
  endpoint: ChatChannelTelemetryEndpoint;
  direction: ChatChannelMessageDirection;
  messageKind: ChatChannelMessageKind;
  conversationId: string;
  issueId: string;
  actorKind: ChatChannelActorKind;
  actorUserId?: string | null;
  externalUserId?: string | null;
  hasAttachments?: boolean;
  isDm?: boolean;
  isTest?: boolean;
  isEdit?: boolean;
}): void {
  try {
    const { endpoint } = input;
    const userId = normalizeTelemetryUserId(input.actorUserId);
    const externalUserIdHash = hashExternalChatUserId({
      companyId: endpoint.companyId,
      provider: endpoint.provider,
      externalId: input.externalUserId,
    });
    const properties: Record<string, unknown> = {
      provider: endpoint.provider,
      transport: chatConnectionTransport(endpoint.provider),
      direction: input.direction,
      message_kind: input.messageKind,
      endpoint_id: endpoint.id,
      conversation_id: input.conversationId,
      issue_id: input.issueId,
      task_id: input.issueId,
      agent_id: endpoint.assignedAgentId,
      actor_kind: input.actorKind,
      ...(externalUserIdHash ? { external_user_id_hash: externalUserIdHash } : {}),
      ...(typeof input.hasAttachments === "boolean" ? { has_attachments: input.hasAttachments } : {}),
      ...(typeof input.isDm === "boolean" ? { is_dm: input.isDm } : {}),
      ...(typeof input.isTest === "boolean" ? { is_test: input.isTest } : {}),
      ...(typeof input.isEdit === "boolean" ? { is_edit: input.isEdit } : {}),
    };
    emitCloudEventAfterCommit(CHAT_CHANNEL_MESSAGE_EVENT, properties, {
      companyId: endpoint.companyId,
      ...(userId ? { userId } : {}),
    });
  } catch (err) {
    logger.warn(
      { err, event: CHAT_CHANNEL_MESSAGE_EVENT, endpointId: input.endpoint.id },
      "failed to schedule chat channel telemetry",
    );
  }
}
