import { and, asc, eq } from "drizzle-orm";
import { chatConversations, chatEndpointResources, chatEndpoints, type Db } from "@paperclipai/db";
import { notifyChatRunMilestones } from "../../chat-run-milestone-notifications.js";
import type { ChatProviderLifecycleEffect } from "../../chat-provider-lifecycle.js";
type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type EndpointRow = typeof chatEndpoints.$inferSelect;

export function telegramResourceLabelIsFallback(
  providerResourceId: string,
  label: string,
): boolean {
  const candidate = label.trim();
  return (
    candidate === providerResourceId ||
    candidate === `telegram:${providerResourceId}`
  );
}

export async function prepareTelegramResourceMigration(
  tx: DbTransaction, currentEndpoint: EndpointRow,
  effect: Extract<ChatProviderLifecycleEffect, { kind: "resource" }>,
  providerResourceId: string, previousProviderResourceId: string | undefined, now: Date,
) {
  const previousResource = previousProviderResourceId
    ? await tx
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.endpointId, currentEndpoint.id),
          eq(chatEndpointResources.type, "chat"),
          eq(
            chatEndpointResources.providerResourceId,
            previousProviderResourceId,
          ),
        ),
      )
      .for("update")
      .then((rows) => rows[0] ?? null)
    : null;
  const migratedLabel =
    previousResource &&
      telegramResourceLabelIsFallback(providerResourceId, effect.label)
      ? previousResource.label
      : effect.label;
  const migratedEnabled = previousResource?.enabled === true;
  if (
    previousResource &&
    previousProviderResourceId !== providerResourceId
  ) {
    await tx
      .update(chatEndpointResources)
      .set({
        availability: "unavailable",
        enabled: false,
        metadata: {
          ...previousResource.metadata,
          source: "chat_migration",
          migratedTo: providerResourceId,
        },
        updatedAt: now,
      })
      .where(eq(chatEndpointResources.id, previousResource.id));
  }
  return { previousResource, migratedLabel, migratedEnabled };
}

export async function migrateTelegramResourceConversations(
  tx: DbTransaction, currentEndpoint: EndpointRow,
  previousResource: typeof chatEndpointResources.$inferSelect,
  resource: { id: string }, previousProviderResourceId: string | undefined,
  providerResourceId: string, migratedLabel: string, now: Date,
) {
  const affected = and(
    eq(chatConversations.companyId, currentEndpoint.companyId),
    eq(chatConversations.endpointId, currentEndpoint.id),
    eq(chatConversations.resourceId, previousResource.id),
  );
  const migrated = await tx
    .select({
      id: chatConversations.id,
      issueId: chatConversations.issueId,
      state: chatConversations.state,
      externalThreadId: chatConversations.externalThreadId,
      sessionGeneration: chatConversations.sessionGeneration,
      createdAt: chatConversations.createdAt,
    })
    .from(chatConversations)
    .where(affected)
    .orderBy(
      asc(chatConversations.sessionGeneration),
      asc(chatConversations.createdAt),
      asc(chatConversations.id),
    )
    .for("update");
  // Migration restores the binding before generic resource availability runs.
  // Register the wake here, within the same owning transaction as that change.
  for (const issueId of new Set(
    migrated.filter((row) => row.state === "active").map((row) => row.issueId),
  )) {
    await notifyChatRunMilestones(tx, { companyId: currentEndpoint.companyId, issueId });
  }
  const previousThreadPrefix = `telegram:${previousProviderResourceId}`;
  const migratedThreadPrefix = `telegram:${providerResourceId}`;

  const existingDestRows = await tx
    .select({
      id: chatConversations.id,
      state: chatConversations.state,
      externalThreadId: chatConversations.externalThreadId,
      sessionGeneration: chatConversations.sessionGeneration,
    })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, currentEndpoint.companyId),
        eq(chatConversations.endpointId, currentEndpoint.id),
        eq(chatConversations.externalConversationId, migratedThreadPrefix),
      ),
    )
    .orderBy(asc(chatConversations.sessionGeneration))
    .for("update");
  const destRowsByThread = new Map<
    string,
    Array<(typeof existingDestRows)[number]>
  >();
  for (const row of existingDestRows) {
    const list = destRowsByThread.get(row.externalThreadId) ?? [];
    list.push(row);
    destRowsByThread.set(row.externalThreadId, list);
  }

  const migratedByTargetThread = new Map<
    string,
    Array<(typeof migrated)[number]>
  >();
  for (const row of migrated) {
    const nextThreadId =
      row.externalThreadId === previousThreadPrefix
        ? migratedThreadPrefix
        : row.externalThreadId.startsWith(`${previousThreadPrefix}:`)
          ? `${migratedThreadPrefix}${row.externalThreadId.slice(previousThreadPrefix.length)}`
          : row.externalThreadId;
    const list = migratedByTargetThread.get(nextThreadId) ?? [];
    list.push(row);
    migratedByTargetThread.set(nextThreadId, list);
  }

  for (const [nextThreadId, sourceRows] of migratedByTargetThread.entries()) {
    const destRows = destRowsByThread.get(nextThreadId) ?? [];
    const maxDestGen = destRows.reduce(
      (max, row) => Math.max(max, row.sessionGeneration),
      0,
    );
    const shiftAllSourceRows = destRows.length > 0;
    let nextAssignedGen = maxDestGen;
    for (const row of sourceRows) {
      const nextGeneration = shiftAllSourceRows
        ? ++nextAssignedGen
        : row.sessionGeneration;
      await tx
        .update(chatConversations)
        .set({
          resourceId: resource.id,
          externalConversationId: migratedThreadPrefix,
          externalThreadId: nextThreadId,
          sessionGeneration: nextGeneration,
          externalLabel: migratedLabel,
          updatedAt: now,
        })
        .where(eq(chatConversations.id, row.id));
    }
    if (shiftAllSourceRows && !sourceRows.some((row) => row.state === "active")) {
      const latestDestActive = [...destRows]
        .reverse()
        .find((row) => row.state === "active");
      if (latestDestActive && latestDestActive.sessionGeneration <= nextAssignedGen) {
        await tx
          .update(chatConversations)
          .set({
            sessionGeneration: nextAssignedGen + 1,
            updatedAt: now,
          })
          .where(eq(chatConversations.id, latestDestActive.id));
      }
    }
  }
}
