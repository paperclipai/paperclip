import { and, eq, inArray, sql } from "drizzle-orm";
import {
  chatActions,
  chatEndpoints,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  createTelegramWakeAdmission,
  telegramWakeFingerprint,
  type TelegramWakeAdmission,
} from "../../idle-telegram-wake-admission.js";
import { credentialFingerprint } from "../credential-fingerprint.js";

export interface TelegramIdleIncomingProof {
  admission: TelegramWakeAdmission;
  endpointIds: string[];
  connectionIds: string[];
}

export async function readTelegramIdleIncomingProof(
  tx: Pick<Db, "select" | "execute">,
  input: {
    stackId: string;
    ownerId: string;
    capabilityGeneration: string;
    challenge: string;
    beforeRead: () => Promise<void>;
    remaining: () => number;
  },
): Promise<TelegramIdleIncomingProof> {
  await input.beforeRead();
  const telegramRows = await tx
    .select({ endpoint: chatEndpoints, connection: toolConnections })
    .from(chatEndpoints)
    .innerJoin(
      toolConnections,
      and(
        eq(toolConnections.id, chatEndpoints.connectionId),
        eq(toolConnections.companyId, chatEndpoints.companyId),
      ),
    )
    .where(
      and(
        eq(chatEndpoints.provider, "telegram"),
        eq(chatEndpoints.status, "active"),
        eq(toolConnections.status, "active"),
        eq(toolConnections.enabled, true),
        eq(toolConnections.transport, "chat_sdk"),
        eq(toolConnections.connectionPurpose, "channel"),
        sql`exists (select 1 from companies where id=${chatEndpoints.companyId} and status <> 'archived')`,
      ),
    )
    .limit(1001);
  input.remaining();
  if (telegramRows.length > 1000) {
    throw new Error("Too many Telegram endpoints to certify wake admission");
  }

  const stopReceiptsByEndpoint = new Map<
    string,
    Array<{
      companyId: string;
      providerActionId: string;
      payload: Record<string, unknown>;
    }>
  >();
  if (telegramRows.length > 0) {
    await input.beforeRead();
    const receipts = await tx
      .select({
        companyId: chatActions.companyId,
        endpointId: chatActions.endpointId,
        providerActionId: chatActions.providerActionId,
        payload: chatActions.payload,
      })
      .from(chatActions)
      .where(
        and(
          inArray(
            chatActions.endpointId,
            telegramRows.map((row) => row.endpoint.id),
          ),
          eq(chatActions.kind, "telegram_stop_subscription"),
          eq(chatActions.status, "processed"),
          sql`${chatActions.result}->>'code' = 'telegram_stop_subscription_confirmed'`,
        ),
      )
      .limit(10001);
    input.remaining();
    if (receipts.length > 10000) {
      throw new Error("Too many Telegram stop receipts to inspect");
    }
    for (const receipt of receipts) {
      const list = stopReceiptsByEndpoint.get(receipt.endpointId) ?? [];
      list.push({
        companyId: receipt.companyId,
        providerActionId: receipt.providerActionId,
        payload: receipt.payload,
      });
      stopReceiptsByEndpoint.set(receipt.endpointId, list);
    }
  }

  const certifiedEndpoints: { publicId: string; fingerprint: string }[] = [];
  const endpointIds: string[] = [];
  const connectionIds: string[] = [];
  for (const { endpoint, connection } of telegramRows) {
    const setup = endpoint.setup as unknown as Record<string, unknown>;
    const transport = setup.telegramTransport;
    const webhookVerifiedAt = setup.webhookVerifiedAt;
    const webhookSecretSha256 = setup.webhookSecretSha256;
    const runtimeGeneration = setup.runtimeGeneration;
    if (
      transport === "long_polling" ||
      transport !== "webhook" ||
      typeof webhookVerifiedAt !== "string" ||
      webhookVerifiedAt.length === 0 ||
      typeof webhookSecretSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(webhookSecretSha256) ||
      !/^[A-Za-z0-9_-]{43}$/.test(endpoint.publicId) ||
      typeof runtimeGeneration !== "number" ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration < 1 ||
      typeof endpoint.botExternalId !== "string" ||
      !/^[1-9][0-9]{0,15}$/.test(endpoint.botExternalId)
    ) {
      continue;
    }
    const credFp = credentialFingerprint(connection.credentialSecretRefs);
    const receipts = stopReceiptsByEndpoint.get(endpoint.id) ?? [];
    const hasStopReceipt = receipts.some((receipt) => {
      if (receipt.companyId !== endpoint.companyId) return false;
      const p = receipt.payload;
      if (
        p.version !== 1 ||
        p.runtimeGeneration !== runtimeGeneration ||
        p.credentialFingerprint !== credFp ||
        p.botUserId !== endpoint.botExternalId ||
        typeof p.webhookUrlSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(p.webhookUrlSha256)
      ) {
        return false;
      }
      return (
        receipt.providerActionId ===
        `telegram-stop-subscription:${runtimeGeneration}:${credFp}:${p.webhookUrlSha256}`
      );
    });
    if (!hasStopReceipt) continue;
    certifiedEndpoints.push({
      publicId: endpoint.publicId,
      fingerprint: telegramWakeFingerprint({
        stackId: input.stackId,
        ownerId: input.ownerId,
        challenge: input.challenge,
        publicId: endpoint.publicId,
        secretHash: webhookSecretSha256,
      }),
    });
    endpointIds.push(endpoint.id);
    connectionIds.push(connection.id);
  }

  return {
    admission: createTelegramWakeAdmission({
      stackId: input.stackId,
      ownerId: input.ownerId,
      capabilityGeneration: input.capabilityGeneration,
      challenge: input.challenge,
      endpoints: certifiedEndpoints,
    }),
    endpointIds,
    connectionIds,
  };
}
