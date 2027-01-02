import type { SlackSetupOptions, SlackManagedProvisionInput, SlackManagedResult } from "@paperclipai/shared";
import { api } from "./client";
import type {
  MicrosoftTeamsAppConfiguration,
  SlackAppConfiguration,
  SlackRegistrationInput,
  SlackRegistrationState,
  SlackAvatarState,
  SlackAccountState,
  SlackInstallAuthorization,
  UpdateChatEndpointInput,
  PhotonProjectInspection,
  PhotonChannelConfiguration,
  ChatPublicationBatchStatus,
  ChatPublicationState,
  ChatPublicationSummary,
  ChatActivityItem,
  ChatFileTransferResolutionPrecondition,
} from "@paperclipai/shared";
export type {
  ChatPublicationSummary,
  ChatActivityItem,
} from "@paperclipai/shared";

export type ChatProvider =
  "slack" | "github" | "discord" | "microsoft-teams" | "telegram" | "agentmail" | "imessage-photon" | "speko";
export type ChatEndpointStatus =
  | "draft"
  | "verifying"
  | "active"
  | "paused"
  | "attention"
  | "revoked"
  | "archived";

export type ChatEndpointSetupAction =
  "configure" | "verify" | "pause" | "resume" | "reconnect" | "remove";

export interface ChatEndpointResource {
  executionDefaults?: import("@paperclipai/shared").ChatExecutionDefaults | null;
  metadata?: Record<string, unknown>;
  id: string;
  type: string;
  providerResourceId: string;
  label: string;
  availability: "available" | "unavailable" | "removed";
  enabled: boolean;
  detail?: string | null;
  participants?: string[];
}

export interface ChatIdentityLink {
  githubUserId?: string;
  githubLogin?: string | null;
  id: string;
  principalId: string;
  /** Latest discovery-only connect command received by this endpoint. */
  lastConnectAt?: string | null;
  externalLabel: string;
  externalDetail?: string | null;
  paperclipUserId?: string | null;
  paperclipUserLabel?: string | null;
  paperclipUserImage?: string | null;
  status: "linked" | "pending" | "revoked";
}

export interface ChatConversation {
  id: string;
  externalLabel: string;
  externalUrl?: string | null;
  issueId?: string | null;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  state:
    "active" | "waiting" | "completed" | "unavailable" | "endpoint_removed";
  updatedAt: string;
  lastPublicationStatus?: ChatPublicationState | null;
}

export interface ExternalChannelBindingSummary {
  endpointId: string;
  provider: ChatProvider;
  botLabel?: string | null;
  externalLabel: string;
  externalUrl?: string | null;
  conversationId: string;
  publicationState?: string | null;
  assignedAgentLocked: true;
}

export interface ChatIdentityLinkPreview {
  selfService?: boolean;
  canConfirm?: boolean;
  endpointId: string;
  companyId: string;
  companyName: string;
  companyPrefix: string;
  provider: ChatProvider;
  providerAccountLabel?: string | null;
  botLabel?: string | null;
  botUsername?: string | null;
  externalLabel: string;
  externalDetail?: string | null;
  expiresAt: string;
}

