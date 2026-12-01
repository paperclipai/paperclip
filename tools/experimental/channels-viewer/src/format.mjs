export function formatIssueBody(issue) {
  const title = typeof issue?.title === "string" ? issue.title.trim() : "";
  const rawDesc = typeof issue?.description === "string" ? issue.description.trim() : "";
  if (!rawDesc) return title;
  let cleanedDesc = rawDesc;
  if (Array.isArray(issue?.blocks) && issue.blocks.length > 0) {
    cleanedDesc = cleanedDesc.replace(/```json\s+schema=[^\n]+\n[\s\S]*?```/g, "").trim();
    if (!cleanedDesc) return title;
  }
  const titlePrefix = title.replace(/…$/, "").trim();
  if (titlePrefix && cleanedDesc.startsWith(titlePrefix)) return cleanedDesc;
  return title ? `${title}\n\n${cleanedDesc}` : cleanedDesc;
}

export function stripRedundantSchemaFences(bodyText, blocks) {
  const text = typeof bodyText === "string" ? bodyText : "";
  if (!Array.isArray(blocks) || blocks.length === 0) return text;
  const stripped = text.replace(/```json\s+schema=[^\n]+\n[\s\S]*?```/g, "").trim();
  return stripped || text;
}

export function resolveSpeakerLabel(actorProfile, fallbackType, fallbackAgentId) {
  if (typeof actorProfile === "string" && actorProfile.trim()) return actorProfile.trim();
  if (fallbackType === "agent" || fallbackAgentId) return "agent";
  if (fallbackType === "system") return "system";
  return "board";
}

export function parseEventSeq(cursor) {
  if (typeof cursor !== "string") return 0;
  const m = /^evt_(\d+)$/.exec(cursor.trim());
  return m ? Number.parseInt(m[1], 10) : 0;
}

export function parseIssueNumber(identifier) {
  const m = /-(\d+)$/.exec(String(identifier || ""));
  return m ? Number.parseInt(m[1], 10) : 0;
}

export async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = idx++;
      if (current >= items.length) break;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}
