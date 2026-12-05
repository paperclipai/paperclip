import { and, eq } from "drizzle-orm";
import { chatIdentityLinks, type Db } from "@paperclipai/db";
import { logActivity } from "../../activity-log.js";
import type { ConnectionManagementContext } from "../../connection-management.js";
import { notifyChatCompanyAuthorityChange } from "../../chat-run-milestone-notifications.js";

export async function revokeGitHubEndpointIdentityLinks(
  tx: Db,
  endpoint: { id: string; companyId: string; connectionId: string },
  audit: ConnectionManagementContext["audit"],
) {
  const linkedLinks = and(
    eq(chatIdentityLinks.companyId, endpoint.companyId),
    eq(chatIdentityLinks.endpointId, endpoint.id),
    eq(chatIdentityLinks.status, "linked"),
  );
  // Register the authority-change intent before the write, per
  // rules/sleep-aware-background-work.mdc.
  const linked = await tx
    .select({ id: chatIdentityLinks.id })
    .from(chatIdentityLinks)
    .where(linkedLinks)
    .for("update");
  let revoked: { id: string }[] = [];
  if (linked.length > 0) {
    await notifyChatCompanyAuthorityChange(tx, { companyId: endpoint.companyId });
    const revokedAt = new Date();
    revoked = await tx
      .update(chatIdentityLinks)
      .set({
        paperclipUserId: null,
        status: "revoked",
        confirmationTokenHash: null,
        revokedAt,
        updatedAt: revokedAt,
      })
      .where(linkedLinks)
      .returning({ id: chatIdentityLinks.id });
  }
  await logActivity(tx, {
    companyId: endpoint.companyId,
    ...audit,
    action: "chat_github.removed",
    entityType: "tool_connection",
    entityId: endpoint.connectionId,
    details: { endpointId: endpoint.id, revokedLinkCount: revoked.length },
  });
}
