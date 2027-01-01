import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  ChatExecutionDefaults,
  ChatAdapterCapabilities,
  ChatConcurrencyPolicy,
  ChatDeliveryState,
  ChatDeploymentMode,
  ChatEndpointSetupState,
  ChatEndpointStatus,
  ChatEventKind,
  ChatIdentityLinkStatus,
  ChatPrincipalKind,
  ChatProvider,
  ChatPublicationState,
  ChatResourceAvailability,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issueComments } from "./issue_comments.js";
import { issues } from "./issues.js";
import { teams } from "./teams.js";
import { toolConnections } from "./tool_access.js";

export const chatEndpoints = pgTable(
  "chat_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").notNull(),
    provider: text("provider").$type<ChatProvider>().notNull(),
    publicId: text("public_id").notNull(),
    publicationMode: text("publication_mode").$type<"automatic" | "explicit">().notNull().default("automatic"),
    externalExecutionPolicy: text("external_execution_policy").$type<"restricted" | "agent">().notNull().default("restricted"),
    assignedAgentId: uuid("assigned_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    sponsorUserId: text("sponsor_user_id"),
    ownerTeamId: uuid("owner_team_id").references(() => teams.id, { onDelete: "set null" }),
    status: text("status")
      .$type<ChatEndpointStatus>()
      .notNull()
      .default("draft"),
    deploymentMode: text("deployment_mode")
      .$type<ChatDeploymentMode>()
      .notNull()
      .default("direct"),
    providerAccountId: text("provider_account_id"),
    providerAccountLabel: text("provider_account_label"),
    botExternalId: text("bot_external_id"),
    botUsername: text("bot_username"),
    botDisplayName: text("bot_display_name"),
    botAvatarUrl: text("bot_avatar_url"),
    communicationInstructions: text("communication_instructions").notNull().default(""),
    executionDefaults: jsonb("execution_defaults").$type<ChatExecutionDefaults>(),
    allowDirectMessages: boolean("allow_direct_messages")
      .notNull()
      .default(true),
    requireAtMention: boolean("require_at_mention").notNull().default(false),
    allowGroupChats: boolean("allow_group_chats").notNull().default(false),
    allowUnlinkedPeople: boolean("allow_unlinked_people")
      .notNull()
      .default(true),
    concurrencyPolicy: text("concurrency_policy")
      .$type<ChatConcurrencyPolicy>()
      .notNull()
      .default("queue"),
    capabilities: jsonb("capabilities")
      .$type<ChatAdapterCapabilities>()
      .notNull()
      .default({
        threads: false,
        directMessages: false,
        nativeStreaming: false,
        messageEdits: false,
        messageDeletes: false,
        reactions: false,
        files: false,
        cards: false,
        actions: false,
        modals: false,
        slashCommands: false,
        ephemeralMessages: false,
        proactiveDirectMessages: false,
      }),
    setup: jsonb("setup")
      .$type<ChatEndpointSetupState>()
      .notNull()
      .default({ step: "provider_setup" }),
    healthMessage: text("health_message"),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
    lastPublicationAt: timestamp("last_publication_at", { withTimezone: true }),
    lastError: text("last_error"),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("chat_endpoints_publication_mode_check", sql`${table.publicationMode} in ('automatic', 'explicit')`),
    check("chat_endpoints_execution_policy_check", sql`${table.externalExecutionPolicy} in ('restricted', 'agent')`),
    check("chat_endpoints_email_policy_check", sql`${table.provider} <> 'agentmail' or (${table.publicationMode} = 'explicit' and ${table.externalExecutionPolicy} = 'agent')`),
    check(
      "chat_endpoints_provider_check",
      sql`${table.provider} in ('slack', 'github', 'discord', 'microsoft-teams', 'telegram', 'speko', 'agentmail', 'imessage-photon')`,
    ),
    check(
      "chat_endpoints_status_check",
      sql`${table.status} in ('draft', 'verifying', 'active', 'paused', 'attention', 'revoked', 'archived')`,
    ),
    check(
      "chat_endpoints_deployment_check",
      sql`${table.deploymentMode} in ('direct', 'relay')`,
    ),
    check(
      "chat_endpoints_concurrency_check",
      sql`${table.concurrencyPolicy} in ('burst', 'queue', 'debounce', 'drop', 'concurrent')`,
    ),
    index("chat_endpoints_company_idx").on(table.companyId),
    index("chat_endpoints_company_owner_team_idx")
      .on(table.companyId, table.ownerTeamId)
      .concurrently(),
    index("chat_endpoints_agent_idx").on(
      table.companyId,
      table.assignedAgentId,
    ),
    index("chat_endpoints_status_idx").on(table.companyId, table.status),
    uniqueIndex("chat_endpoints_public_id_uq").on(table.publicId),
    uniqueIndex("chat_endpoints_agentmail_inbox_uq")
      .on(table.botExternalId)
      .where(sql`${table.provider} = 'agentmail' and ${table.status} != 'archived' and ${table.botExternalId} is not null`),
    uniqueIndex("chat_endpoints_connection_uq").on(table.connectionId),
    // A native provider identity can back only one live Paperclip endpoint.
    // Historical archived/revoked endpoints retain attribution without
    // preventing an operator from deliberately reusing the provider bot later.
    uniqueIndex("chat_endpoints_live_bot_external_uq")
      .on(table.provider, table.providerAccountId, table.botExternalId)
      .where(
        sql`${table.status} in ('verifying', 'active', 'paused', 'attention')
          and ${table.providerAccountId} is not null
          and ${table.botExternalId} is not null`,
      ),
    // One Discord application can be installed in many guilds, but it remains
    // one native bot identity. Excluding providerAccountId closes the race
    // where concurrent setup in two guilds could otherwise claim that bot for
    // two Paperclip agents after both application-level prechecks passed.
    uniqueIndex("chat_endpoints_photon_number_uq")
      .on(table.botExternalId)
      .where(sql`${table.provider} = 'imessage-photon' and ${table.status} <> 'archived' and ${table.botExternalId} is not null`),
    uniqueIndex("chat_endpoints_live_discord_bot_external_uq")
      .on(table.provider, table.botExternalId)
      .where(
        sql`${table.provider} = 'discord'
          and ${table.status} in ('verifying', 'active', 'paused', 'attention')
          and ${table.botExternalId} is not null`,
      ),
    // GitHub App and Microsoft Bot application ids are provider-global bot
    // identities. Their mutable owner/tenant coordinate is useful metadata,
    // but it cannot be part of the exclusivity key: an App transfer or a
    // multi-tenant service principal must never let one native bot represent
    // two Paperclip agents through two different webhook URLs.
    uniqueIndex("chat_endpoints_live_global_app_bot_external_uq")
      .on(table.provider, table.botExternalId)
      .where(
        sql`${table.provider} in ('github', 'microsoft-teams')
          and ${table.status} in ('verifying', 'active', 'paused', 'attention')
          and ${table.botExternalId} is not null`,
      ),
    // GitHub App verification does not expose the bot user's numeric id, so
    // retain an equivalent live-slot constraint on the provider-native name.
    uniqueIndex("chat_endpoints_live_bot_username_uq")
      .on(table.provider, table.providerAccountId, table.botUsername)
      .where(
        sql`${table.status} in ('verifying', 'active', 'paused', 'attention')
          and ${table.providerAccountId} is not null
          and ${table.botUsername} is not null`,
      ),
    unique("chat_endpoints_company_id_uq").on(table.companyId, table.id),
    foreignKey({
      columns: [table.companyId, table.assignedAgentId],
      foreignColumns: [agents.companyId, agents.id],
      name: "chat_endpoints_company_agent_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.connectionId],
      foreignColumns: [toolConnections.companyId, toolConnections.id],
      name: "chat_endpoints_company_connection_fk",
    }).onDelete("cascade"),
  ],
);
export const chatEndpointResources = pgTable(
  "chat_endpoint_resources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    type: text("type").notNull(),
    providerResourceId: text("provider_resource_id").notNull(),
    parentProviderResourceId: text("parent_provider_resource_id"),
    label: text("label").notNull(),
    detail: text("detail"),
    providerUrl: text("provider_url"),
    availability: text("availability")
      .$type<ChatResourceAvailability>()
      .notNull()
      .default("available"),
    enabled: boolean("enabled").notNull().default(false),
    executionDefaults: jsonb("execution_defaults").$type<ChatExecutionDefaults>(),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_endpoint_resources_availability_check",
      sql`${table.availability} in ('available', 'unavailable', 'removed')`,
    ),
    index("chat_endpoint_resources_endpoint_idx").on(
      table.companyId,
      table.endpointId,
    ),
    uniqueIndex("chat_endpoint_resources_external_uq").on(
      table.endpointId,
      table.type,
      table.providerResourceId,
    ),
    unique("chat_endpoint_resources_company_id_uq").on(
      table.companyId,
      table.id,
    ),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_endpoint_resources_company_endpoint_fk",
    }).onDelete("cascade"),
  ],
);