export interface ChatEndpoint {
  executionDefaults?: import("@paperclipai/shared").ChatExecutionDefaults | null;
  communicationInstructions?: string;
  publicationMode?: "automatic" | "explicit";
  externalExecutionPolicy?: "restricted" | "agent";
  id: string;
  companyId: string;
  provider: ChatProvider;
  status: ChatEndpointStatus;
  assignedAgentId: string;
  assignedAgentName: string;
  connectionId?: string | null;
  sponsorUserId?: string | null;
  providerAccountId?: string | null;
  providerAccountLabel?: string | null;
  botLabel?: string | null;
  botUsername?: string | null;
  botExternalId?: string | null;
  photonAllocation?: "dedicated" | "shared";
  allowDirectMessages?: boolean;
  requireAtMention?: boolean;
  allowGroupChats?: boolean;
  allowUnlinkedPeople: boolean;
  replyMode?: "subscribed" | "mention_each_reply" | null;
  healthMessage?: string | null;
  lastError?: string | null;
  lastActivityAt?: string | null;
  activatedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  resources?: ChatEndpointResource[];
  identityLinks?: ChatIdentityLink[];
  conversations?: ChatConversation[];
  activity?: ChatActivityItem[];
  setup?: {
    github?: import("@paperclipai/shared").ChatEndpointSetupState["github"];
    step: string;
    testStartedAt?: string | null;
    testSkipped?: boolean;
    authorizationUrl?: string | null;
    providerUrl?: string | null;
    avatarSyncedAt?: string | null;
    canReadAllGroupMessages?: boolean | null;
    webhookUrl?: string | null;
    messagingEndpoint?: string | null;
    command?: string | null;
    slackApp?: SlackAppConfiguration;
    teamsApp?: MicrosoftTeamsAppConfiguration;
    slackSetupMethod?: "managed" | "automatic" | "manual" | "existing";
    slackManagerError?: string;
    slackRegistration?: SlackRegistrationState;
    slackAvatar?: SlackAvatarState;
    slackAccount?: SlackAccountState;
    slackOAuthCallbackUri?: string | null;
    webhookVerifiedAt?: string | null;
    telegramTransport?: "webhook" | "long_polling" | null;
    credentialRotationId?: string | null;
    webhookSecretConfigured?: boolean;
    botTokenConfigured?: boolean;
    callbackSurfaces?: {
      events: ChatCallbackSurfaceState;
      interactivity: ChatCallbackSurfaceState;
      slashCommands: ChatCallbackSurfaceState;
    };
    callbacksNeedUpdate?: boolean;
  };
}

export interface ChatCallbackSurfaceState {
  status: "current" | "stale" | "unverified";
  observedAt?: string | null;
}

export interface ChatEndpointSetupSecret {
  webhookSecret: string;
  credentialRotationId?: string;
}

type ListResponse<T> =
  | T[]
  | {
      items?: T[];
      endpoints?: T[];
      resources?: T[];
      principals?: T[];
      conversations?: T[];
      deliveries?: T[];
      publications?: T[];
    };

function rows<T>(response: ListResponse<T>): T[] {
  if (Array.isArray(response)) return response;
  return (
    response.items ??
    response.endpoints ??
    response.resources ??
    response.principals ??
    response.conversations ??
    response.deliveries ??
    response.publications ??
    []
  );
}

