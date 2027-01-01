import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  chatActions,
  chatEndpointLeases,
  chatEndpoints,
  chatIdentityLinks,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { ToolCredentialSecretRef } from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../../../errors.js";
import { logActivity } from "../../activity-log.js";
import { readRegisteredDiscordCommandRegistration } from "../../chat-discord-command-registration-store.js";
import type { DiscordNativeCommandInvocation } from "../../chat-discord-native-commands.js";
import type { DiscordNativeCommandResponse } from "../../chat-sdk-runtime.js";
import type {
  chatCredentialMutationLease,
  CredentialMutationLeaseGuard,
} from "../../chat-credential-mutation-lease.js";
import type { ConnectionManagementContext } from "../../connection-management.js";
import type { createChatCredentials } from "../credentials.js";
import type { createChatResourceReconciliation } from "../resource-reconciliation.js";
import type {
  DbTransaction,
  EndpointRecord,
  LifecycleRuntimeFence,
  RuntimeContext,
} from "../runtime-types.js";

type EndpointRow = typeof chatEndpoints.$inferSelect;
type DbOrTransaction = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
type ConfirmationRuntime = { credentialFingerprint: string; generation: number };

export type DiscordIdentityEffectStager = (
  database: DbOrTransaction,
  input: {
    endpoint: EndpointRow;
    principalId: string;
    providerActionId: string;
    payload: {
      version: 1;
      effect: "thread_message";
      authorizationMode: "safe_notice";
      threadId: string;
      userId: string;
      text: string;
      settleDelivery: false;
    };
    runtimeContext: ConfirmationRuntime;
  },
) => Promise<{ id: string } | null>;

type DiscordIdentityLinkOptions = {
  stageProviderEffect: DiscordIdentityEffectStager;
};

export async function assertDiscordReadyToFinishSetup(
  endpoint: EndpointRow,
  userId: string,
  generation: number,
  findAuthorizedIdentityLink: (
    endpoint: EndpointRow,
    userId: string,
  ) => Promise<unknown>,
): Promise<void> {
  if (!endpoint.providerAccountId || !endpoint.botExternalId || generation < 1) {
    throw conflict("Verify the Discord connection before finishing setup");
  }
  if (endpoint.allowUnlinkedPeople || endpoint.activatedAt !== null) {
    return;
  }
  const linked = await findAuthorizedIdentityLink(endpoint, userId);
  if (!linked) {
    throw forbidden("Connect your Discord account before finishing setup");
  }
}