export const chatExternalPrincipals = pgTable(
  "chat_external_principals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").$type<ChatProvider>().notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    externalId: text("external_id").notNull(),
    kind: text("kind").$type<ChatPrincipalKind>().notNull().default("user"),
    displayName: text("display_name"),
    handle: text("handle"),
    avatarUrl: text("avatar_url"),
    isBot: boolean("is_bot").notNull().default(false),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_external_principals_provider_check",
      sql`${table.provider} in ('slack', 'github', 'discord', 'microsoft-teams', 'telegram', 'speko', 'agentmail', 'imessage-photon')`,
    ),
    check(
      "chat_external_principals_kind_check",
      sql`${table.kind} in ('user', 'bot', 'app', 'system')`,
    ),
    index("chat_external_principals_company_idx").on(table.companyId),
    uniqueIndex("chat_external_principals_external_uq").on(
      table.companyId,
      table.provider,
      table.providerAccountId,
      table.externalId,
    ),
    unique("chat_external_principals_company_id_uq").on(
      table.companyId,
      table.id,
    ),
  ],
);

export const chatIdentityLinks = pgTable(
  "chat_identity_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    principalId: uuid("principal_id").notNull(),
    paperclipUserId: text("paperclip_user_id"),
    status: text("status")
      .$type<ChatIdentityLinkStatus>()
      .notNull()
      .default("pending"),
    confirmationTokenHash: text("confirmation_token_hash"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_identity_links_status_check",
      sql`${table.status} in ('pending', 'linked', 'revoked', 'expired')`,
    ),
    index("chat_identity_links_user_idx").on(
      table.companyId,
      table.paperclipUserId,
    ),
    uniqueIndex("chat_identity_links_endpoint_principal_uq").on(
      table.endpointId,
      table.principalId,
    ),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_identity_links_company_endpoint_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.companyId, table.principalId],
      foreignColumns: [
        chatExternalPrincipals.companyId,
        chatExternalPrincipals.id,
      ],
      name: "chat_identity_links_company_principal_fk",
    }).onDelete("cascade"),
  ],
);

