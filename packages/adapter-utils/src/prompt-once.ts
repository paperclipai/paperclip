const FRESH_SESSION_HANDOFF_SCHEMA = "paperclip.native-session-handoff.v1";

const HANDOFF_WAKE_REQUEST_NOTE =
  "Entries with bodyInWakeRequest: true are quoted in full, under the same message ID, in the wake's current request section.";

export const CONTINUATION_HANDOFF_NOTE =
  "Messages with bodyInHandoff: true have the same ID and body as an entry in the Fresh session handoff. completedWorkInHandoff names the handoff entry that holds the completed-work summary: its ID, or entries[N] (its position in the handoff entries) when it has no ID.";
export const CONTINUATION_RESULT_NOTE =
  "resultInHumanResponses: true means the result is the one shown for that ID in humanResponses.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const SAVED_VALUE_KEYS = new Set(["result", "decision"]);

export function compactPromptData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => compactPromptData(item));
  if (!isPlainObject(value)) return value;
  const compacted: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (key === "updatedAt" && raw === value.createdAt) continue;
    if (SAVED_VALUE_KEYS.has(key)) {
      if (raw !== undefined) compacted[key] = raw;
      continue;
    }
    const item = compactPromptData(raw);
    if (item === null || item === undefined || item === false || item === "") continue;
    if (Array.isArray(item) && item.length === 0) continue;
    if (isPlainObject(item) && Object.keys(item).length === 0) continue;
    compacted[key] = item;
  }
  return compacted;
}

type HandoffEntry = Record<string, unknown>;
type ParsedHandoff = { lines: string[]; index: number; data: Record<string, unknown>; entries: HandoffEntry[] };

function parseHandoff(markdown: string): ParsedHandoff | null {
  const lines = markdown.split("\n");
  for (const [index, line] of lines.entries()) {
    try {
      const data = JSON.parse(line) as unknown;
      if (!isPlainObject(data) || data.schema !== FRESH_SESSION_HANDOFF_SCHEMA) continue;
      const entries = Array.isArray(data.entries) ? data.entries.filter(isPlainObject) : [];
      return { lines, index, data, entries };
    } catch {
      continue;
    }
  }
  return null;
}

function bodyOf(entry: HandoffEntry): string {
  return typeof entry.body === "string" ? entry.body.trim() : "";
}

export function renderFreshSessionHandoffOnce(
  markdown: string,
  wakeRequestBodies: ReadonlyMap<string, string>,
): string {
  const parsed = parseHandoff(markdown);
  if (!parsed) return markdown;
  let stubbed = false;
  const entries = parsed.entries.map((entry) => {
    const id = typeof entry.id === "string" ? entry.id : null;
    const body = bodyOf(entry);
    if (id && body && entry.truncated !== true && wakeRequestBodies.get(id) === body) {
      stubbed = true;
      const { body: _body, ...rest } = entry;
      return { ...rest, bodyInWakeRequest: true };
    }
    return entry;
  });
  const lines = [...parsed.lines];
  lines[parsed.index] = JSON.stringify(compactPromptData({ ...parsed.data, entries }));
  if (stubbed) lines.splice(parsed.index, 0, HANDOFF_WAKE_REQUEST_NOTE);
  return lines.join("\n");
}

export function freshSessionHandoffBodies(
  markdown: string,
  wakeRequestBodies: ReadonlyMap<string, string>,
): Map<string, { body: string; truncated: boolean }> {
  const bodies = new Map<string, { body: string; truncated: boolean }>();
  for (const [index, entry] of (parseHandoff(markdown)?.entries ?? []).entries()) {
    const id = typeof entry.id === "string" ? entry.id : null;
    const body = bodyOf(entry);
    if (!body) continue;
    if (id && entry.truncated !== true && wakeRequestBodies.get(id) === body) continue;
    bodies.set(id ?? `entries[${index}]`, { body, truncated: entry.truncated === true });
  }
  return bodies;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    isPlainObject(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item,
  );
}

export function referToShownBodies<
  Context extends { messages?: Array<Record<string, unknown>>; humanResponses?: unknown },
  Evidence extends { completedWork?: unknown; interactionOutcomes?: unknown },
>(
  requestContext: Context,
  evidence: Evidence,
  handoffBodies: ReadonlyMap<string, { body: string; truncated: boolean }>,
): { requestContext: Context; evidence: Record<string, unknown> } {
  const messages = Array.isArray(requestContext.messages) ? requestContext.messages.map((message) => {
    const id = typeof message.id === "string" ? message.id : null;
    const body = typeof message.body === "string" ? message.body.trim() : "";
    const shown = id ? handoffBodies.get(id) : undefined;
    if (!shown || shown.truncated || !body || shown.body !== body) return message;
    const { body: _body, ...rest } = message;
    return { ...rest, bodyInHandoff: true };
  }) : undefined;

  const { completedWork, interactionOutcomes, ...restEvidence } = evidence;
  const nextEvidence: Record<string, unknown> = { interactionOutcomes, ...restEvidence };
  const work = typeof completedWork === "string" ? completedWork.trim() : "";
  const workEntry = work
    ? [...handoffBodies.entries()].find(([, shown]) => !shown.truncated && shown.body === work)
    : undefined;
  if (workEntry) nextEvidence.completedWorkInHandoff = workEntry[0];
  else nextEvidence.completedWork = completedWork;

  const humanResults = new Map<string, string>();
  for (const response of Array.isArray(requestContext.humanResponses) ? requestContext.humanResponses : []) {
    if (isPlainObject(response) && typeof response.id === "string") {
      humanResults.set(response.id, canonical(compactPromptData(response.result)));
    }
  }
  if (Array.isArray(interactionOutcomes)) {
    nextEvidence.interactionOutcomes = interactionOutcomes.map((outcome) => {
      if (!isPlainObject(outcome) || typeof outcome.id !== "string" || !isPlainObject(outcome.result)) return outcome;
      const { version: _version, ...result } = outcome.result;
      if (humanResults.get(outcome.id) !== canonical(compactPromptData(result))) return outcome;
      const { result: _result, ...rest } = outcome;
      return { ...rest, resultInHumanResponses: true };
    });
  }
  return { requestContext: messages ? { ...requestContext, messages } : requestContext, evidence: nextEvidence };
}
