import { createHash, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Author, Message, Thread } from "chat";
import {
  chatActions,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  type Db,
} from "@paperclipai/db";
import { conflict } from "../../../errors.js";
import { logActivity } from "../../activity-log.js";
import type {
  ChatSdkEndpointRuntime,
  ChatSdkMessageCallbackEvent,
} from "../../chat-sdk-runtime.js";
import { isIgnorableAuthor } from "../inbound/surfaces.js";
import type { createProviderEffects, ProviderEffectTarget } from "../provider-effects.js";
import type {
  DbOrTransaction,
  DbTransaction,
  EndpointRow,
  InboundRuntimeContext,
  LifecycleRuntimeFence,
  RuntimeContext,
} from "../runtime-types.js";
import { createTeamsDestinationAdmission } from "./destination-admission.js";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionedNamesFromRaw(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const entities = (raw as { entities?: unknown }).entities;
  if (!Array.isArray(entities)) return [];
  const names: string[] = [];
  for (const entity of entities) {
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) continue;
    const record = entity as {
      type?: unknown;
      mentioned?: { name?: unknown } | null;
      text?: unknown;
    };
    if (record.type !== "mention") continue;
    if (typeof record.mentioned?.name === "string" && record.mentioned.name.trim()) {
      names.push(record.mentioned.name.trim());
    }
    if (typeof record.text === "string") {
      const stripped = record.text
        .replace(/^<at\b[^>]*>/i, "")
        .replace(/<\/at>$/i, "")
        .trim();
      if (stripped) names.push(stripped);
    }
  }
  return names;
}

