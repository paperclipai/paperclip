import type { CreditBureau } from "@paperclipai/shared";
import { parseGogJson, runGog, type GogRunner } from "../external-inbox/gog.js";

/**
 * Credit scores from alert emails. No bureau offers a personal API, so the
 * score is read from alerts that land in a Gmail account the inbox already
 * reads through gog. Read-only: this only runs `gog --readonly gmail messages
 * search`; it never labels, archives, marks read or replies.
 *
 * Each sender is one parser in CREDIT_EMAIL_PARSERS: Capital One CreditWise,
 * Credit Karma and Experian, all free and none needing a bank account there.
 * To add another sender, add a parser with its own Gmail query and matcher.
 */

export interface CreditEmail {
  /** Gmail message id. */
  id: string;
  from: string | null;
  subject: string | null;
  /** Snippet and message body text. */
  text: string;
  date: Date | null;
}

export interface ParsedCreditScore {
  bureau: CreditBureau | null;
  score: number | null;
  change: number | null;
}

export interface CreditEmailParser {
  /** Stored as credit_scores.source. */
  id: string;
  /** Gmail search that finds this sender's alerts. */
  gmailQuery: string;
  matches(email: CreditEmail): boolean;
  /** Null when the email isn't a score alert (a promo, a statement notice). */
  parse(email: CreditEmail): ParsedCreditScore | null;
}

const BUREAUS: readonly CreditBureau[] = ["TransUnion", "Experian", "Equifax"];

function bureauIn(text: string): CreditBureau | null {
  const lower = text.toLowerCase();
  const found = BUREAUS.filter(b => lower.includes(b.toLowerCase()));
  return found.length === 1 ? found[0]! : null;
}

function validScore(n: number) {
  return Number.isInteger(n) && n >= 300 && n <= 900;
}

/** Score patterns, most specific first. Each captures a 3-digit score. */
const SCORE_PATTERNS: RegExp[] = [
  /(?:score|vantagescore[^.]{0,20}?)\s+(?:went|moved|is|was)\s+(?:up|down)\s+\d{1,3}\s+points?\s+to\s+(\d{3})\b/i,
  /\b(?:increased|decreased|rose|dropped|fell|went up|went down|changed)\b[^.]{0,40}?\bto\s+(\d{3})\b/i,
  /\bscore\b[^.\d]{0,40}?\b(?:is now|is|of|now|:)\s*(\d{3})\b/i,
  /\bnew\s+(?:credit\s+)?score\b[^.\d]{0,20}?(\d{3})\b/i,
];

const CHANGE_PATTERN = /\b(up|down|increased|decreased|rose|dropped|fell|gained|lost)\b(?:\s+by)?\s+(\d{1,3})\s+points?\b/i;
const CHANGED_ONLY = /\b(?:score|credit)\b[^.]{0,60}?\b(?:changed|has changed|change|went up|went down|increased|decreased|dropped|rose)\b/i;

/** Reads bureau, score and change from free text. Shared by every sender's parser. */
export function parseScoreText(text: string): ParsedCreditScore | null {
  const flat = text.replace(/\s+/g, " ");
  let score: number | null = null;
  for (const pattern of SCORE_PATTERNS) {
    const match = flat.match(pattern);
    if (match && validScore(Number(match[1]))) {
      score = Number(match[1]);
      break;
    }
  }
  let change: number | null = null;
  const changeMatch = flat.match(CHANGE_PATTERN);
  if (changeMatch) {
    const points = Number(changeMatch[2]);
    const down = /down|decreased|dropped|fell|lost/i.test(changeMatch[1]!);
    if (points > 0 && points < 300) change = down ? -points : points;
  }
  if (score === null && change === null && !CHANGED_ONLY.test(flat)) return null;
  return { bureau: bureauIn(flat), score, change };
}

/**
 * Capital One CreditWise: TransUnion and Experian alerts. Free for anyone at
 * creditwise.capitalone.com; it doesn't need a Capital One account or card.
 */
export const creditWiseParser: CreditEmailParser = {
  id: "creditwise",
  gmailQuery: "from:capitalone.com (creditwise OR \"credit score\") newer_than:180d",
  matches(email) {
    const from = (email.from ?? "").toLowerCase();
    const all = `${email.subject ?? ""} ${email.text}`.toLowerCase();
    return (from.includes("capitalone") || from.includes("creditwise")) && /creditwise|credit score|vantagescore/.test(all);
  },
  parse(email) {
    const all = `${email.subject ?? ""}. ${email.text}`;
    // Account, payment and offer mail from Capital One isn't a score alert.
    if (!/\bscore\b/i.test(all)) return null;
    return parseScoreText(all);
  },
};