export const chatConversations = pgTable(
  "chat_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    resourceId: uuid("resource_id").references(() => chatEndpointResources.id, {
      onDelete: "set null",
    }),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "restrict" }),
    externalConversationId: text("external_conversation_id").notNull(),
    externalThreadId: text("external_thread_id").notNull().default(""),
    // Providers with linear conversations (DMs, Telegram groups, Teams group
    // chats) reuse one native thread id. A generation preserves the native id
    // used for replies while allowing completed Paperclip tasks to roll over.
    sessionGeneration: integer("session_generation").notNull().default(1),
    externalLabel: text("external_label").notNull(),
    providerUrl: text("provider_url"),
    isDirectMessage: boolean("is_direct_message").notNull().default(false),
    // Immutable initial task context, never refreshed from endpoint settings.
    communicationGuidance: text("communication_guidance"),
    state: text("state").notNull().default("active"),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_conversations_state_check",
      sql`${table.state} in ('active', 'waiting', 'completed', 'unavailable', 'endpoint_removed')`,
    ),
    index("chat_conversations_issue_idx").on(table.companyId, table.issueId),
    index("chat_conversations_company_active_issue_idx")
      .on(table.companyId, table.issueId, table.endpointId, table.state)
      .where(sql`${table.state} IN ('active', 'waiting')`)
      .concurrently(),
    index("chat_conversations_company_waiting_endpoint_issue_idx")
      .on(table.companyId, table.endpointId, table.issueId)
      .where(sql`${table.state} = 'waiting'`)
      .concurrently(),
    uniqueIndex("chat_conversations_thread_uq").on(
      table.endpointId,
      table.externalConversationId,
      table.externalThreadId,
      table.sessionGeneration,
    ),
    unique("chat_conversations_company_id_uq").on(table.companyId, table.id),
    foreignKey({
      columns: [table.companyId, table.issueId],
      foreignColumns: [issues.companyId, issues.id],
      name: "chat_conversations_company_issue_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_conversations_company_endpoint_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.companyId, table.resourceId],
      foreignColumns: [
        chatEndpointResources.companyId,
        chatEndpointResources.id,
      ],
      name: "chat_conversations_company_resource_fk",
    }),
  ],
);

