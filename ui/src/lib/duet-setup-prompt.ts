export const DUET_ADDRESS = "claude.ai/duet";
export const DUET_URL = `https://${DUET_ADDRESS}`;
export const CLAUDE_CONNECTORS_URL = "https://claude.ai/customize/connectors";
export const DUET_PROMPT_AGENT = { name: "Claude Duet", src: "/brands/claude-color.svg" };
export const DUET_PICKUP_DESCRIPTION =
  `Paste and send in Duet, then return here for updates. If the tab is blocked, open ${DUET_ADDRESS}. If the offer changes or expires, refresh Paperclip. Copy again only if the same turn is waiting.`;

// User-entered labels and pairing codes stay out of these instructions.
export function duetVerificationPrompt(companyId: string, agentId: string) {
  const target = JSON.stringify({ companyId, agentId });
  return `Verify the Paperclip connector. First call paperclip_duet_capabilities and check that both IDs match ${target}. If a tool is missing, access is denied or either ID differs, stop and describe the problem. Only if both IDs match, call paperclip_duet_connect with ${target}. Confirm the same IDs in the result and tell me the company and agent names. Do not ask for credentials in chat. This is a connection check only. Do not create, accept or change work, or schedule a routine.

For future questions, use the direct Paperclip read tools and include a task link. For a requested task change, use the direct tool with a stable request ID. Reuse the same ID and arguments on retry. For work I delegate to you, use paperclip_duet_request_work on an existing eligible task or paperclip_duet_request_turn for new work. Follow the assignment instructions and return results to Paperclip. Use your own relevant tools with their existing permissions and approvals. Never switch identities to bypass a denial.`;
}

export function duetPickupPrompt(agentId: string, runId?: string) {
  // An offer can already exist while the inbox points to a different queued run.
  const target = runId
    ? `Only work on run ${runId}. Check paperclip_duet_inbox for updates to this run. If assignment.runId matches ${runId} in the capabilities response, use that assignment. If another assignment is active, stop. Tell me to wait for that work to finish, then check the original task or chat in Paperclip. Otherwise call paperclip_duet_pick_up with runId ${runId} even if the inbox shows a different run or no queued work.`
    : "Use the current assignment if present. Otherwise call paperclip_duet_inbox. If there is no pendingPickup, stop. Call paperclip_duet_pick_up with pendingPickup.runId.";
  return `Call paperclip_duet_capabilities. Unless agentId is ${agentId} and ready is true, stop and ask me to check the Claude Duet connection in Paperclip. ${target}

If the receipt is queued or running without an assignment, retry paperclip_duet_pick_up with the same runId for a short time. If still pending, stop and report that Paperclip recorded pickup and the assignment is pending. If the run ended, access was denied or the offer expired or changed, stop and report the status. In these cases ask me to refresh the original task or chat in Paperclip. A follow-up needs its own pickup prompt. Never switch to another run.

Read the assignment with paperclip_duet_read. Accept it with paperclip_duet_accept only if still offered. If already accepted, stop and report its status without duplicating work.

Use your own relevant tools with existing permissions. Check for corrections before finishing. Respect approvals and Stop. Follow the assignment’s completion instructions to return the result to the original Paperclip chat or task, then confirm what was saved. Reuse request IDs on retries and check unknown results before continuing. Do not start another turn, create another task or schedule a routine.`;
}