export const chatEndpointsApi = {
  list: async (companyId: string) =>
    rows(
      await api.get<ListResponse<ChatEndpoint>>(
        `/companies/${companyId}/chat-endpoints`,
      ),
    ),
  get: (endpointId: string) =>
    api.get<ChatEndpoint>(`/chat-endpoints/${endpointId}`),
  create: (
    companyId: string,
    input: {
      provider: ChatProvider;
      assignedAgentId: string;
      slackApp?: SlackAppConfiguration;
      slackSetupMethod?: "managed" | "automatic" | "manual" | "existing";
      teamsApp?: MicrosoftTeamsAppConfiguration;
    },
  ) => api.post<ChatEndpoint>(`/companies/${companyId}/chat-endpoints`, input),
  update: (
    endpointId: string,
    input: UpdateChatEndpointInput,
  ) => api.patch<ChatEndpoint>(`/chat-endpoints/${endpointId}`, input),
  setup: (
    endpointId: string,
    input: {
      action: ChatEndpointSetupAction;
      credentials?: Record<string, string>;
      photon?: PhotonChannelConfiguration;
    },
  ) => api.post<ChatEndpoint>(`/chat-endpoints/${endpointId}/setup`, input),
  sendSlackTestMessage: (endpointId: string, input: import("@paperclipai/shared").SlackTestMessageInput) =>
    api.post<import("@paperclipai/shared").SlackTestMessageResult>(`/chat-endpoints/${endpointId}/slack/test-message`, input),
  sendTelegramTestMessage: (endpointId: string, input: import("@paperclipai/shared").TelegramTestMessageInput) =>
    api.post<import("@paperclipai/shared").TelegramTestMessageResult>(`/chat-endpoints/${endpointId}/telegram/test-message`, input),
  syncTelegramAvatar: (endpointId: string) =>
    api.post<import("@paperclipai/shared").TelegramSyncAvatarResult>(`/chat-endpoints/${endpointId}/telegram/sync-avatar`, {}),
  slackSetupOptions: (companyId: string) => api.get<SlackSetupOptions>(`/companies/${companyId}/chat-slack/setup-options`),
  authorizeSlackManager: (endpointId: string) => api.post<import("@paperclipai/shared").SlackManagerAuthorization>(`/chat-endpoints/${endpointId}/slack/managed/authorize`, {}),
  provisionManagedSlack: (endpointId: string, input: SlackManagedProvisionInput) => api.post<SlackManagedResult>(`/chat-endpoints/${endpointId}/slack/managed/provision`, input),
  createSlackApp: (endpointId: string, input: SlackRegistrationInput) =>
    api.post<ChatEndpoint>(`/chat-endpoints/${endpointId}/slack/registration`, input),
  installSlackApp: (endpointId: string) =>
    api.post<SlackInstallAuthorization>(`/chat-endpoints/${endpointId}/slack/install`, {}),
  resumeSlackInstallation: (endpointId: string) =>
    api.post<ChatEndpoint>(`/chat-endpoints/${endpointId}/slack/resume`, {}),
  inspectPhoton: (endpointId: string, input: { projectId: string; projectSecret: string }) =>
    api.post<PhotonProjectInspection>(`/chat-endpoints/${endpointId}/photon/inspect`, input),
  refreshDiscordChannels: (endpointId: string) =>
    api.post<ChatEndpointResource[]>(
      `/chat-endpoints/${endpointId}/discord/channels/refresh`,
      {},
    ),
  syncDiscordAvatar: (endpointId: string) =>
    api.post<ChatEndpoint>(`/chat-endpoints/${endpointId}/discord/avatar`, {}),
  discordAvatarDownloadUrl: (endpointId: string) =>
    `/api/chat-endpoints/${endpointId}/discord/avatar.png`,
  generateSetupSecret: (endpointId: string) =>
    api.post<ChatEndpointSetupSecret>(
      `/chat-endpoints/${endpointId}/setup-secret`,
      {},
    ),
  test: (endpointId: string) =>
    api.post<ChatEndpoint>(`/chat-endpoints/${endpointId}/test`, {}),
  finishSlackSetup: (endpointId: string) => api.post<ChatEndpoint>(`/chat-endpoints/${endpointId}/finish`, {}),
  downloadMicrosoftTeamsAppPackage: async (
    endpointId: string,
  ): Promise<{ blob: Blob; filename: string }> => {
    const response = await fetch(
      `/api/chat-endpoints/${encodeURIComponent(endpointId)}/microsoft-teams/app-package`,
      {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/zip, application/json" },
      },
    );
    if (!response.ok) {
      let message = `Failed to download Teams app package (${response.status})`;
      try {
        const body = (await response.json()) as {
          error?: unknown;
          message?: unknown;
        };
        if (typeof body?.error === "string" && body.error.trim()) {
          message = body.error;
        } else if (typeof body?.message === "string" && body.message.trim()) {
          message = body.message;
        }
      } catch {
        // Retain generic HTTP status error when body is not JSON.
      }
      throw new Error(message);
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    const filename = match?.[1]?.trim() || "paperclip-teams-app.zip";
    return { blob: await response.blob(), filename };
  },
  setupTestStatus: (endpointId: string) => api.get<{ messageReceivedAt: string | null }>(`/chat-endpoints/${endpointId}/test-status`),
  requestIdentityAccess: (token: string) => api.post<{ status: "member" | "pending_approval" }>("/chat-identity-links/request-access", { token }),
  listResources: async (endpointId: string) =>
    rows(
      await api.get<ListResponse<ChatEndpointResource>>(
        `/chat-endpoints/${endpointId}/resources`,
      ),
    ),
  updateResources: (
    endpointId: string,
    resources: Array<{ id: string; enabled?: boolean; executionDefaults?: import("@paperclipai/shared").ChatExecutionDefaults | null }>,
  ) =>
    api.put<ChatEndpointResource[]>(`/chat-endpoints/${endpointId}/resources`, {
      resources,
    }),
  listPrincipals: async (endpointId: string) =>
    rows(
      await api.get<ListResponse<ChatIdentityLink>>(
        `/chat-endpoints/${endpointId}/principals`,
      ),
    ),
  createLinkIntent: (endpointId: string, principalId: string) =>
    api.post<{ confirmationUrl: string }>(
      `/chat-endpoints/${endpointId}/principals/${principalId}/link-intent`,
      {},
    ),
  revokeLink: (endpointId: string, principalId: string) =>
    api.delete<void>(
      `/chat-endpoints/${endpointId}/principals/${principalId}/link`,
    ),
  previewIdentityLink: (token: string) =>
    api.get<ChatIdentityLinkPreview>(
      `/chat-identity-links/preview?token=${encodeURIComponent(token)}`,
    ),
  confirmIdentityLink: (token: string) =>
    api.post<{ ok: true; endpointId: string }>("/chat-identity-links/confirm", {
      token,
    }),
  listConversations: async (endpointId: string) =>
    rows(
      await api.get<ListResponse<ChatConversation>>(
        `/chat-endpoints/${endpointId}/conversations`,
      ),
    ),
  listActivity: async (endpointId: string) =>
    rows(
      await api.get<ListResponse<ChatActivityItem>>(
        `/chat-endpoints/${endpointId}/activity`,
      ),
    ),
  listActivityPage: (endpointId: string, cursor?: string) =>
    api.get<{ items: ChatActivityItem[]; nextCursor: string | null }>(
      `/chat-endpoints/${endpointId}/activity?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  getIssueBinding: (issueId: string) =>
    api.get<ExternalChannelBindingSummary | null>(
      `/issues/${issueId}/chat-binding`,
    ),
  replayDelivery: (endpointId: string, deliveryId: string) =>
    api.post<void>(
      `/chat-endpoints/${endpointId}/deliveries/${deliveryId}/replay`,
      {},
    ),
  replayPublication: (endpointId: string, publicationId: string) =>
    api.post<void>(
      `/chat-endpoints/${endpointId}/publications/${publicationId}/replay`,
      {},
    ),
  resolvePublication: (
    endpointId: string,
    publicationId: string,
    action: "mark_delivered" | "retry_anyway" | "cancel",
    fileTransfer?: ChatFileTransferResolutionPrecondition,
  ) =>
    api.post<void>(
      `/chat-endpoints/${endpointId}/publications/${publicationId}/resolve`,
      {
        action,
        ...(fileTransfer
          ? {
              fileTransfer: {
                phase: fileTransfer.phase,
                version: fileTransfer.version,
              },
            }
          : {}),
      },
    ),
  resolveAction: (
    endpointId: string,
    actionId: string,
    action: "mark_delivered" | "retry_anyway" | "cancel",
  ) =>
    api.post<void>(
      `/chat-endpoints/${endpointId}/actions/${actionId}/resolve`,
      { action },
    ),
  getPublicationBatchStatus: (
    endpointId: string,
    conversationId: string,
    publicationId: string,
  ) =>
    api.get<ChatPublicationBatchStatus>(
      `/chat-endpoints/${endpointId}/conversations/${conversationId}/publications/${publicationId}/status`,
    ),
  publishComment: (
    endpointId: string,
    conversationId: string,
    commentId: string,
  ) =>
    api.post<ChatPublicationSummary>(
      `/chat-endpoints/${endpointId}/conversations/${conversationId}/publications`,
      { commentId },
    ),
  publishBoardMessage: (
    endpointId: string,
    conversationId: string,
    body: string,
    idempotencyKey: string,
    attachmentIds: string[] = [],
  ) =>
    api.post<ChatPublicationSummary>(
      `/chat-endpoints/${endpointId}/conversations/${conversationId}/publications`,
      {
        body,
        idempotencyKey,
        ...(attachmentIds.length ? { attachmentIds } : {}),
      },
    ),
};