export const chatDeliveries = pgTable(
  "chat_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    conversationId: uuid("conversation_id").references(
      () => chatConversations.id,
      {
        onDelete: "set null",
      },
    ),
    principalId: uuid("principal_id").references(
      () => chatExternalPrincipals.id,
      {
        onDelete: "set null",
      },
    ),
    providerEventId: text("provider_event_id").notNull(),
    deduplicationKey: text("deduplication_key").notNull(),
    eventKind: text("event_kind").$type<ChatEventKind>().notNull(),
    normalizedEvent: jsonb("normalized_event")
      .$type<Record<string, unknown>>()
      .notNull(),
    state: text("state")
      .$type<ChatDeliveryState>()
      .notNull()
      .default("received"),
    attempts: integer("attempts").notNull().default(0),
    redactedError: text("redacted_error"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_deliveries_state_check",
      sql`${table.state} in ('received', 'filtered', 'processing', 'processed', 'retry', 'failed')`,
    ),
    index("chat_deliveries_work_idx").on(table.state, table.nextAttemptAt),
    // Per-endpoint open delivery work (conversation queue, email worker, global open sweep).
    index("chat_deliveries_open_endpoint_idx")
      .on(
        table.endpointId,
        sql`(${table.normalizedEvent}->'conversation'->>'externalThreadId')`,
        table.state,
        table.nextAttemptAt,
      )
      .where(sql`${table.state} in ('received', 'retry', 'processing')`)
      .concurrently(),
    // Lifecycle edit/delete/restore lookups by endpoint and target provider event id.
    index("chat_deliveries_lifecycle_target_idx")
      .on(
        table.endpointId,
        sql`(${table.normalizedEvent}->'message'->>'targetProviderEventId')`,
      )
      .where(
        sql`${table.eventKind} in ('message_updated', 'message_deleted', 'message_restored')`,
      )
      .concurrently(),
    // Lifecycle edit/delete/restore lookups by conversation and provider message id
    // (avoids scanning every delivery in a conversation during attachment reuse checks).
    index("chat_deliveries_lifecycle_provider_message_idx")
      .on(
        table.companyId,
        table.endpointId,
        table.conversationId,
        sql`(${table.normalizedEvent}->'message'->>'providerMessageId')`,
      )
      .where(
        sql`${table.state} = 'processed' and ${table.eventKind} in ('message_updated', 'message_deleted', 'message_restored')`,
      )
      .concurrently(),
    // Conversation-scoped delivery chronology lookups (run preparation, stop cutoffs, reviews).
    index("chat_deliveries_company_conversation_created_idx")
      .on(table.companyId, table.conversationId, table.createdAt, table.id)
      .where(sql`${table.conversationId} is not null`)
      .concurrently(),
    unique("chat_deliveries_company_id_uq").on(table.companyId, table.id),
    uniqueIndex("chat_deliveries_event_uq").on(
      table.endpointId,
      table.providerEventId,
    ),
    uniqueIndex("chat_deliveries_dedupe_uq").on(
      table.endpointId,
      table.deduplicationKey,
    ),
    // Review checks find their delivery by the GitHub webhook delivery id.
    index("chat_deliveries_github_automatic_delivery_idx")
      .on(table.endpointId, sql`(${table.normalizedEvent}->'githubAutomatic'->'context'->>'deliveryId')`)
      .where(sql`(${table.normalizedEvent}->'githubAutomatic'->'context'->>'deliveryId') is not null`)
      .concurrently(),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_deliveries_company_endpoint_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.companyId, table.conversationId],
      foreignColumns: [chatConversations.companyId, chatConversations.id],
      name: "chat_deliveries_company_conversation_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.principalId],
      foreignColumns: [
        chatExternalPrincipals.companyId,
        chatExternalPrincipals.id,
      ],
      name: "chat_deliveries_company_principal_fk",
    }),
  ],
);

