import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

type Messages = ExecutionContinuationEnvelope["messages"];

const contextMarker = "\n\nGitHub message context:\n\n";

export function compactGitHubReviewHistory(messages: Messages): Messages {
  const briefs = new Map<string, string>();
  const result = messages.slice();
  for (let index = messages.length - 1; index >= 0; index--) {
    const entry = messages[index]!;
    const { body } = entry;
    if (entry.deleted || entry.authorType !== "user" || entry.createdByRunId ||
        !(body.startsWith("You received a message on GitHub.") || body.startsWith("You were mentioned on GitHub."))) continue;

    const context = body.lastIndexOf(contextMarker);
    const start = body.indexOf("\n\n");
    const end = body.lastIndexOf("\n\n", context - 1);
    if (start < 0 || end <= start || context <= end) continue;
    const data = body.slice(context + contextMarker.length);
    if (!data.startsWith('{"repository":') || !data.endsWith("}") || data.includes("\n")) continue;

    const key = JSON.stringify([entry.authorId, entry.sourceTrust, body.slice(start, end)]);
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
