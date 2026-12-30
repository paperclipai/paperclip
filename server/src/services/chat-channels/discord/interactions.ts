import { and, eq } from "drizzle-orm";
import type { ActionEvent } from "chat";
import {
  chatActions,
  chatConversations,
  chatExternalPrincipals,
  chatPublications,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import type {
  IssueThreadInteraction,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import type { ChatSdkCallbackEvent } from "../../chat-sdk-runtime.js";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";
import type {
  DbOrTransaction,
  EndpointRecord,
  RuntimeContext,
} from "../runtime-types.js";
import {
  discordComponentSourcePage,
  discordPublicationCard,
} from "./cards.js";
import { createDiscordCardState } from "./card-state.js";

export const DISCORD_CARD_EDIT_FAILED_NOTICE =
  "Couldn't update this card right now. Try again.";

export interface DiscordInteractionsOptions {
  statePersistence: ChatSdkStatePersistence;
  requireCurrentExternalActionAuthorization: (
    tx: DbOrTransaction,
    input: {
      conversationId: string;
      endpointId: string;
      expectedUserId: string;
      principalId: string;
      runtimeContext: RuntimeContext;
    },
  ) => Promise<unknown>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
}

export function createDiscordInteractions(
  db: Db,
  options: DiscordInteractionsOptions,
) {
  const cardState = createDiscordCardState(options.statePersistence);
  const publicationEditLocks = new Map<string, Promise<void>>();

  async function withPublicationEditLock<T>(
    publicationId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = publicationEditLocks.get(publicationId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => next);
    publicationEditLocks.set(publicationId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (publicationEditLocks.get(publicationId) === tail) {
        publicationEditLocks.delete(publicationId);
      }
    }
  }

  async function isInteractionStillPending(
    companyId: string,
    interactionId: string,
  ): Promise<boolean> {
    const [row] = await db
      .select({ status: issueThreadInteractions.status })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.id, interactionId),
        ),
      )
      .limit(1);
    return row?.status === "pending";
  }

  async function sendEphemeralNotice(
    event: ChatSdkCallbackEvent<ActionEvent>,
    notice: string,
  ): Promise<void> {
    const adapter = event.event.adapter as {
      postEphemeral?: (
        threadId: string,
        userId: string,
        message: string,
      ) => Promise<unknown>;
    };
    if (typeof adapter.postEphemeral === "function") {
      await adapter.postEphemeral(
        event.event.threadId,
        event.event.user.userId,
        notice,
      );
    }
  }

  async function handleDiscordCardControl(input: {
    record: EndpointRecord;
    event: ChatSdkCallbackEvent<ActionEvent>;
    runtimeContext: RuntimeContext;
    actionBinding: typeof chatActions.$inferSelect;
    conversation: typeof chatConversations.$inferSelect;
    principal: {
      principal: typeof chatExternalPrincipals.$inferSelect;
      userId: string;
    };
    publication: typeof chatPublications.$inferSelect;
    payload: SafeChatPublicationPayload;
    interaction: IssueThreadInteraction;
    sourceMessageId: string | undefined;
    deny: (known?: {
      conversationId?: string | null;
      principalId?: string | null;
    }) => Promise<void>;
    safelyKnown: { conversationId: string; principalId: string };
  }): Promise<void> {
    const {
      record,
      event,
      runtimeContext,
      actionBinding,
      conversation,
      principal,
      publication,
      payload,
      interaction,
      sourceMessageId,
      deny,
      safelyKnown,
    } = input;

    const controlPayload = actionBinding.payload;
    const controlExpiresAt =
      typeof controlPayload.expiresAt === "string"
        ? Date.parse(controlPayload.expiresAt)
        : Number.NaN;
    if (
      actionBinding.status !== "issued" ||
      !Number.isFinite(controlExpiresAt) ||
      controlExpiresAt <= Date.now() ||
      controlPayload.version !== 1 ||
      controlPayload.publicationId !== publication.id ||
      controlPayload.interactionId !== interaction.id ||
      (interaction.addresseeUserId &&
        interaction.addresseeUserId !== principal.userId)
    ) {
      return deny(safelyKnown);
    }

    try {
      await db.transaction(async (tx) => {
        await options.requireCurrentExternalActionAuthorization(tx, {
          conversationId: conversation.id,
          endpointId: record.endpoint.id,
          expectedUserId: principal.userId,
          principalId: principal.principal.id,
          runtimeContext,
        });
      });
    } catch (error) {
      if (options.isExternalActionAuthorizationChange(error)) {
        return deny(safelyKnown);
      }
      throw error;
    }

    const sourcePage = discordComponentSourcePage(event.event);
    let mutation;
    if (
      controlPayload.control === "page_prev" ||
      controlPayload.control === "page_next"
    ) {
      mutation = await cardState.applyPageTurn({
        companyId: record.endpoint.companyId,
        endpointId: record.endpoint.id,
        publicationId: publication.id,
        payload,
        direction: controlPayload.control === "page_next" ? "next" : "prev",
        sourcePage,
      });
    } else if (controlPayload.control === "selection_update") {
      if (!Array.isArray(event.selectionValues)) {
        return deny(safelyKnown);
      }
      mutation = await cardState.applyPageSelectionUpdate({
        companyId: record.endpoint.companyId,
        endpointId: record.endpoint.id,
        publicationId: publication.id,
        payload,
        pageSelectedTokens: event.selectionValues,
        sourcePage,
      });
    } else {
      return deny(safelyKnown);
    }

    if (!sourceMessageId) return;

    await withPublicationEditLock(publication.id, async () => {
      const latest = await cardState.readStateWithVersion(
        record.endpoint.companyId,
        record.endpoint.id,
        publication.id,
      );
      if (latest && latest.version > mutation.version) {
        return;
      }
      const stillPending = await isInteractionStillPending(
        record.endpoint.companyId,
        interaction.id,
      );
      if (!stillPending) {
        return;
      }
      const updatedCard = discordPublicationCard(
        payload,
        latest?.state ?? mutation.state,
      );
      if (!updatedCard) return;
      try {
        await event.event.thread?.adapter.editMessage(
          event.event.threadId,
          sourceMessageId,
          { card: updatedCard, fallbackText: payload.text },
        );
      } catch {
        await cardState
          .rollbackState({
            companyId: record.endpoint.companyId,
            endpointId: record.endpoint.id,
            publicationId: publication.id,
            writtenVersion: mutation.version,
            previousState: mutation.previousState,
          })
          .catch(() => false);
        await sendEphemeralNotice(event, DISCORD_CARD_EDIT_FAILED_NOTICE);
      }
    });
  }

  return {
    cardState,
    handleDiscordCardControl,
  };
}
