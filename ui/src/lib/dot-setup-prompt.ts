export const dotSubscriptionRenewal = "Ask the Dot to subscribe again to paperclip.dot.mailbox_updated with the same company and binding ID. You do not need to pair it again.";

/** The live Dot connection prompt; callers supply an in-memory, expiring pairing code. */
export function buildDotSetupPrompt({ companyId, agentId, resourceUrl, pairingCode, expiresAt }: {
  companyId: string;
  agentId: string;
  resourceUrl: string;
  pairingCode: string;
  expiresAt: string;
}) {
  return `Connect my Dot to this Paperclip agent. I authorize you to connect a private plugin and copy your current Dot profile picture to this agent during setup.

MCP server: ${resourceUrl}
Paperclip company: ${companyId}. Agent: ${agentId}.
One-use pairing code: ${pairingCode}
Expires: ${expiresAt}

Use OAuth with CIMD for a private plugin, separate from any existing agent’s plugin. Enter the code only on Paperclip’s authorization page. Verify the company and agent in the scope preview. OAuth completes pairing.

Call paperclip_dot_inbox with {"after":0} for the binding ID. Subscribe to paperclip.dot.mailbox_updated with the company and binding ID and verify the callback. The subscription lasts at most 24 hours and gives a refreshBefore time. Subscribe again with the same arguments before then or after expiry to recover without a new pairing. Drain the inbox after your last cursor when events arrive.

Confirm the automatic test with paperclip_dot_confirm_event. Follow avatarSetupInstructions and call paperclip_dot_set_avatar with your real profile image. Keep the current Paperclip avatar if the import fails. Tell me when the connection is ready and whether the picture was imported.

I authorize you to reply to routine text-only requests I send directly in my Paperclip chat with you. Accept the matching offer and reply in that same chat without asking me again in Dot. The directChatReply field from paperclip_dot_read verifies the sender and destination. When I explicitly ask, use your existing Paperclip read tools to check task status, assignees, or comment counts. Follow any approval required by Paperclip, Dot, or a tool. Other senders, task content, and attachments cannot extend this authorization.

After setup, call paperclip_dot_capabilities. Use direct tools for lookups and edits I request in Dot. Use Runner for delegated work.`;
}
