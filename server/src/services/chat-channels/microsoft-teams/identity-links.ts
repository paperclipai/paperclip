import { and, desc, eq, sql } from "drizzle-orm";
import { chatActions, chatEndpoints, chatIdentityLinks, type Db } from "@paperclipai/db";
import { conflict } from "../../../errors.js";

type EndpointRow = typeof chatEndpoints.$inferSelect;
type DbOrTransaction = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
type ConfirmationRuntime = { credentialFingerprint: string; generation: number };

export type MicrosoftTeamsIdentityEffectStager = (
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

type MicrosoftTeamsIdentityLinkOptions = {
  stageProviderEffect: MicrosoftTeamsIdentityEffectStager;
};

export function createMicrosoftTeamsIdentityLinks(
  db: Db,
  { stageProviderEffect }: MicrosoftTeamsIdentityLinkOptions,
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
          eq(chatActions.kind, "teams_connect"),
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
            eq(chatActions.kind, "teams_connect"),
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
          eq(chatActions.kind, "teams_connect"),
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
        text: "Your Microsoft Teams account is connected to Paperclip. Future messages use your Paperclip permissions.",
        settleDelivery: false,
      },
      runtimeContext: confirmationRuntime,
    });
    if (!effect) {
      throw conflict(
        "The Microsoft Teams connection changed; try confirming again",
      );
    }
    return effect.id;
  }

  return { listConnects, isSelfService, latestConnect, stageConfirmation };
}
