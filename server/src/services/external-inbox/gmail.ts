import type { ExternalInboxFetchResult, ExternalInboxFetchedItem } from "./catalog.js";
import { parseGogJson, runGog, type GogRunner } from "./gog.js";

/** Unread mail in the inbox from the last two weeks, unless overridden. */
export const DEFAULT_GMAIL_QUERY = "in:inbox is:unread newer_than:14d";
const GMAIL_MAX = 50;

type Json = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
}

function threadsFrom(parsed: unknown): { threads: Json[]; hasMore: boolean } {
  if (Array.isArray(parsed)) return { threads: parsed.filter(asRecord) as Json[], hasMore: false };
  const record = asRecord(parsed);
  if (!record) return { threads: [], hasMore: false };
  const list = Array.isArray(record.threads) ? record.threads : Array.isArray(record.results) ? record.results : [];
  const hasMore = record.has_more === true || record.hasMore === true || Boolean(str(record.nextPageToken));
  return { threads: list.filter(asRecord) as Json[], hasMore };
}

function parseDate(value: unknown): Date | null {
  const text = str(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function gmailThreadUrl(account: string, threadId: string) {
  return `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(threadId)}`;
}

export function mapGmailThread(account: string, thread: Json): ExternalInboxFetchedItem | null {
  const id = str(thread.id) ?? str(thread.threadId);
  if (!id) return null;
  const labels = Array.isArray(thread.labels) ? thread.labels.filter((l): l is string => typeof l === "string") : [];
  return {
    externalId: id,
    threadId: id,
    title: str(thread.subject) ?? "(no subject)",
    sender: str(thread.from),
    snippet: str(thread.snippet),
    url: gmailThreadUrl(account, id),
    receivedAt: parseDate(thread.internalDateIso) ?? parseDate(thread.date),
    payload: {
      labels,
      unread: labels.includes("UNREAD"),
      messageCount: typeof thread.messageCount === "number" ? thread.messageCount : null,
    },
  };
}

export async function fetchGmailInbox(
  account: string,
  options: { query?: string; run?: GogRunner } = {},
): Promise<ExternalInboxFetchResult> {
  const run = options.run ?? runGog;
  const query = options.query ?? process.env.PAPERCLIP_GMAIL_INBOX_QUERY?.trim() ?? DEFAULT_GMAIL_QUERY;
  const stdout = await run(["gmail", "search", query, "--max", String(GMAIL_MAX), "--json"], { account });
  const { threads, hasMore } = threadsFrom(parseGogJson(stdout));
  const items = threads.flatMap(thread => mapGmailThread(account, thread) ?? []);
  return { items, complete: !hasMore && threads.length < GMAIL_MAX };
}

/** The newest message in a thread, which a reply answers. */
export async function latestGmailMessageId(account: string, threadId: string, run: GogRunner = runGog) {
  const parsed = parseGogJson(await run(["gmail", "thread", "get", threadId, "--json"], { account }));
  const record = asRecord(parsed);
  const thread = asRecord(record?.thread) ?? record;
  const messages = Array.isArray(thread?.messages) ? thread.messages.filter(asRecord) as Json[] : [];
  const last = messages.at(-1);
  const id = last ? str(last.id) : null;
  if (!id) throw new Error("Could not find the newest message in that Gmail thread");
  return id;
}

export async function gmailArchive(account: string, threadId: string, run: GogRunner = runGog) {
  await run(["gmail", "thread", "modify", threadId, "--remove", "INBOX"], { account });
}

export async function gmailMarkRead(account: string, threadId: string, run: GogRunner = runGog) {
  await run(["gmail", "thread", "modify", threadId, "--remove", "UNREAD"], { account });
}

export async function gmailReply(account: string, threadId: string, body: string, run: GogRunner = runGog) {
  const messageId = await latestGmailMessageId(account, threadId, run);
  await run(["gmail", "reply", messageId, `--body=${body}`], { account, timeoutMs: 60_000 });
}
