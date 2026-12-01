import type { FinanceInstitutionError } from "@paperclipai/shared";

/** fetch, injectable for tests. Finance never calls a real institution in tests. */
export type FinanceFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface FetchedTransaction {
  providerTransactionId: string;
  postedAt: Date | null;
  amount: string;
  currency: string;
  description: string | null;
  payee: string | null;
  memo: string | null;
  pending: boolean;
}

export interface FetchedAccount {
  providerAccountId: string;
  name: string;
  institution: string | null;
  type: string | null;
  mask: string | null;
  currency: string;
  balance: string | null;
  availableBalance: string | null;
  balanceDate: Date | null;
  transactions: FetchedTransaction[];
}

export interface FinanceFetchResult {
  accounts: FetchedAccount[];
  institutionErrors: FinanceInstitutionError[];
}

export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

/** A finite decimal as a string with at most 4 places, or null. */
export function decimalString(value: unknown): string | null {
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "")
    : typeof value === "string" ? value.trim().replace(/,/g, "") : "";
  if (!/^-?\d{1,16}(\.\d+)?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  return frac ? `${whole}.${frac.slice(0, 4)}` : whole!;
}

/** Last 4 digits from an account number or a name like "Checking (...1234)". Never more. */
export function maskFrom(value: string | null | undefined): string | null {
  if (!value) return null;
  const runs = value.match(/\d{4,}/g);
  return runs?.length ? runs.at(-1)!.slice(-4) : null;
}

/** Replaces any run of 5+ digits (an account number) with its last 4, so full numbers are never stored. */
export function cleanAccountName(name: string): string {
  return name.replace(/\d{5,}/g, digits => `…${digits.slice(-4)}`);
}
