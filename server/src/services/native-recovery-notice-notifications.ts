import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

export type NativeRecoveryNoticeScope = { companyId: string; issueId?: string; runId?: string };

export async function notifyNativeRecoveryNotices(tx: object, scope?: NativeRecoveryNoticeScope) {
  // A recovery that ends with a person is also news for the chat that handed the task off.
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeRecoveryNotices,
    scope ? JSON.stringify({ companyId: scope.companyId, issueId: scope.issueId, runId: scope.runId }) : "*");
}
