import { and, desc, eq, sql } from "drizzle-orm";
import {
  chatActions,
  chatEndpoints,
  chatIdentityLinks,
  type Db,
} from "@paperclipai/db";
import { conflict, forbidden } from "../../../errors.js";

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