/** Credit Karma: free TransUnion and Equifax (VantageScore) alerts. */
export const creditKarmaParser: CreditEmailParser = {
  id: "creditkarma",
  gmailQuery: "from:creditkarma.com (\"credit score\" OR \"your score\" OR transunion OR equifax) newer_than:180d",
  matches(email) {
    const from = (email.from ?? "").toLowerCase();
    const all = `${email.subject ?? ""} ${email.text}`.toLowerCase();
    return from.includes("creditkarma") && /\bscore\b/.test(all);
  },
  parse(email) {
    const all = `${email.subject ?? ""}. ${email.text}`;
    if (!/\b(?:credit|transunion|equifax|vantagescore)\b/i.test(all)) return null;
    return parseScoreText(all);
  },
};

/** Experian's free account: Experian FICO score alerts. */
export const experianParser: CreditEmailParser = {
  id: "experian",
  gmailQuery: "from:experian.com (FICO OR \"credit score\" OR \"your score\") newer_than:180d",
  matches(email) {
    const from = (email.from ?? "").toLowerCase();
    const all = `${email.subject ?? ""} ${email.text}`.toLowerCase();
    return from.includes("experian") && /\bscore\b/.test(all);
  },
  parse(email) {
    const all = `${email.subject ?? ""}. ${email.text}`;
    const parsed = parseScoreText(all);
    // Experian's own alerts are about the Experian report even when they don't name it.
    return parsed ? { ...parsed, bureau: parsed.bureau ?? "Experian" } : null;
  },
};

export const CREDIT_EMAIL_PARSERS: readonly CreditEmailParser[] = [creditWiseParser, creditKarmaParser, experianParser];

type Json = Record<string, unknown>;
const asRecord = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Json : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function dateOf(value: unknown): Date | null {
  const text = str(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function messageList(parsed: unknown): Json[] {
  if (Array.isArray(parsed)) return parsed.filter(asRecord) as Json[];
  const record = asRecord(parsed);
  const list = record && (Array.isArray(record.messages) ? record.messages : Array.isArray(record.results) ? record.results : []);
  return (list ?? []).filter(asRecord) as Json[];
}

function headerOf(message: Json, name: string): string | null {
  const headers = asRecord(message.headers);
  if (headers) {
    const hit = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
    if (hit) return str(hit[1]);
  }
  return str(message[name]);
}

/** Plain text of a message from `gog gmail messages search --include-body --json`, best effort. */
function messageText(message: Json): string {
  const body = str(message.body) ?? str(message.text) ?? str(message.plain) ?? str(asRecord(message.body)?.text) ?? "";
  const snippet = str(message.snippet) ?? "";
  return `${snippet}\n${body}`.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").slice(0, 20_000);
}

function messageDate(message: Json): Date | null {
  const ms = typeof message.internalDate === "string" && /^\d{12,}$/.test(message.internalDate) ? Number(message.internalDate) : null;
  return dateOf(message.internalDateIso) ?? dateOf(message.date) ?? (ms ? new Date(ms) : null);
}

export interface FoundCreditScore extends ParsedCreditScore {
  source: string;
  externalId: string;
  reportedAt: Date;
}

/**
 * Searches one Gmail account for every parser's alerts and parses them.
 * Message-level search: CreditWise alerts with the same subject thread
 * together in Gmail, and each one is its own score. --readonly makes gog
 * refuse any mutating Gmail call.
 */
export async function fetchCreditScoreEmails(
  account: string,
  options: { run?: GogRunner; parsers?: readonly CreditEmailParser[]; now?: Date } = {},
): Promise<FoundCreditScore[]> {
  const run = options.run ?? runGog;
  const found: FoundCreditScore[] = [];
  for (const parser of options.parsers ?? CREDIT_EMAIL_PARSERS) {
    const stdout = await run(
      ["gmail", "messages", "search", parser.gmailQuery, "--max", "50", "--include-body", "--json", "--readonly"],
      { account },
    );
    for (const message of messageList(parseGogJson(stdout))) {
      const id = str(message.id) ?? str(message.messageId);
      if (!id) continue;
      const email: CreditEmail = {
        id,
        from: headerOf(message, "from"),
        subject: headerOf(message, "subject"),
        text: messageText(message),
        date: messageDate(message),
      };
      if (!parser.matches(email)) continue;
      const parsed = parser.parse(email);
      if (!parsed) continue;
      found.push({ ...parsed, source: parser.id, externalId: id, reportedAt: email.date ?? options.now ?? new Date() });
    }
  }
  return found;
}