export const chatPublications = pgTable(
  "chat_publications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "restrict" }),
    commentId: uuid("comment_id").references(() => issueComments.id, {
      onDelete: "set null",
    }),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<SafeChatPublicationPayload>().notNull(),
    state: text("state")
      .$type<ChatPublicationState>()
      .notNull()
      .default("pending"),
    providerMessageId: text("provider_message_id"),
    providerUrl: text("provider_url"),
    attempts: integer("attempts").notNull().default(0),
    redactedError: text("redacted_error"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_publications_state_check",
      sql`${table.state} in ('pending', 'streaming', 'published', 'retry', 'delivery_unknown', 'failed', 'cancelled', 'awaiting_consent')`,
    ),
    uniqueIndex("chat_publications_company_id_uq").on(
      table.companyId,
      table.id,
    ),
    foreignKey({
      columns: [table.companyId, table.issueId],
      foreignColumns: [issues.companyId, issues.id],
      name: "chat_publications_company_issue_fk",
    }),
    // Retain the single-column SET NULL action above. The additional tenant
    // key uses NO ACTION so deletion clears only comment_id, never company_id.
    foreignKey({
      columns: [table.companyId, table.commentId],
      foreignColumns: [issueComments.companyId, issueComments.id],
      name: "chat_publications_company_comment_fk",
    }),
    index("chat_publications_work_idx").on(table.state, table.nextAttemptAt),
    index("chat_publications_company_conversation_created_idx")
      .on(table.companyId, table.conversationId, table.createdAt)
      .concurrently(),
    index("chat_publications_company_conversation_open_idx")
      .on(table.companyId, table.conversationId, table.createdAt)
      .where(
        sql`${table.state} IN ('pending', 'streaming', 'retry', 'delivery_unknown', 'failed', 'awaiting_consent')`,
      )
      .concurrently(),
    index("chat_publications_company_issue_created_idx")
      .on(table.companyId, table.issueId, table.createdAt)
      .concurrently(),
    index("chat_publications_comment_destination_idx").on(table.companyId, table.commentId, table.endpointId, table.conversationId)
      .where(sql`${table.commentId} is not null`),
    uniqueIndex("chat_publications_idempotency_uq").on(
      table.companyId,
      table.idempotencyKey,
    ),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_publications_company_endpoint_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.companyId, table.conversationId],
      foreignColumns: [chatConversations.companyId, chatConversations.id],
      name: "chat_publications_company_conversation_fk",
    }).onDelete("cascade"),
  ],
);

