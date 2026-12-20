import { LOW_TRUST_REVIEW_PRESET, type ExecutionContinuationEnvelope } from "@paperclipai/shared";

type Messages = ExecutionContinuationEnvelope["messages"];

const contextMarker = "\n\nGitHub message context:\n\n";

// Sponsored guests have no Paperclip user ID. Only use the sender from the
// GitHub wrapper for quarantined comments belonging to this issue.
function guestSenderId(entry: Messages[number], issueId: string, data: string): string | null {
  const trust = entry.sourceTrust;
  if (
    entry.authorType !== "system" || entry.authorId !== null ||
    !trust || typeof trust !== "object" ||
    !("preset" in trust) || trust.preset !== LOW_TRUST_REVIEW_PRESET ||
    !("disposition" in trust) || trust.disposition !== "quarantined" ||
    !("sourceIssueId" in trust) || trust.sourceIssueId !== issueId
  ) return null;

  try {
    const { repository, thread, sender, message } = JSON.parse(data);
    if (typeof repository !== "string" || !repository || typeof thread !== "string" || !thread ||
        typeof message !== "string" || typeof sender?.id !== "string" || !sender.id.trim()) return null;
    return sender.id;
  } catch {
    return null;
  }
}

export function compactGitHubReviewHistory(messages: Messages, issueId: string): Messages {
  const briefs = new Map<string, string>();
  const result = messages.slice();
  for (let index = messages.length - 1; index >= 0; index--) {
    const entry = messages[index]!;
    const { body } = entry;
    if (entry.deleted || entry.createdByRunId ||
        !(body.startsWith("You received a message on GitHub.") || body.startsWith("You were mentioned on GitHub."))) continue;

    const context = body.lastIndexOf(contextMarker);
    const start = body.indexOf("\n\n");
    const end = body.lastIndexOf("\n\n", context - 1);
    if (start < 0 || end <= start || context <= end) continue;
    const data = body.slice(context + contextMarker.length);
    if (!data.startsWith('{"repository":') || !data.endsWith("}") || data.includes("\n")) continue;

    const senderId = entry.authorType === "user" ? entry.authorId : guestSenderId(entry, issueId, data);
    if (!senderId) continue;
    const key = JSON.stringify([entry.authorType, senderId, entry.sourceTrust, body.slice(start, end)]);
    const original = briefs.get(key);
    if (!original) {
      briefs.set(key, entry.id);
      continue;
    }
    result[index] = {
      ...entry,
      body: body.slice(0, start) + `\n\n[Identical GitHub guidance in message ${original}]` + body.slice(end),
    };
  }
  return result;
}
