/**
 * Finance: read-only bank data from SimpleFIN Bridge (personal institutions)
 * and Mercury (the business account). Nothing in Paperclip can move money,
 * pay, transfer or change anything at an institution.
 */
export const FINANCE_PROVIDERS = ["simplefin", "mercury", "mercury_personal"] as const;
export type FinanceProvider = (typeof FINANCE_PROVIDERS)[number];

/** Which Mercury token: "mercury" is the Work one, "mercury_personal" the Personal one. */
export const MERCURY_KINDS = ["work", "personal"] as const;
export type MercuryKind = (typeof MERCURY_KINDS)[number];

export function mercuryProvider(kind: MercuryKind = "work"): FinanceProvider {
  return kind === "personal" ? "mercury_personal" : "mercury";
}

export function isMercuryProvider(provider: string): provider is "mercury" | "mercury_personal" {
  return provider === "mercury" || provider === "mercury_personal";
}

export interface FinanceInstitutionError {
  /** The institution the error is about, when it could be told. */
  institution: string | null;
  message: string;
}

/** A connection's status. The SimpleFIN access URL and the Mercury token are never returned. */
export interface FinanceConnectionStatus {
  provider: FinanceProvider;
  connected: boolean;
  lastSyncedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  institutionErrors: FinanceInstitutionError[];
  accountCount: number;
}

/** Amounts are decimal strings (e.g. "1234.56") so they are exact. */
export interface FinanceAccount {
  id: string;
  provider: FinanceProvider;
  name: string;
  institution: string | null;
  type: string | null;
  /** Last 4 digits at most. */
  mask: string | null;
  currency: string;
  balance: string | null;
  availableBalance: string | null;
  balanceDate: string | null;
  syncedAt: string;
}

export interface FinanceTransaction {
  id: string;
  accountId: string;
  accountName: string;
  institution: string | null;
  postedAt: string | null;
  /** Negative for money out, positive for money in. */
  amount: string;
  currency: string;
  description: string | null;
  payee: string | null;
  memo: string | null;
  pending: boolean;
}

/** Credit bureaus a score alert can name. */
export const CREDIT_BUREAUS = ["TransUnion", "Experian", "Equifax"] as const;
export type CreditBureau = (typeof CREDIT_BUREAUS)[number];

/**
 * One credit score alert read from email (Capital One CreditWise today).
 * score is null when the email only said the score changed.
 */
export interface CreditScoreEntry {
  id: string;
  /** Which email parser read it, e.g. "creditwise". */
  source: string;
  bureau: CreditBureau | null;
  score: number | null;
  /** Points up (positive) or down (negative), when the email said. */
  change: number | null;
  reportedAt: string;
}

export interface CreditScoreSummary {
  /** Newest entry with a number, per bureau. */
  latest: CreditScoreEntry[];
  /** Newest first. */
  entries: CreditScoreEntry[];
  /** Gmail accounts read for alerts (the inbox's switched-on Gmail accounts). */
  gmailAccounts: number;
  lastSyncedAt: string | null;
  lastError: string | null;
}
