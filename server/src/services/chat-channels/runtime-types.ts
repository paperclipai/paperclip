import type { Message, Thread } from "chat";
import type { ChatSdkMessageCallbackEvent } from "../chat-sdk-runtime.js";
import type { Db, chatEndpoints } from "@paperclipai/db";
import type { ToolCredentialSecretRef, ChatEndpointSetupState, ChatEndpointCallbackSurfaces } from "@paperclipai/shared";
import type { ChatEndpointRuntime } from "../voice/voice-runtime.js";

export type EndpointRow = typeof chatEndpoints.$inferSelect;

export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type DbOrTransaction = Db | DbTransaction;

export type RuntimeContext = {
  credentialFingerprint: string;
  discordGatewayEventQueue?: Promise<void>;
  discordGatewaySequence?: number;
  discordGatewayOwned?: boolean;
  /** Cache identity only; durable command admission rechecks ownership. */
  discordCommandId?: string;
  endpointRuntime?: ChatEndpointRuntime;
  generation: number;
  localEpoch: number;
  version: string;
};

export type LifecycleRuntimeFence = Pick<
  RuntimeContext,
  "credentialFingerprint" | "generation"
>;

export type InboundRuntimeContext = LifecycleRuntimeFence &
  Pick<RuntimeContext, "discordGatewayOwned" | "endpointRuntime">;

export type EndpointRecord = {
  endpoint: EndpointRow;
  assignedAgentName: string;
  connectionName: string;
  applicationId: string;
  credentialSecretRefs: ToolCredentialSecretRef[];
};

export type SlackCallbackSurface = keyof ChatEndpointCallbackSurfaces;

export type SlackCallbackObservation = { url: string; observedAt: string };

export type InternalSetupState = ChatEndpointSetupState & {
  photonIntakeAfter?: string;
  photonExternalSubject?: string;
  runtimeGeneration?: number;
  /** SHA-256 hex digest of the verified Telegram webhook secret_token; never exposed in public APIs. */
  webhookSecretSha256?: string | null;
  /** Binds pre-install URL verification to the signing secret later configured. */
  slackVerificationSigningFingerprint?: string;

  slackCloudSubject?: string;
  slackCloudInstanceId?: string;
  slackCloudRetiredGeneration?: number;
  slackCloudIntent?: {
    version: 1;
    id: string;
    subject: string;
    instanceId: string;
    companyId: string;
    endpointId: string;
    publicId: string;
    connectionId: string;
    runtimeGeneration: number;
    active: boolean;
    teamId?: string;
    appId?: string;
    attempts: number;
    nextAttemptAt: string | null;
    failureCode?: string;
  };
  slackCloudForms?: import("./slack/cloud-forms.js").SlackFormBinding;
  slackCloudEvents?: {
    version: 1;
    bindingId: string;
    runtimeGeneration: number;
    teamId: string;
    appId: string;
  };
  slackCallbackSurfaces?: Partial<
    Record<SlackCallbackSurface, SlackCallbackObservation>
  >;
};

export type VerifiedProviderIdentity = {
  githubOwnerType?: "personal" | "organization";
  githubOwnerLogin?: string;
  providerAccountId?: string | null;
  providerAccountLabel?: string | null;
  botExternalId?: string | null;
  botUsername?: string | null;
  botLabel?: string | null;
  canReadAllGroupMessages?: boolean;
};

export type PreparedProviderInventory = {
  credentials: Record<string, string>;
  inventory: import("../chat-provider-inventory.js").ChatProviderInventoryResult | null;
  managementUrl?: string;
};

export type LiveInboundMessage = {
  endpoint: EndpointRow;
  message: Message;
  receiptReactionSupported: boolean;
  providerUrl: string | null;
  runtimeContext?: InboundRuntimeContext;
  thread: Thread;
  trigger: ChatSdkMessageCallbackEvent["trigger"];
};

export type DiscordGatewayOwnership = {
  companyId: string;
  context: RuntimeContext;
  endpointId: string;
  expiresAt: Date;
  leaseKey: "discord_gateway_runtime" | "photon_receiver_runtime" | "telegram_polling_runtime";
  renewTimer: ReturnType<typeof setInterval> | null;
  renewal: Promise<void> | null;
  stopPromise: Promise<void> | null;
  stopping: boolean;
  token: string;
};
