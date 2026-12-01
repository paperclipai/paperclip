import type { FinanceInstitutionError } from "@paperclipai/shared";
import type { FetchedAccount, FetchedTransaction, FinanceFetch, FinanceFetchResult } from "./types.js";
import { cleanAccountName, cleanText, decimalString, maskFrom } from "./types.js";

/**
 * SimpleFIN Bridge (https://www.simplefin.org/protocol.html), read-only.
 *
 * The user links banks on SimpleFIN's site and gets a one-time Setup Token:
 * base64 of a claim URL. Claiming it (one POST) returns an Access URL with
 * basic-auth credentials in it. That Access URL is the only credential kept,
 * encrypted; it is never logged, returned or put in an error message.
 *
 * The protocol has no write operations; this client makes exactly two kinds
 * of request: the one-time claim POST and GET {accessUrl}/accounts.
 */

/** SimpleFIN asks clients to stay well under 24 requests a day; data updates about daily. */
export const SIMPLEFIN_HISTORY_DAYS = 90;
/**
 * One request may cover at most 90 days; a longer range is cut and SimpleFIN
 * adds "Requested date range exceeds limit of 90 days and was capped" to its
 * errors. Ask for 89 so clock drift between us and SimpleFIN never trips it.
 */
export const SIMPLEFIN_WINDOW_DAYS = 89;
/** How far back a one-time backfill walks, in SimpleFIN_WINDOW_DAYS windows. */
export const SIMPLEFIN_BACKFILL_DAYS = 365;

/** SimpleFIN's note that it shortened a request to 90 days. Informational, not a bank problem. */
export function isDateRangeCapNotice(message: string) {
  return /date range exceeds limit|range[^.]{0,40}was capped/i.test(message);
}

function allowedHost(hostname: string) {
  const host = hostname.toLowerCase();
  return host === "simplefin.org" || host.endsWith(".simplefin.org");
}

/** Only https URLs on simplefin.org, so a pasted token can't point the server somewhere else. */
function checkSimplefinUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`That doesn't look like a SimpleFIN ${what}`);
  }
  if (url.protocol !== "https:" || !allowedHost(url.hostname)) {
    throw new Error(`That ${what} isn't from SimpleFIN Bridge (simplefin.org)`);
  }
  return url;
}

/** A Setup Token is base64 of the claim URL. */
export function decodeSetupToken(token: string): URL {
  const compact = token.trim().replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) throw new Error("That doesn't look like a SimpleFIN Setup Token");
  const decoded = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").trim();
  return checkSimplefinUrl(decoded, "Setup Token");
}

/** POSTs once to the claim URL and returns the Access URL. A token can be claimed only once. */
export async function claimSetupToken(token: string, fetchImpl: FinanceFetch = fetch): Promise<string> {
  const claimUrl = decodeSetupToken(token);
  let response: Response;
  try {
    response = await fetchImpl(claimUrl.toString(), { method: "POST", headers: { "content-length": "0" } });
  } catch {
    throw new Error("Couldn't reach SimpleFIN to claim the Setup Token");
  }
  if (response.status === 403) {
    throw new Error("SimpleFIN refused that Setup Token. It may already be used: make a new one at SimpleFIN Bridge");
  }
  if (!response.ok) throw new Error(`SimpleFIN couldn't claim the Setup Token (HTTP ${response.status})`);
  const accessUrl = (await response.text()).trim();
  const parsed = checkSimplefinUrl(accessUrl, "Access URL");
  if (!parsed.username || !parsed.password) throw new Error("SimpleFIN returned an Access URL without credentials");
  return accessUrl;
}

/** Splits the Access URL's embedded credentials into a Basic header; fetch refuses URLs with credentials. */
function accessRequest(accessUrl: string, path: string) {
  const url = checkSimplefinUrl(accessUrl, "Access URL");
  const auth = Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64");
  url.username = "";
  url.password = "";
  const base = url.toString().replace(/\/+$/, "");
  return { url: new URL(`${base}${path}`), authorization: `Basic ${auth}` };
}

type SimplefinTransaction = {
  id?: unknown; posted?: unknown; amount?: unknown; description?: unknown; payee?: unknown; memo?: unknown;
  pending?: unknown; transacted_at?: unknown;
};
type SimplefinAccount = {
  id?: unknown; name?: unknown; currency?: unknown; balance?: unknown; "available-balance"?: unknown;
  "balance-date"?: unknown; org?: { name?: unknown; domain?: unknown } | null; conn_id?: unknown;
  transactions?: SimplefinTransaction[];
};
type SimplefinConnection = { conn_id?: unknown; name?: unknown; org_name?: unknown };
type SimplefinResponse = {
  errors?: unknown[];
  errlist?: Array<{ code?: unknown; msg?: unknown; conn_id?: unknown; account_id?: unknown }>;
  accounts?: SimplefinAccount[];
  connections?: SimplefinConnection[];
};

function epochDate(value: unknown): Date | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000);
}

/** The institutions Sebastian links, so an error string can be tied to one. */
const KNOWN_INSTITUTIONS = ["Merrill", "Bank of America", "Fidelity", "Schwab", "Chase", "Capital One"];

