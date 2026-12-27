import type { issueService } from "../../issues.js";
import { mirrorSlackBoardComment } from "../../slack-board-messages.js";
import { assertSlackBoardWorkAllowed } from "../../slack-board-resume.js";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatPublications, issues, type chatConversations } from "@paperclipai/db";
import { conflict, notFound } from "../../../errors.js";
import type { DbTransaction } from "../runtime-types.js";
import type { createTeamsFileAuthority } from "./file-transfer-authority.js";
import { publicationTransportOrderKey } from "../publications/order.js";

type TeamsBoardSendInput = {
  conversation: typeof chatConversations.$inferSelect;
  comment: Awaited<ReturnType<ReturnType<typeof issueService>["addComment"]>>;
  idempotencyKey: string;
  endpointId: string;
  conversationId: string;
  attachmentIds: string[];
  stageTeamsBoardFileIntent: ReturnType<typeof createTeamsFileAuthority>["stageTeamsBoardFileIntent"];
};

export async function stageTeamsBoardSend(
  tx: DbTransaction,
  input: TeamsBoardSendInput,
) {
  const {
    conversation,
    comment,
    idempotencyKey,
    endpointId,
    conversationId,
    attachmentIds,
    stageTeamsBoardFileIntent,
  } = input;
  const [issue] = await tx
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.id, conversation.issueId),
        eq(issues.companyId, conversation.companyId),
      ),
    );
  if (!issue) throw notFound("Task not found");
  await assertSlackBoardWorkAllowed(
    tx as unknown as Db,
    issue,
    "Microsoft Teams",
  );
  await mirrorSlackBoardComment(tx, comment, {
    publicationKey: idempotencyKey,
    wakeAgent: true,
    endpointId,
    conversationId,
    attachmentIds,
    stageTeamsBoardFileIntent,
  });
  const batch = await tx
    .select()
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.companyId, conversation.companyId),
        eq(chatPublications.endpointId, endpointId),
        eq(chatPublications.conversationId, conversationId),
        eq(chatPublications.commentId, comment.id),
      ),
    )
    .orderBy(
      asc(chatPublications.createdAt),
      asc(publicationTransportOrderKey(chatPublications)),
    );
  const created = batch.find((row) => row.idempotencyKey === idempotencyKey);
  if (!created) {
    throw conflict(
      "This Microsoft Teams task is no longer assigned to the connected agent",
    );
  }
  return batch.at(-1) ?? created;
}
