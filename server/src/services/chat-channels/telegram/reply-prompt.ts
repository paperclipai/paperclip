import { and, eq, sql } from "drizzle-orm";
import type { ActionEvent } from "chat";
import type { Db } from "@paperclipai/db";
import {
  chatActions,
  chatConversations,
  chatExternalPrincipals,
  chatPublications,
  issueThreadInteractions,
} from "@paperclipai/db";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import type { ChatSdkCallbackEvent } from "../../chat-sdk-runtime.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";
import type {
  DbTransaction,
  EndpointRecord,
  EndpointRow,
  LifecycleRuntimeFence,
  RuntimeContext,
} from "../runtime-types.js";
import { clampTelegramPromptExcerpt } from "./callback-dedupe.js";

export type TelegramCustomAnswerPromptDeps = {
  runtimeFor: (endpoint: EndpointRow) => Promise<ChatEndpointRuntime>;
  requireCurrentExternalActionAuthorization: (
    tx: DbTransaction,
    input: {
      conversationId: string;
      endpointId: string;
      expectedUserId: string;
      principalId: string;
      runtimeContext: LifecycleRuntimeFence;
    },
  ) => Promise<void>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
  sendCallbackAlert: (
    endpoint: EndpointRow,
    event: ChatSdkCallbackEvent<ActionEvent>,
    text: string,
  ) => Promise<void>;
};

async function cleanupOrphanedPromptMessage(
  thread: {
    id: string;
    adapter: {
      deleteMessage: (threadId: string, messageId: string) => Promise<void>;
      editMessage: (
        threadId: string,
        messageId: string,
        message: string,
      ) => Promise<unknown>;
    };
  },
  messageId: string,
): Promise<void> {
  try {
    await thread.adapter.deleteMessage(thread.id, messageId);
    return;
  } catch {
    // Fall back to editing the prompt if the bot cannot delete messages here.
  }
  await thread.adapter
    .editMessage(
      thread.id,
      messageId,
      "This question is no longer available.",
    )
    .catch(() => undefined);
}

/**
 * Posts the Telegram "Other…" custom-answer reply prompt and atomically binds
 * its message id to the pending interaction. If the interaction is no longer
 * pending or authorization changed, cleans up the posted message so no
 * orphaned reply prompt remains in the chat.
 *
 * Returns `true` when the prompt binding committed (dedupe claim should be
 * marked completed) and `false` when it did not commit (caller should release
 * the dedupe claim if retryable).
 */
export async function handleTelegramCustomAnswerPrompt(
  db: Db,
  deps: TelegramCustomAnswerPromptDeps,
  input: {
    record: EndpointRecord;
    event: ChatSdkCallbackEvent<ActionEvent>;
    runtimeContext: RuntimeContext;
    conversation: typeof chatConversations.$inferSelect;
    principal: {
      principal: typeof chatExternalPrincipals.$inferSelect;
      userId: string;
    };
    publication: typeof chatPublications.$inferSelect;
    interaction: IssueThreadInteraction;
    tokenPayload: Record<string, unknown>;
    deny: (known?: {
      conversationId?: string | null;
      principalId?: string | null;
    }) => Promise<void>;
    safelyKnown: { conversationId: string; principalId: string };
  },
): Promise<{ committed: boolean }> {
  const {
    record,
    event,
    runtimeContext,
    conversation,
    principal,
    publication,
    interaction,
    tokenPayload,
    deny,
    safelyKnown,
  } = input;

  if (interaction.kind !== "ask_user_questions") {
    await deny(safelyKnown);
    return { committed: true };
  }
  const question = interaction.payload.questions[0];
  if (!question || !question.allowOther) {
    await deny(safelyKnown);
    return { committed: true };
  }

  const promptText = `Reply directly to this message with your custom answer for:\n\n${clampTelegramPromptExcerpt(question.prompt)}`;
  const thread =
    event.event.thread ??
    (await deps.runtimeFor(record.endpoint)).thread(
      conversation.externalThreadId,
    );
  const sent = await thread.post(promptText).catch(() => null);
  if (!sent) {
    await deps.sendCallbackAlert(
      record.endpoint,
      event,
      "Could not open the custom answer prompt in Telegram. Please try again.",
    );
    return { committed: false };
  }

  try {
    const bound = await db.transaction(async (tx) => {
      await deps.requireCurrentExternalActionAuthorization(tx, {
        conversationId: conversation.id,
        endpointId: record.endpoint.id,
        expectedUserId: principal.userId,
        principalId: principal.principal.id,
        runtimeContext,
      });
      const [currentInteraction] = await tx
        .select({ status: issueThreadInteractions.status })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, record.endpoint.companyId),
            eq(issueThreadInteractions.id, interaction.id),
          ),
        )
        .for("update");
      if (currentInteraction?.status !== "pending") return false;

      const existing = await tx
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.companyId, record.endpoint.companyId),
            eq(chatActions.endpointId, record.endpoint.id),
            eq(chatActions.conversationId, conversation.id),
            eq(chatActions.kind, "telegram_reply_question"),
            eq(chatActions.status, "issued"),
            sql`${chatActions.payload}->>'interactionId' = ${interaction.id}`,
          ),
        )
        .for("update")
        .then((rows) => rows[0] ?? null);

      if (existing) {
        const prevIds = Array.isArray(existing.payload.promptMessageIds)
          ? (existing.payload.promptMessageIds as string[])
          : [];
        await tx
          .update(chatActions)
          .set({
            payload: {
              ...existing.payload,
              promptMessageIds: [...new Set([...prevIds, sent.id])],
            },
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, existing.id));
      } else {
        await tx
          .insert(chatActions)
          .values({
            companyId: record.endpoint.companyId,
            endpointId: record.endpoint.id,
            conversationId: conversation.id,
            kind: "telegram_reply_question",
            providerActionId: `telegram_reply:${publication.id}`,
            payload: {
              version: 1,
              publicationId: publication.id,
              interactionId: interaction.id,
              questionId: question.id,
              mode: "other",
              promptMessageIds: [sent.id],
              expiresAt: tokenPayload.expiresAt,
            },
            status: "issued",
          })
          .onConflictDoNothing();
      }
      await tx
        .insert(chatActions)
        .values({
          companyId: record.endpoint.companyId,
          endpointId: record.endpoint.id,
          conversationId: conversation.id,
          kind: "telegram_reply_prompt",
          providerActionId: `telegram_reply_prompt:${sent.id}`,
          payload: {
            version: 1,
            publicationId: publication.id,
            interactionId: interaction.id,
            expiresAt: tokenPayload.expiresAt,
          },
          status: "issued",
        })
        .onConflictDoNothing();
      return true;
    });

    if (!bound) {
      await cleanupOrphanedPromptMessage(thread, sent.id);
      return { committed: true };
    }
    return { committed: true };
  } catch (error) {
    await cleanupOrphanedPromptMessage(thread, sent.id);
    if (deps.isExternalActionAuthorizationChange(error)) {
      return { committed: true };
    }
    throw error;
  }
}
