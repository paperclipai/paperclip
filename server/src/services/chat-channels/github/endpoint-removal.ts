import { and, eq, ne } from "drizzle-orm";
import { chatIdentityLinks, type Db } from "@paperclipai/db";
import { logActivity } from "../../activity-log.js";
import type { ConnectionManagementContext } from "../../connection-management.js";
import { notifyChatCompanyAuthorityChange } from "../../chat-run-milestone-notifications.js";

export async function revokeGitHubEndpointIdentityLinks(
  tx: Db,
  endpoint: { id: string; companyId: string; connectionId: string },
  audit: ConnectionManagementContext["audit"],
) {
  // Revoke pending links too: a confirm that read the endpoint as active
  // before this removal would otherwise turn its pending row into a linked
  // row on an archived endpoint.
  const liveLinks = and(
    eq(chatIdentityLinks.companyId, endpoint.companyId),
    eq(chatIdentityLinks.endpointId, endpoint.id),
    ne(chatIdentityLinks.status, "revoked"),
  );
  // Register the authority-change intent before the write, per
  // rules/sleep-aware-background-work.mdc.
  const live = await tx
    .select({ id: chatIdentityLinks.id })
    .from(chatIdentityLinks)
    .where(liveLinks)
    .for("update");
  let revoked: { id: string }[] = [];
  if (live.length > 0) {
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
      .where(liveLinks)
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