export const chatMessageLinks = pgTable(
  "chat_message_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    deliveryId: uuid("delivery_id").references(() => chatDeliveries.id, {
      onDelete: "set null",
    }),
    publicationId: uuid("publication_id").references(
      () => chatPublications.id,
      { onDelete: "set null" },
    ),
    commentId: uuid("comment_id").references(() => issueComments.id, {
      onDelete: "set null",
    }),
    providerMessageId: text("provider_message_id").notNull(),
    direction: text("direction").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_message_links_direction_check",
      sql`${table.direction} in ('inbound', 'outbound')`,
    ),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_message_links_company_endpoint_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.companyId, table.deliveryId],
      foreignColumns: [chatDeliveries.companyId, chatDeliveries.id],
      name: "chat_message_links_company_delivery_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.publicationId],
      foreignColumns: [chatPublications.companyId, chatPublications.id],
      name: "chat_message_links_company_publication_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.commentId],
      foreignColumns: [issueComments.companyId, issueComments.id],
      name: "chat_message_links_company_comment_fk",
    }),
    uniqueIndex("chat_message_links_provider_message_uq").on(
      table.endpointId,
      table.conversationId,
      table.providerMessageId,
    ),
    // Source-comment and delivery lookups (GitHub review waits and checks).
    // These also serve the comment and delivery `on delete set null` actions.
    index("chat_message_links_company_comment_idx")
      .on(table.companyId, table.commentId)
      .where(sql`${table.commentId} is not null`)
      .concurrently(),
    index("chat_message_links_delivery_idx")
      .on(table.deliveryId)
      .where(sql`${table.deliveryId} is not null`)
      .concurrently(),
    index("chat_message_links_company_conversation_direction_idx")
      .on(table.companyId, table.conversationId, table.direction, table.commentId)
      .concurrently(),
    index("chat_message_links_company_publication_idx")
      .on(table.companyId, table.publicationId)
      .where(sql`${table.publicationId} is not null`)
      .concurrently(),
    foreignKey({
      columns: [table.companyId, table.conversationId],
      foreignColumns: [chatConversations.companyId, chatConversations.id],
      name: "chat_message_links_company_conversation_fk",
    }).onDelete("cascade"),
  ],
);

