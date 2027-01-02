import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { issueComments, type Db } from "@paperclipai/db";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

type WriteDb = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export function notifyDotIssueCommentWrite(transaction: WriteDb, companyId: string): Promise<void> {
  return notifyDeliveryWork(transaction, DELIVERY_QUEUES.dotEvents, `company:${companyId}`);
}

export function insertIssueComment(
  db: WriteDb,
  input: PgInsertValue<typeof issueComments> & { companyId: string },
): Promise<Array<typeof issueComments.$inferSelect>> {
  return db.transaction(async tx => {
    await notifyIssueRecovery(tx, { companyId: input.companyId,
      issueId: typeof input.issueId === "string" ? input.issueId : undefined });
    await notifyDotIssueCommentWrite(tx, input.companyId);
    return tx.insert(issueComments).values(input).returning();
  });
}
