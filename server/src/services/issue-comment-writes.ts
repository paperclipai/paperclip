import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { issueComments, type Db } from "@paperclipai/db";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

type CommentTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type WriteDb = Db | CommentTransaction;

export async function prepareIssueCommentInsert(
  transaction: CommentTransaction, companyId: string, notifiedCompanies?: Set<string>,
) {
  if (!notifiedCompanies?.has(companyId)) {
    await notifyDeliveryWork(transaction, DELIVERY_QUEUES.dotEvents, `company:${companyId}`);
    notifiedCompanies?.add(companyId);
  }
  return transaction.insert(issueComments);
}

export function insertIssueComment(
  db: WriteDb,
  input: PgInsertValue<typeof issueComments> & { companyId: string },
): Promise<Array<typeof issueComments.$inferSelect>> {
  return db.transaction(async tx => {
    await notifyIssueRecovery(tx, { companyId: input.companyId,
      issueId: typeof input.issueId === "string" ? input.issueId : undefined });
    const insertComment = await prepareIssueCommentInsert(tx, input.companyId);
    return insertComment.values(input).returning();
  });
}