export const chatActions = pgTable(
  "chat_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    deliveryId: uuid("delivery_id").references(() => chatDeliveries.id, {
      onDelete: "set null",
    }),
    conversationId: uuid("conversation_id"),
    principalId: uuid("principal_id"),
    kind: text("kind").notNull(),
    providerActionId: text("provider_action_id").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    status: text("status").notNull().default("received"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("chat_actions_continuation_work_idx")
      .on(table.companyId, table.id)
      .where(sql`${table.kind} = 'interaction_wakeup' AND ${table.status} IN ('issued', 'processing')`),
    index("chat_actions_inbound_wakeup_work_idx")
      .on(table.deliveryId, table.companyId, table.endpointId)
      .where(
        sql`${table.kind} = 'inbound_wakeup' AND ${table.deliveryId} IS NOT NULL AND ${table.status} IN ('issued', 'processing')`,
      )
      .concurrently(),
    index("chat_actions_confirmation_recovery_idx")
      .on(table.companyId, table.id)
      .where(sql`${table.kind} = 'confirmation_response' AND ${table.status} = 'processing'`),
    uniqueIndex("chat_actions_provider_action_uq").on(
      table.endpointId,
      table.providerActionId,
    ),
    // Chat-admission checks read an issue's inbound input and its failed-run
    // retries by company and payload issue id.
    index("chat_actions_company_issue_kind_idx")
      .on(table.companyId, sql`(${table.payload}->>'issueId')`, table.kind, table.status)
      .where(sql`${table.kind} IN ('inbound_wakeup', 'failed_run_retry')`)
      .concurrently(),
    // Global inbound wake-notice sweeps iterate settled inbound_wakeup actions
    // in (created_at, id) keyset order without overlapping chat_actions_pending_work_idx.
    index("chat_actions_wake_notice_created_idx")
      .on(table.createdAt, table.id)
      .where(sql`${table.kind} = 'inbound_wakeup' AND ${table.status} IN ('processed', 'failed')`)
      .concurrently(),
    // Board-reply receipt lookups and Slack publication authorization filter by
    // company, kind = 'slack_board_message', and payload commentId.
    index("chat_actions_slack_board_comment_idx")
      .on(table.companyId, sql`(${table.payload}->>'commentId')`, table.createdAt)
      .where(sql`${table.kind} = 'slack_board_message' AND (${table.payload}->>'commentId') IS NOT NULL`)
      .concurrently(),
    // Slack idle-incoming proof scans form lifecycle actions per endpoint in id order.
    index("chat_actions_slack_form_endpoint_id_idx")
      .on(table.endpointId, table.id)
      .where(
        sql`${table.kind} IN ('slack_form_owner', 'slack_form_grant', 'slack_form_session', 'question_form_open', 'question_form_submit')`,
      )
      .concurrently(),
    index("chat_actions_github_stale_head_idx").on(table.companyId, table.endpointId,
      sql`(${table.payload}->'event'->>'deliveryId')`).where(sql`${table.kind} = 'github_review_check'
        and ${table.status} = 'cancelled' and ${table.result}->>'code' = 'stale_head'`),
    index("chat_actions_github_check_work_idx").on(table.id).where(sql`${table.kind} = 'github_review_check'
      and (${table.status} = 'received' or (${table.status} = 'failed' and ${table.result}->>'retryable' = 'true'))`),
    index("chat_actions_github_check_company_work_idx")
      .on(table.companyId, table.id)
      .where(sql`${table.kind} = 'github_review_check' and (${table.status} = 'received' or (${table.status} = 'failed' and ${table.result}->>'retryable' = 'true'))`)
      .concurrently(),
    index("chat_actions_github_task_publications_idx")
      .on(table.companyId, table.endpointId, sql`(${table.payload}->'session'->>'issueId')`, table.updatedAt)
      .where(sql`${table.kind} = 'github_review_publication' and ${table.status} = 'processed'`)
      .concurrently(),
    index("chat_actions_github_run_publications_idx")
      .on(
        table.companyId,
        table.endpointId,
        sql`(${table.payload}->'session'->>'issueId')`,
        sql`(${table.payload}->'session'->>'runId')`,
      )
      .where(sql`${table.kind} = 'github_review_publication'`)
      .concurrently(),
    index("chat_actions_pending_work_idx")
      .on(table.kind, table.createdAt, table.id)
      .where(
        sql`${table.status} IN ('received', 'processing', 'queued', 'provider_confirmed', 'admitting', 'resolving', 'validating', 'dispatching') OR (${table.kind} = 'failed_run_retry' AND ${table.status} IN ('issued', 'processing')) OR (${table.status} = 'failed' AND ${table.result}->>'retryable' = 'true')`,
      )
      .concurrently(),
    index("chat_actions_github_terminal_work_idx").on(table.id).where(sql`${table.kind} = 'github_response_comment'
      and ${table.status} = 'processed' and ${table.deliveryId} is not null
      and coalesce(${table.result}->>'final', 'false') <> 'true'`),
    index("chat_actions_github_terminal_company_work_idx")
      .on(table.companyId, table.conversationId, table.id)
      .where(sql`${table.kind} = 'github_response_comment' and ${table.status} = 'processed' and ${table.deliveryId} is not null and coalesce(${table.result}->>'final', 'false') <> 'true'`)
      .concurrently(),
    index("chat_actions_github_ack_work_idx").on(table.id).where(sql`${table.kind} = 'github_response_comment'
      and ${table.deliveryId} is not null and coalesce(${table.result}->>'final', 'false') <> 'true'
      and (${table.status} = 'received' or (${table.status} = 'failed' and ${table.result}->>'retryable' = 'true'))`),
    index("chat_actions_github_ack_company_work_idx")
      .on(table.companyId, table.conversationId, table.id)
      .where(sql`${table.kind} = 'github_response_comment' and ${table.deliveryId} is not null and coalesce(${table.result}->>'final', 'false') <> 'true' and (${table.status} = 'received' or (${table.status} = 'failed' and ${table.result}->>'retryable' = 'true'))`)
      .concurrently(),
    index("chat_actions_failed_run_retry_created_idx")
      .on(table.companyId, table.createdAt, table.id)
      .where(sql`${table.kind} = 'failed_run_retry'`)
      .concurrently(),
    index("chat_actions_delivery_id_idx")
      .on(table.deliveryId)
      .where(sql`${table.deliveryId} IS NOT NULL`)
      .concurrently(),
    index("chat_actions_processed_interaction_idx")
      .on(table.companyId, table.kind, table.status)
      .where(sql`${table.status} = 'processed' AND ${table.kind} IN ('question_answer', 'question_form_submit', 'confirmation_response')`)
      .concurrently(),
    foreignKey({
      columns: [table.companyId, table.deliveryId],
      foreignColumns: [chatDeliveries.companyId, chatDeliveries.id],
      name: "chat_actions_company_delivery_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.conversationId],
      foreignColumns: [chatConversations.companyId, chatConversations.id],
      name: "chat_actions_company_conversation_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.principalId],
      foreignColumns: [
        chatExternalPrincipals.companyId,
        chatExternalPrincipals.id,
      ],
      name: "chat_actions_company_principal_fk",
    }),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_actions_company_endpoint_fk",
    }).onDelete("cascade"),
  ],
);