export async function handleDiscordConnectCommand(
  db: Db,
  deps: {
    scope: {
      companyId: string;
      endpointId: string;
      applicationId: string;
      guildId: string;
    };
    invocation: DiscordNativeCommandInvocation;
    principalId: string;
    runtimeContext: RuntimeContext;
    denied: DiscordNativeCommandResponse;
    credentialFingerprint: (refs: ToolCredentialSecretRef[]) => string;
    runtimeCallbackEndpoint: (
      tx: DbTransaction,
      endpointId: string,
      context: LifecycleRuntimeFence,
      statuses: EndpointRow["status"][],
    ) => Promise<EndpointRow | null>;
    getDiscordGatewayOwnership: (
      endpointId: string,
    ) => { leaseKey: string; token: string } | undefined;
    discordGatewayRuntimeIsCurrent: (
      endpointId: string,
      context: RuntimeContext,
    ) => boolean;
    getPublicBaseUrl: () => string | null;
  },
): Promise<DiscordNativeCommandResponse> {
  const {
    scope,
    invocation,
    principalId,
    runtimeContext,
    denied,
    credentialFingerprint,
    runtimeCallbackEndpoint,
    getDiscordGatewayOwnership,
    discordGatewayRuntimeIsCurrent,
    getPublicBaseUrl,
  } = deps;
  const authorityChanged = new Error("Discord command authority changed");
  try {
    return await db.transaction(
      async (tx): Promise<DiscordNativeCommandResponse> => {
        const endpoint = await runtimeCallbackEndpoint(
          tx,
          scope.endpointId,
          runtimeContext,
          ["verifying", "active"],
        );
        if (
          !endpoint ||
          endpoint.companyId !== scope.companyId ||
          endpoint.provider !== "discord" ||
          endpoint.botExternalId !== scope.applicationId ||
          endpoint.providerAccountId !== scope.guildId ||
          endpoint.capabilities.slashCommands !== true
        )
          return denied;
        const connection = await tx
          .select()
          .from(toolConnections)
          .where(
            and(
              eq(toolConnections.companyId, scope.companyId),
              eq(toolConnections.id, endpoint.connectionId),
            ),
          )
          .for("no key update")
          .then((rows) => rows[0] ?? null);
        if (
          !connection ||
          !connection.enabled ||
          connection.status !== "active" ||
          credentialFingerprint(connection.credentialSecretRefs) !==
            runtimeContext.credentialFingerprint
        )
          return denied;
        const registration = await readRegisteredDiscordCommandRegistration(
          tx,
          scope,
          true,
        );
        if (
          registration?.receipt.commandId !== invocation.registeredCommandId
        )
          return denied;
        const ownership = getDiscordGatewayOwnership(scope.endpointId);
        if (
          !ownership ||
          !discordGatewayRuntimeIsCurrent(scope.endpointId, runtimeContext)
        )
          return denied;
        const lease = await tx
          .select()
          .from(chatEndpointLeases)
          .where(
            and(
              eq(chatEndpointLeases.companyId, scope.companyId),
              eq(chatEndpointLeases.endpointId, scope.endpointId),
              eq(chatEndpointLeases.leaseKey, ownership.leaseKey),
              eq(chatEndpointLeases.token, ownership.token),
              gt(chatEndpointLeases.expiresAt, new Date()),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (
          !lease ||
          !discordGatewayRuntimeIsCurrent(scope.endpointId, runtimeContext)
        )
          return denied;
        const providerActionId = `discord-connect:${invocation.interactionId}`;
        const prior = await tx
          .select({ id: chatActions.id })
          .from(chatActions)
          .where(
            and(
              eq(chatActions.companyId, scope.companyId),
              eq(chatActions.endpointId, scope.endpointId),
              eq(chatActions.providerActionId, providerActionId),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (prior) {
          return {
            kind: "accepted",
            content:
              "Connect request already received. Open the private link from the earlier reply, or run /paperclip connect again for a fresh link.",
          };
        }
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`chat-identity:${scope.companyId}:${principalId}`}, 0))`,
        );
        const existingLink = await tx
          .select({ status: chatIdentityLinks.status })
          .from(chatIdentityLinks)
          .where(
            and(
              eq(chatIdentityLinks.endpointId, scope.endpointId),
              eq(chatIdentityLinks.principalId, principalId),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        const isDM = invocation.sourceKind === "direct_message";
        let content: string;
        let identityLinkHash: string | null = null;
        if (existingLink?.status === "linked") {
          content = "Your Discord account is already connected to Paperclip.";
        } else {
          const token = randomBytes(32).toString("base64url");
          identityLinkHash = createHash("sha256").update(token).digest("hex");
          const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
          await tx
            .insert(chatIdentityLinks)
            .values({
              companyId: scope.companyId,
              endpointId: scope.endpointId,
              principalId,
              status: "pending",
              confirmationTokenHash: identityLinkHash,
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
                confirmationTokenHash: identityLinkHash,
                expiresAt,
                confirmedAt: null,
                revokedAt: null,
                updatedAt: new Date(),
              },
            });
          const path = `/chat-identity/confirm?token=${encodeURIComponent(token)}`;
          const confirmationUrl = getPublicBaseUrl()
            ? `${getPublicBaseUrl()}${path}`
            : path;
          content = `Open this private link within 15 minutes to connect your Discord account to Paperclip:\n${confirmationUrl}\nOnly you can see this message.`;
        }
        const inserted = await tx
          .insert(chatActions)
          .values({
            companyId: scope.companyId,
            endpointId: scope.endpointId,
            conversationId: null,
            principalId,
            kind: "discord_connect",
            providerActionId,
            payload: {
              version: 1,
              invocation,
              userId: invocation.actorExternalId,
              threadId: invocation.threadId,
              isDM,
              ...(identityLinkHash
                ? { identityLinkHash }
                : { alreadyLinked: true }),
              runtimeFence: {
                generation: runtimeContext.generation,
                credentialFingerprint: runtimeContext.credentialFingerprint,
              },
            },
            status: "processed",
            result: {
              kind: "discord_connect_recorded",
            },
          })
          .onConflictDoNothing()
          .returning({ id: chatActions.id });
        if (!inserted.length) throw authorityChanged;
        await logActivity(tx as unknown as Db, {
          companyId: scope.companyId,
          actorType: "system",
          actorId: `chat:${principalId}`,
          action: "chat.discord_connect_requested",
          entityType: "chat_endpoint",
          entityId: scope.endpointId,
          details: {
            interactionId: invocation.interactionId,
            sourceKind: invocation.sourceKind,
            alreadyLinked: existingLink?.status === "linked",
          },
        });
        if (
          !discordGatewayRuntimeIsCurrent(scope.endpointId, runtimeContext) ||
          lease.expiresAt.getTime() <= Date.now()
        )
          throw authorityChanged;
        return { kind: "accepted", content };
      },
    );
  } catch (error) {
    if (error === authorityChanged) return denied;
    throw error;
  }
}

export async function refreshDiscordChannels(
  db: Db,
  deps: {
    endpointRecord: (endpointId: string) => Promise<EndpointRecord | null>;
    withCredentialMutationLease: ReturnType<typeof chatCredentialMutationLease>;
    resolveCredentials: ReturnType<typeof createChatCredentials>["resolveCredentials"];
    prepareProviderInventory: ReturnType<typeof createChatCredentials>["prepareProviderInventory"];
    reconcileProviderResourceRows: ReturnType<
      typeof createChatResourceReconciliation
    >["reconcileProviderResourceRows"];
    listResources: ReturnType<typeof createChatResourceReconciliation>["listResources"];
  },
  endpointId: string,
  actorUserId?: string | null,
  managementContext?: ConnectionManagementContext,
) {
  await managementContext?.reauthorize();
  const initial = await deps.endpointRecord(endpointId);
  if (!initial || initial.endpoint.provider !== "discord") {
    throw notFound("Discord bot not found");
  }
  let refreshedMeta: { companyId: string; connectionId: string } | null = null;
  await deps.withCredentialMutationLease(
    initial.endpoint,
    async (credentialLease: CredentialMutationLeaseGuard) => {
      const record = await deps.endpointRecord(endpointId);
      if (!record || record.endpoint.provider !== "discord") {
        throw notFound("Discord bot not found");
      }
      if (["archived", "revoked"].includes(record.endpoint.status)) {
        throw conflict("Reconnect this Discord bot before refreshing channels");
      }
      const credentials = await deps.resolveCredentials(record.endpoint);
      const prepared = await deps.prepareProviderInventory(
        record.endpoint,
        credentials,
      );
      await managementContext?.reauthorize();
      await credentialLease.assertOwned();
      if (prepared.inventory) {
        await deps.reconcileProviderResourceRows(
          record.endpoint,
          prepared.inventory,
          credentialLease,
        );
      }
      refreshedMeta = {
        companyId: record.endpoint.companyId,
        connectionId: record.endpoint.connectionId,
      };
    },
  );
  const resources = await deps.listResources(endpointId);
  if (refreshedMeta) {
    const { companyId, connectionId } = refreshedMeta;
    await logActivity(db, {
      companyId,
      actorType: actorUserId ? "user" : "system",
      actorId: actorUserId ?? "system",
      action: "chat_discord.channels_refreshed",
      entityType: "tool_connection",
      entityId: connectionId,
      details: {
        endpointId,
        resourceCount: resources.length,
      },
    });
  }
  return resources;
}

export function createDiscordIdentityLinks(
  db: Db,
  { stageProviderEffect }: DiscordIdentityLinkOptions,
) {
  function listConnects(endpoint: EndpointRow) {
    return db
      .select({
        principalId: chatActions.principalId,
        lastConnectAt: sql<string>`max(${chatActions.createdAt})::text`,
      })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, endpoint.companyId),
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "discord_connect"),
          eq(chatActions.status, "processed"),
        ),
      )
      .groupBy(chatActions.principalId);
  }

  async function isSelfService(
    link: typeof chatIdentityLinks.$inferSelect,
    tokenHash: string,
  ): Promise<boolean> {
    return Boolean(
      await db
        .select({ id: chatActions.id })
        .from(chatActions)
        .where(
          and(
            eq(chatActions.companyId, link.companyId),
            eq(chatActions.endpointId, link.endpointId),
            eq(chatActions.principalId, link.principalId),
            eq(chatActions.kind, "discord_connect"),
            sql`${chatActions.payload}->>'identityLinkHash' = ${tokenHash}`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0]),
    );
  }

  function latestConnect(link: typeof chatIdentityLinks.$inferSelect) {
    return db
      .select({ payload: chatActions.payload })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, link.endpointId),
          eq(chatActions.principalId, link.principalId),
          eq(chatActions.kind, "discord_connect"),
          sql`(${chatActions.payload}->>'isDM')::boolean is true`,
        ),
      )
      .orderBy(desc(chatActions.createdAt))
      .limit(1)
      .then((rows) => rows[0]);
  }

  async function stageConfirmation(
    tx: DbOrTransaction,
    input: {
      endpoint: EndpointRow;
      link: typeof chatIdentityLinks.$inferSelect;
      tokenHash: string;
      threadId: string;
      userId: string;
      confirmationRuntime: ConfirmationRuntime;
    },
  ) {
    const { endpoint, link, tokenHash, threadId, userId, confirmationRuntime } =
      input;
    const effect = await stageProviderEffect(tx, {
      endpoint,
      principalId: link.principalId,
      providerActionId: `provider_effect:identity_linked:${link.id}:${tokenHash}`,
      payload: {
        version: 1,
        effect: "thread_message",
        authorizationMode: "safe_notice",
        threadId,
        userId,
        text: "Your Discord account is connected to Paperclip. Future messages use your Paperclip permissions.",
        settleDelivery: false,
      },
      runtimeContext: confirmationRuntime,
    });
    if (!effect) {
      throw conflict("The Discord connection changed; try confirming again");
    }
    return effect.id;
  }

  return { listConnects, isSelfService, latestConnect, stageConfirmation };
}