function stripLeadingTeamsMentions(
  value: string,
  mentionNames: readonly string[],
  allowSingleTokenFallback: boolean,
): { text: string; strippedMention: boolean } {
  let current = value.trim();
  let strippedMention = false;

  const atTagMatch = /^(?:<at\b[^>]*>[\s\S]*?<\/at>[\s,:-]*)+/i.exec(current);
  if (atTagMatch) {
    current = current.slice(atTagMatch[0].length).trim();
    strippedMention = true;
  }

  const sortedNames = [...new Set(mentionNames.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  for (const name of sortedNames) {
    const pattern = new RegExp(`^@?${escapeRegExp(name)}(?:[\\s,:-]+|$)`, "i");
    if (pattern.test(current)) {
      current = current.replace(pattern, "").trim();
      strippedMention = true;
      break;
    }
  }

  if (!strippedMention && allowSingleTokenFallback && /^@[^\s]+\s+/.test(current)) {
    current = current.replace(/^@[^\s]+\s+/, "").trim();
    strippedMention = true;
  }

  return { text: current, strippedMention };
}

export function isMicrosoftTeamsConnectCommand(input: {
  message: Pick<Message, "author" | "isMention" | "raw" | "text">;
  thread: Pick<Thread, "isDM">;
  trigger: ChatSdkMessageCallbackEvent["trigger"];
  botDisplayName?: string | null;
  assignedAgentName?: string | null;
}): boolean {
  if (isIgnorableAuthor(input.message.author)) return false;

  const addressed =
    input.trigger === "mention" || input.message.isMention === true;
  const mentionNames = [
    ...mentionedNamesFromRaw(input.message.raw),
    ...(input.botDisplayName ? [input.botDisplayName.trim()] : []),
    ...(input.assignedAgentName ? [input.assignedAgentName.trim()] : []),
  ];

  const candidates: Array<{ text: string; hadMention: boolean }> = [];
  const parsedStripped = stripLeadingTeamsMentions(
    input.message.text ?? "",
    mentionNames,
    addressed,
  );
  candidates.push({
    text: parsedStripped.text,
    hadMention: addressed || parsedStripped.strippedMention,
  });

  if (
    input.message.raw &&
    typeof input.message.raw === "object" &&
    !Array.isArray(input.message.raw) &&
    typeof (input.message.raw as { text?: unknown }).text === "string"
  ) {
    const rawStripped = stripLeadingTeamsMentions(
      (input.message.raw as { text: string }).text,
      mentionNames,
      addressed,
    );
    candidates.push({
      text: rawStripped.text,
      hadMention: addressed || rawStripped.strippedMention,
    });
  }

  for (const candidate of candidates) {
    if (/^\/connect$/i.test(candidate.text)) {
      return true;
    }
  }
  return false;
}

type MicrosoftTeamsCommandsOptions = {
  stageProviderEffect: ReturnType<typeof createProviderEffects>["stageProviderEffect"];
  scheduleProviderEffect: (actionId: string, liveTarget?: ProviderEffectTarget) => void;
  ensurePrincipal: (
    endpoint: EndpointRow,
    author: Author,
    raw?: unknown,
  ) => Promise<{
    principal: typeof chatExternalPrincipals.$inferSelect;
    userId: string | null;
    linkedDenied: boolean;
  }>;
  ensureResource: (
    endpoint: EndpointRow,
    thread: Thread,
    enableForSetup: boolean,
    database?: DbOrTransaction,
  ) => Promise<typeof chatEndpointResources.$inferSelect>;
  runtimeCallbackEndpoint: (
    tx: DbTransaction,
    endpointId: string,
    context: LifecycleRuntimeFence,
    statuses: EndpointRow["status"][],
  ) => Promise<EndpointRow | null>;
  recordCurrentMicrosoftTeamsRoute: (
    endpoint: EndpointRow,
    context: InboundRuntimeContext | undefined,
    threadId: string,
    raw: unknown,
    recordAcceptedActivity?: boolean,
  ) => Promise<void>;
  getPublicBaseUrl: () => string | null;
};

export function createMicrosoftTeamsCommands(
  db: Db,
  options: MicrosoftTeamsCommandsOptions,
) {
  const {
    stageProviderEffect,
    scheduleProviderEffect,
    ensurePrincipal,
    ensureResource,
    runtimeCallbackEndpoint,
    recordCurrentMicrosoftTeamsRoute,
    getPublicBaseUrl,
  } = options;
  const { admitTeamsDestination } = createTeamsDestinationAdmission({
    ensureResource,
  });

  async function stampMicrosoftTeamsWebhookVerified(
    endpointId: string,
    database: DbOrTransaction = db,
  ) {
    const verifiedAt = new Date();
    const verifiedPatch = JSON.stringify({
      webhookVerifiedAt: verifiedAt.toISOString(),
    });
    const query = database
      .update(chatEndpoints)
      .set({
        setup: sql`${chatEndpoints.setup} || ${verifiedPatch}::jsonb`,
        updatedAt: verifiedAt,
      })
      .where(
        and(
          eq(chatEndpoints.id, endpointId),
          sql`${chatEndpoints.setup}->>'webhookVerifiedAt' is null`,
        ),
      );
    if (database === db) {
      await query.catch(() => undefined);
      return;
    }
    await query;
  }

  async function recordAuthenticatedMicrosoftTeamsWebhook(input: {
    endpoint: Pick<EndpointRow, "id" | "setup">;
    payload: unknown;
    endpointRuntime: Pick<ChatSdkEndpointRuntime, "acceptsProviderScope">;
  }) {
    if (
      input.payload !== null &&
      input.endpointRuntime.acceptsProviderScope(input.payload) &&
      !input.endpoint.setup.webhookVerifiedAt
    ) {
      await stampMicrosoftTeamsWebhookVerified(input.endpoint.id);
    }
  }

  async function handleAuthenticatedMicrosoftTeamsSdkMessage(input: {
    record: {
      endpoint: EndpointRow;
      assignedAgentName?: string | null;
    } | null;
    event: ChatSdkMessageCallbackEvent;
    runtimeContext: RuntimeContext;
  }): Promise<boolean> {
    const { record, event, runtimeContext } = input;
    if (
      !record ||
      (runtimeContext.endpointRuntime &&
        !runtimeContext.endpointRuntime.acceptsProviderScope(event.message.raw))
    ) {
      return false;
    }
    if (!record.endpoint.setup.webhookVerifiedAt) {
      await stampMicrosoftTeamsWebhookVerified(record.endpoint.id);
    }
    return tryHandleMicrosoftTeamsConnectCommand({
      endpoint: record.endpoint,
      assignedAgentName: record.assignedAgentName,
      event,
      runtimeContext,
    });
  }

  async function tryHandleMicrosoftTeamsConnectCommand(input: {
    endpoint: EndpointRow;
    assignedAgentName?: string | null;
    event: ChatSdkMessageCallbackEvent;
    runtimeContext: RuntimeContext;
  }): Promise<boolean> {
    const { endpoint, assignedAgentName, event, runtimeContext } = input;
    if (
      !isMicrosoftTeamsConnectCommand({
        message: event.message,
        thread: event.thread,
        trigger: event.trigger,
        botDisplayName: endpoint.botDisplayName,
        assignedAgentName,
      })
    ) {
      return false;
    }

    const addressed =
      event.trigger === "mention" || event.message.isMention === true;
    const destinationAllowed = await db.transaction(async (tx) => {
      const currentEndpoint = await runtimeCallbackEndpoint(
        tx,
        event.endpointId,
        runtimeContext,
        ["verifying", "active"],
      );
      if (!currentEndpoint) {
        throw conflict(
          "This Microsoft Teams connection changed; send /connect again",
        );
      }
      if (!currentEndpoint.setup.webhookVerifiedAt) {
        await stampMicrosoftTeamsWebhookVerified(currentEndpoint.id, tx);
      }
      if (event.thread.isDM) {
        return (
          currentEndpoint.status === "verifying" ||
          currentEndpoint.allowDirectMessages
        );
      }
      const { destinationAccepting } = await admitTeamsDestination(
        {
          endpoint,
          currentEndpoint,
          thread: event.thread,
          message: event.message,
          addressed,
        },
        tx,
      );
      return destinationAccepting;
    });
    if (!destinationAllowed) {
      return true;
    }

    await recordCurrentMicrosoftTeamsRoute(
      endpoint,
      runtimeContext,
      event.thread.id,
      event.message.raw,
    );

    const principal = await ensurePrincipal(
      endpoint,
      event.message.author,
      event.message.raw,
    );
    if (principal.principal.kind !== "user" || principal.principal.isBot) {
      return true;
    }

    const providerCommandId =
      event.message.id?.trim() ||
      createHash("sha256")
        .update(
          JSON.stringify({
            threadId: event.thread.id,
            text: event.message.text,
            raw: event.message.raw,
            userId: event.message.author.userId,
          }),
        )
        .digest("hex");

    const effect = await db.transaction(async (tx) => {
      const currentEndpoint = await runtimeCallbackEndpoint(
        tx,
        event.endpointId,
        runtimeContext,
        ["verifying", "active"],
      );
      if (!currentEndpoint) {
        throw conflict(
          "This Microsoft Teams connection changed; send /connect again",
        );
      }

      if (!currentEndpoint.setup.webhookVerifiedAt) {
        await stampMicrosoftTeamsWebhookVerified(currentEndpoint.id, tx);
      }

      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`chat-identity:${endpoint.companyId}:${principal.principal.id}`}, 0))`,
      );

      const inserted = await tx
        .insert(chatActions)
        .values({
          companyId: endpoint.companyId,
          endpointId: event.endpointId,
          principalId: principal.principal.id,
          kind: "teams_connect",
          providerActionId: `teams_connect:${providerCommandId}`,
          payload: {
            version: 1,
            threadId: event.thread.id,
            userId: event.message.author.userId,
            externalId: principal.principal.externalId,
            isDM: event.thread.isDM,
          },
          status: "processed",
          result: { code: "teams_identity_discovered" },
        })
        .onConflictDoNothing()
        .returning({ id: chatActions.id });
      if (!inserted.length) return null;

      const currentLink = await tx
        .select()
        .from(chatIdentityLinks)
        .where(
          and(
            eq(chatIdentityLinks.endpointId, event.endpointId),
            eq(chatIdentityLinks.principalId, principal.principal.id),
          ),
        )
        .then((rows) => rows[0]);

      let notice =
        "Your Microsoft Teams account is already connected to Paperclip. You can message the agent here.";
      if (currentLink?.status !== "linked") {
        const hasReusablePendingToken =
          !event.thread.isDM &&
          currentLink?.status === "pending" &&
          typeof currentLink.confirmationTokenHash === "string" &&
          currentLink.confirmationTokenHash.length > 0 &&
          currentLink.expiresAt instanceof Date &&
          currentLink.expiresAt.getTime() > Date.now();
        const token = hasReusablePendingToken
          ? null
          : randomBytes(32).toString("base64url");
        const tokenHash = hasReusablePendingToken
          ? currentLink.confirmationTokenHash!
          : createHash("sha256").update(token!).digest("hex");
        const expiresAt = hasReusablePendingToken
          ? currentLink.expiresAt!
          : new Date(Date.now() + 15 * 60 * 1000);

        if (!hasReusablePendingToken) {
          await tx
            .insert(chatIdentityLinks)
            .values({
              companyId: endpoint.companyId,
              endpointId: event.endpointId,
              principalId: principal.principal.id,
              status: "pending",
              confirmationTokenHash: tokenHash,
              expiresAt,
            })
            .onConflictDoUpdate({
              target: [
                chatIdentityLinks.endpointId,
                chatIdentityLinks.principalId,
              ],
              set: {
                paperclipUserId: null,
                status: "pending",
                confirmationTokenHash: tokenHash,
                expiresAt,
                confirmedAt: null,
                revokedAt: null,
                updatedAt: new Date(),
              },
            });
        }

        await tx
          .update(chatActions)
          .set({
            payload: {
              version: 1,
              threadId: event.thread.id,
              userId: event.message.author.userId,
              externalId: principal.principal.externalId,
              isDM: event.thread.isDM,
              identityLinkHash: tokenHash,
            },
          })
          .where(eq(chatActions.id, inserted[0]!.id));

        if (!event.thread.isDM) {
          // Never expose a personal confirmation token in a shared channel or group chat.
          notice =
            "To keep your personal confirmation link private, open a direct message with this bot and send /connect, or confirm your account in the Paperclip setup wizard. No agent work has started.";
        } else {
          const publicBaseUrl = getPublicBaseUrl();
          notice =
            publicBaseUrl && token
              ? `Connect your Paperclip account: ${publicBaseUrl}/chat-identity/confirm?token=${encodeURIComponent(token)}\n\nSign in and confirm this Microsoft Teams identity. This private link expires in 15 minutes and works once. You can also confirm in the Paperclip setup wizard. No agent work has started.`
              : "Return to the Paperclip setup wizard to confirm your Microsoft Teams account. No agent work has started.";
        }
      }

      await logActivity(tx as unknown as Db, {
        companyId: endpoint.companyId,
        actorType: "system",
        actorId: `chat:${principal.principal.id}`,
        action: "chat.teams_identity_discovered",
        entityType: "chat_endpoint",
        entityId: event.endpointId,
        details: { principalId: principal.principal.id },
      });

      const staged = await stageProviderEffect(tx, {
        endpoint,
        principalId: principal.principal.id,
        providerActionId: `provider_effect:teams_connect:${providerCommandId}`,
        payload: {
          version: 1,
          effect: "thread_message",
          authorizationMode: "safe_notice",
          threadId: event.thread.id,
          userId: event.message.author.userId,
          text: notice,
          settleDelivery: false,
        },
        runtimeContext,
      });
      if (!staged) {
        throw new Error("Microsoft Teams identity link notice was not persisted");
      }
      return staged;
    });

    if (effect) {
      scheduleProviderEffect(effect.id, event.thread);
    }
    return true;
  }

  return {
    stampMicrosoftTeamsWebhookVerified,
    recordAuthenticatedMicrosoftTeamsWebhook,
    handleAuthenticatedMicrosoftTeamsSdkMessage,
    tryHandleMicrosoftTeamsConnectCommand,
  };
}
