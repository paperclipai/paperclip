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
  const target = runId
    ? `Only work on run ${runId}. If resuming a report or finish for this run in this conversation, resolve that step before any pickup, even if the run is no longer active. Otherwise, if assignment.runId matches ${runId} in the capabilities response, use that assignment. If another assignment is active, stop. Tell me to wait for that work to finish, then check the original task or chat in Paperclip. If there is no assignment, call paperclip_duet_pick_up with runId ${runId} directly.`
    : "Use the current assignment if present. Otherwise call paperclip_duet_inbox. If there is no pendingPickup, stop. Call paperclip_duet_pick_up with pendingPickup.runId.";
  return `Call paperclip_duet_capabilities. Unless agentId is ${agentId} and ready is true, stop and ask me to check the Claude Duet connection in Paperclip. ${target}

If the receipt is queued or running without an assignment, retry paperclip_duet_pick_up with the same runId for a short time. If still pending, stop and report that Paperclip recorded pickup and the assignment is pending. If the run ended, access was denied or the offer expired or changed, stop and report the status. In these cases ask me to refresh the original task or chat in Paperclip. A follow-up needs its own pickup prompt. Never switch to another run.

Read the assignment with paperclip_duet_read. If reconnecting, wait five seconds and repeat only that read. Use paperclip_duet_accept only if still offered. Never repeat accepted work. If already accepted without a step to resume in this conversation, stop and report its status.

Use your own tools with existing permissions. Respect corrections, approvals and Stop. Follow the assignment’s completion instructions. Use distinct stable requestIds for the report and finish. If a write response is missing or its status is pending, reserved or admitted, wait briefly and repeat only paperclip_duet_operation_status with the same assignmentId and requestId. If unsure of the IDs, stop. Only a completed finish confirms the turn ended. Do not start another turn, create another task or schedule a routine.`;
}