export const chatAgentRoutes = pgTable(
  "chat_agent_routes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    sourceEndpointId: uuid("source_endpoint_id").notNull(),
    destinationEndpointId: uuid("destination_endpoint_id").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    triggerMode: text("trigger_mode").notNull().default("explicit_mention"),
    maxHops: integer("max_hops").notNull().default(1),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "chat_agent_routes_hops_check",
      sql`${table.maxHops} between 1 and 8`,
    ),
    uniqueIndex("chat_agent_routes_pair_uq").on(
      table.sourceEndpointId,
      table.destinationEndpointId,
    ),
    foreignKey({
      columns: [table.companyId, table.sourceEndpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_agent_routes_company_source_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.companyId, table.destinationEndpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_agent_routes_company_destination_fk",
    }).onDelete("cascade"),
  ],
);

export const chatEndpointLeases = pgTable(
  "chat_endpoint_leases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    leaseKey: text("lease_key").notNull(),
    token: text("token").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_endpoint_leases_active_uq").on(
      table.endpointId,
      table.leaseKey,
    ),
    index("chat_endpoint_leases_expiry_idx").on(table.expiresAt),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_endpoint_leases_company_endpoint_fk",
    }).onDelete("cascade"),
  ],
);

export const chatSdkState = pgTable(
  "chat_sdk_state",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id").notNull(),
    stateKey: text("state_key").notNull(),
    version: integer("version").notNull().default(1),
    value: jsonb("value").$type<unknown>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_sdk_state_key_uq").on(table.endpointId, table.stateKey),
    index("chat_sdk_state_expiry_idx").on(table.expiresAt),
    foreignKey({
      columns: [table.companyId, table.endpointId],
      foreignColumns: [chatEndpoints.companyId, chatEndpoints.id],
      name: "chat_sdk_state_company_endpoint_fk",
    }).onDelete("cascade"),
  ],
);