/** Ties each SimpleFIN error to an institution when it names one. */
export function simplefinInstitutionErrors(body: SimplefinResponse, institutions: string[]): FinanceInstitutionError[] {
  const names = [...new Set([...institutions, ...KNOWN_INSTITUTIONS].filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const connectionNames = new Map<string, string>();
  for (const connection of body.connections ?? []) {
    const id = cleanText(connection.conn_id, 200);
    const name = cleanText(connection.org_name ?? connection.name, 200);
    if (id && name) connectionNames.set(id, name);
  }
  const out: FinanceInstitutionError[] = [];
  const seen = new Set<string>();
  const add = (institution: string | null, message: string) => {
    if (isDateRangeCapNotice(message)) return;
    const key = `${institution ?? ""}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ institution, message });
  };
  for (const raw of body.errors ?? []) {
    const message = cleanText(raw, 500);
    if (!message) continue;
    const lower = message.toLowerCase();
    add(names.find(name => lower.includes(name.toLowerCase())) ?? null, message);
  }
  for (const item of body.errlist ?? []) {
    const message = cleanText(item.msg, 500);
    if (!message) continue;
    const conn = cleanText(item.conn_id, 200);
    const lower = message.toLowerCase();
    add((conn && connectionNames.get(conn)) ?? names.find(name => lower.includes(name.toLowerCase())) ?? null, message);
  }
  return out.slice(0, 50);
}

export function mapSimplefinAccount(account: SimplefinAccount, connectionNames: Map<string, string>): FetchedAccount | null {
  const providerAccountId = cleanText(account.id, 200);
  if (!providerAccountId) return null;
  const rawName = cleanText(account.name, 300) ?? "Account";
  const conn = cleanText(account.conn_id, 200);
  const fromConnection = conn ? connectionNames.get(conn) : undefined;
  const institution = cleanText(account.org?.name, 200) ?? fromConnection ?? cleanText(account.org?.domain, 200);
  const currencyRaw = cleanText(account.currency, 80) ?? "USD";
  const currency = /^[A-Za-z]{3}$/.test(currencyRaw) ? currencyRaw.toUpperCase() : currencyRaw;
  const transactions: FetchedTransaction[] = [];
  for (const txn of account.transactions ?? []) {
    const id = cleanText(txn.id, 300);
    const amount = decimalString(txn.amount);
    if (!id || amount === null) continue;
    const pending = txn.pending === true;
    const posted = epochDate(txn.posted);
    transactions.push({
      providerTransactionId: id,
      // Pending SimpleFIN transactions may report posted 0; fall back to when it happened.
      postedAt: posted ?? epochDate(txn.transacted_at),
      amount,
      currency,
      description: cleanText(txn.description, 1000),
      payee: cleanText(txn.payee, 300),
      memo: cleanText(txn.memo, 1000),
      pending,
    });
  }
  return {
    providerAccountId,
    name: cleanAccountName(rawName),
    institution,
    type: null,
    mask: maskFrom(rawName),
    currency,
    balance: decimalString(account.balance),
    availableBalance: decimalString(account["available-balance"]),
    balanceDate: epochDate(account["balance-date"]),
    transactions,
  };
}

/**
 * GET {accessUrl}/accounts?start-date=…[&end-date=…]&pending=1. The only data
 * call SimpleFIN offers. Pass until to read an older window (backfill); keep
 * until - since within SIMPLEFIN_WINDOW_DAYS.
 */
export async function fetchSimplefin(
  accessUrl: string,
  options: { since: Date; until?: Date; fetchImpl?: FinanceFetch },
): Promise<FinanceFetchResult> {
  const { url, authorization } = accessRequest(accessUrl, "/accounts");
  url.searchParams.set("start-date", String(Math.floor(options.since.getTime() / 1000)));
  if (options.until) url.searchParams.set("end-date", String(Math.floor(options.until.getTime() / 1000)));
  url.searchParams.set("pending", "1");
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url.toString(), {
      method: "GET",
      headers: { authorization, accept: "application/json" },
    });
  } catch {
    throw new Error("Couldn't reach SimpleFIN");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error("SimpleFIN no longer accepts this connection. Make a new Setup Token at SimpleFIN Bridge and paste it again");
  }
  if (response.status === 402) throw new Error("SimpleFIN says the subscription needs payment");
  if (!response.ok) throw new Error(`SimpleFIN returned HTTP ${response.status}`);
  let body: SimplefinResponse;
  try {
    body = await response.json() as SimplefinResponse;
  } catch {
    throw new Error("SimpleFIN returned something that isn't JSON");
  }
  const connectionNames = new Map<string, string>();
  for (const connection of body.connections ?? []) {
    const id = cleanText(connection.conn_id, 200);
    const name = cleanText(connection.org_name ?? connection.name, 200);
    if (id && name) connectionNames.set(id, name);
  }
  const accounts = (body.accounts ?? []).flatMap(account => {
    const mapped = mapSimplefinAccount(account, connectionNames);
    return mapped ? [mapped] : [];
  });
  const institutions = accounts.flatMap(account => account.institution ? [account.institution] : []);
  return { accounts, institutionErrors: simplefinInstitutionErrors(body, institutions) };
}
