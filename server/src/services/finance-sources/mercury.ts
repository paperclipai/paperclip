import type { FetchedAccount, FetchedTransaction, FinanceFetch, FinanceFetchResult } from "./types.js";
import { cleanAccountName, cleanText, decimalString, maskFrom } from "./types.js";

/**
 * Mercury (Veto's business bank), read-only. Sebastian pastes a read-only API
 * token from Mercury's dashboard. Only two GET endpoints are used:
 *   GET /api/v1/accounts
 *   GET /api/v1/account/{id}/transactions
 * The token is kept encrypted and is never logged, returned or put in an error.
 * Account numbers come back from /accounts; only their last 4 are kept.
 */
export const MERCURY_API = "https://api.mercury.com/api/v1";
const PAGE = 500;
const MAX_PAGES = 10;

type MercuryAccount = {
  id?: unknown; name?: unknown; nickname?: unknown; accountNumber?: unknown; kind?: unknown; type?: unknown;
  status?: unknown; currentBalance?: unknown; availableBalance?: unknown;
};
type MercuryTransaction = {
  id?: unknown; amount?: unknown; bankDescription?: unknown; counterpartyName?: unknown; counterpartyNickname?: unknown;
  note?: unknown; externalMemo?: unknown; postedAt?: unknown; createdAt?: unknown; status?: unknown;
};

function isoDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function mercuryGet(path: string, token: string, fetchImpl: FinanceFetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`${MERCURY_API}${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
  } catch {
    throw new Error("Couldn't reach Mercury");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error("Mercury refused the API token. Make a new read-only token in Mercury → Settings → API tokens and paste it again");
  }
  if (response.status === 429) throw new Error("Mercury is rate-limiting requests; try again later");
  if (!response.ok) throw new Error(`Mercury returned HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error("Mercury returned something that isn't JSON");
  }
}

export function mapMercuryTransaction(txn: MercuryTransaction): FetchedTransaction | null {
  const id = cleanText(txn.id, 200);
  const amount = decimalString(txn.amount);
  const status = cleanText(txn.status, 40)?.toLowerCase() ?? null;
  // Failed and cancelled transactions never moved money.
  if (!id || amount === null || status === "failed" || status === "cancelled") return null;
  const note = cleanText(txn.note, 1000);
  const memo = cleanText(txn.externalMemo, 1000);
  return {
    providerTransactionId: id,
    postedAt: isoDate(txn.postedAt) ?? isoDate(txn.createdAt),
    amount,
    currency: "USD",
    description: cleanText(txn.bankDescription, 1000),
    payee: cleanText(txn.counterpartyName ?? txn.counterpartyNickname, 300),
    memo: [memo, note].filter(Boolean).join(" · ") || null,
    pending: status === "pending",
  };
}

export function mapMercuryAccount(account: MercuryAccount): Omit<FetchedAccount, "transactions"> | null {
  const id = cleanText(account.id, 200);
  if (!id) return null;
  const name = cleanText(account.nickname, 300) ?? cleanText(account.name, 300) ?? "Mercury account";
  return {
    providerAccountId: id,
    name: cleanAccountName(name),
    institution: "Mercury",
    type: cleanText(account.kind, 40) ?? cleanText(account.type, 40),
    mask: maskFrom(cleanText(account.accountNumber, 40)),
    currency: "USD",
    balance: decimalString(account.currentBalance),
    availableBalance: decimalString(account.availableBalance),
    balanceDate: new Date(),
  };
}

/** Lists accounts; used to check a pasted token before it is saved. */
export async function listMercuryAccounts(token: string, fetchImpl: FinanceFetch = fetch) {
  const body = await mercuryGet("/accounts", token, fetchImpl) as { accounts?: MercuryAccount[] };
  return (body.accounts ?? []).flatMap(account => {
    const mapped = mapMercuryAccount(account);
    return mapped ? [mapped] : [];
  });
}

export async function fetchMercury(
  token: string,
  options: { since: Date; fetchImpl?: FinanceFetch },
): Promise<FinanceFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const accounts = await listMercuryAccounts(token, fetchImpl);
  const start = options.since.toISOString().slice(0, 10);
  const out: FetchedAccount[] = [];
  for (const account of accounts) {
    const transactions: FetchedTransaction[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ start, limit: String(PAGE), offset: String(page * PAGE) });
      const body = await mercuryGet(
        `/account/${encodeURIComponent(account.providerAccountId)}/transactions?${query}`, token, fetchImpl,
      ) as { transactions?: MercuryTransaction[] };
      const batch = body.transactions ?? [];
      for (const txn of batch) {
        const mapped = mapMercuryTransaction(txn);
        if (mapped) transactions.push(mapped);
      }
      if (batch.length < PAGE) break;
    }
    out.push({ ...account, transactions });
  }
  return { accounts: out, institutionErrors: [] };
}
