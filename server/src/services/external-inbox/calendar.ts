import type { ExternalInboxFetchResult, ExternalInboxFetchedItem } from "./catalog.js";
import { parseGogJson, runGog, type GogRunner } from "./gog.js";

type Json = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
}

function startOf(event: Json): Date | null {
  const start = asRecord(event.start);
  const text = str(start?.dateTime) ?? str(start?.date) ?? str(event.start);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** An invite waits on the user when their own attendee row still says needsAction. */
export function mapCalendarInvite(account: string, event: Json): ExternalInboxFetchedItem | null {
  const id = str(event.id);
  if (!id) return null;
  const attendees: Json[] = Array.isArray(event.attendees)
    ? event.attendees.flatMap((a: unknown): Json[] => { const r = asRecord(a); return r ? [r] : []; })
    : [];
  const self = attendees.find(a => a.self === true)
    ?? attendees.find(a => str(a.email)?.toLowerCase() === account.toLowerCase());
  if (!self || self.responseStatus !== "needsAction") return null;
  const organizer = asRecord(event.organizer);
  const start = startOf(event);
  return {
    externalId: id,
    threadId: null,
    title: str(event.summary) ?? "(untitled event)",
    sender: str(organizer?.displayName) ?? str(organizer?.email),
    snippet: start ? `Starts ${start.toISOString()}` : null,
    url: str(event.htmlLink),
    receivedAt: event.created ? new Date(String(event.created)) : start,
    payload: { calendarId: "primary", start: start?.toISOString() ?? null, location: str(event.location) },
  };
}

export async function fetchCalendarInvites(account: string, run: GogRunner = runGog): Promise<ExternalInboxFetchResult> {
  const stdout = await run(["calendar", "events", "primary", "--json"], { account });
  const parsed = parseGogJson(stdout);
  const record = asRecord(parsed);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(record?.events) ? record.events : Array.isArray(record?.items) ? record.items : [];
  const items = list.flatMap(event => {
    const row = asRecord(event);
    return row ? mapCalendarInvite(account, row) ?? [] : [];
  });
  return { items, complete: true };
}

export async function calendarRespond(
  account: string,
  eventId: string,
  status: "accepted" | "declined" | "tentative",
  run: GogRunner = runGog,
) {
  await run(["calendar", "respond", "primary", eventId, `--status=${status}`], { account });
}
