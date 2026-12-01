import type { ActivityEvent } from "@paperclipai/shared";

export function groupRecentActivity(events: readonly ActivityEvent[]) {
  const groups: { event: ActivityEvent; count: number }[] = [];
  for (const event of events) {
    const last = groups.at(-1);
    if (last && last.event.actorType === event.actorType && last.event.actorId === event.actorId
      && last.event.action === event.action && last.event.entityType === event.entityType
      && last.event.entityId === event.entityId) {
      last.count += 1;
    } else {
      groups.push({ event, count: 1 });
    }
  }
  return groups;
}

export function recentActivityTarget(
  event: ActivityEvent,
  names: ReadonlyMap<string, string>,
  titles: ReadonlyMap<string, string>,
): string | undefined {
  const key = `${event.entityType}:${event.entityId}`;
  if (event.entityType === "heartbeat_run" && typeof event.details?.agentId === "string") {
    return names.get(`agent:${event.details.agentId}`);
  }
  if (event.entityType !== "issue") return names.get(key) || titles.get(key);
  const { issueIdentifier, issueTitle } = event.details ?? {};
  const identifier = names.get(key) || (typeof issueIdentifier === "string" ? issueIdentifier.trim() : "");
  const title = titles.get(key) || (typeof issueTitle === "string" ? issueTitle.trim() : "");
  if (event.action === "issue.attachment_added" && identifier) return identifier;
  return title || identifier || undefined;
}

export function recentActivityVerb(event: ActivityEvent, verb: string, count: number, target?: string): string {
  if (event.action === "issue.attachment_added") {
    return `attached ${count === 1 ? "a file" : `${count} files`}${target ? " to" : ""}`;
  }
  const phrase = target ? verb : verb.replace(/\s+(?:to|from|on|for|of|in|with|at|by)$/, "");
  return count > 1 ? `${phrase} (×${count})` : phrase;
}
