/**
 * Pre-post proof watchdog detector (NOT-3718 T1 / NOT-5354).
 *
 * Pure function only: flags fact claims in a comment body that lack
 * same-comment proof. Wiring into addComment is T2 (NOT-5355); this
 * module must stay free of server dependencies so it can be tested and
 * tuned in isolation.
 */

export type ProofWatchdogFindingKind = "claim" | "negative_claim";

export interface ProofWatchdogFinding {
  kind: ProofWatchdogFindingKind;
  term: string;
  reason: string;
}

// Assertive, present or past claims. Multi-word phrases match flexibly
// across whitespace. Word boundaries keep "completed" away from "complete".
const CLAIM_TERMS: readonly string[] = [
  "done",
  "fixed",
  "passing",
  "passed",
  "works",
  "working",
  "measured",
  "verified",
  "green",
  "resolved",
  "shipped",
  "complete",
];

const NEGATIVE_CLAIM_TERMS: readonly string[] = [
  "none",
  "zero",
  "not reachable",
  "does not exist",
  "no occurrences",
];

// Proof patterns that clear the whole comment (the rule is same-comment proof).
const FENCE_RE = /```[\s\S]*?```/g;
const FILE_LINE_RE = /\b[A-Za-z0-9_./@-]+\.[A-Za-z][A-Za-z0-9]*:\d+\b/;
const PR_LINK_RE = /\/pull\/\d+/;
const COMMIT_SHA_RE = /\b[0-9a-f]{7,40}\b/;

// A line that looks like a shell command inside a fenced block.
const COMMAND_LINE_RE =
  /^\$\s+\S|^\s*(npm|npx|node|pnpm|yarn|git|grep|rg|ls|cat|curl|wget|bash|sh|zsh|python3?|taskpolicy|make|cargo|go|psql|gh|vitest|jest|timeout|find|xargs|echo|sed|awk|tsc|eslint)\b/;

// Future-tense / non-assertive markers that disqualify a nearby claim word.
const NON_ASSERTIVE_RE =
  /\b(will|won't|would|should|shouldn't|could|couldn't|might|may|can|can't|cannot|going to|about to|to be|later|tomorrow|next)\b[^.!?]*$/i;

function escapeRegExp(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

function termRegex(term: string): RegExp {
  return new RegExp(`\\b${escapeRegExp(term)}\\b`, "gi");
}

function fencedBlockHasCommandAndOutput(block: string): boolean {
  const lines = block.split("\n").filter((line) => line.trim().length > 0);
  // A bare fence pair contributes no lines; require command + at least
  // one further non-empty output line.
  if (lines.length < 2) return false;
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (COMMAND_LINE_RE.test(lines[i].trim())) return true;
  }
  return false;
}

function hasProof(body: string): boolean {
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(body)) !== null) {
    if (fencedBlockHasCommandAndOutput(match[0])) return true;
  }
  return (
    FILE_LINE_RE.test(body) ||
    PR_LINK_RE.test(body) ||
    COMMIT_SHA_RE.test(body)
  );
}

function sentenceStartsAt(body: string, index: number): number {
  let start = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = body[i];
    if (ch === "." || ch === "!" || ch === "?" || ch === "\n") {
      start = i + 1;
      break;
    }
  }
  return start;
}

function sentenceEndsAt(body: string, index: number): number {
  for (let i = index; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "." || ch === "!" || ch === "?" || ch === "\n") {
      return i;
    }
  }
  return body.length;
}

function isAssertiveClaimContext(lowerBody: string, matchIndex: number): boolean {
  const start = sentenceStartsAt(lowerBody, matchIndex);
  const end = sentenceEndsAt(lowerBody, matchIndex);
  const prefix = lowerBody.slice(start, matchIndex);
  // Questions are not claims.
  if (lowerBody.slice(matchIndex, end).includes("?")) return false;
  const sentence = lowerBody.slice(start, end + 1);
  if (sentence.trimEnd().endsWith("?")) return false;
  // Future-tense or conditional statements are not claims.
  if (NON_ASSERTIVE_RE.test(prefix)) return false;
  return true;
}

/**
 * Scan a comment body for fact claims without same-comment proof.
 *
 * Returns findings; never throws on odd input (empty, very long, or
 * non-string bodies return an empty list). Any single proof pattern in
 * the body clears the whole comment.
 */
export function detectUnprovenFactClaims(body: string): ProofWatchdogFinding[] {
  if (typeof body !== "string" || body.length === 0) return [];
  if (hasProof(body)) return [];

  const findings: ProofWatchdogFinding[] = [];
  const groups: Array<{ terms: readonly string[]; kind: ProofWatchdogFindingKind }> = [
    { terms: CLAIM_TERMS, kind: "claim" },
    { terms: NEGATIVE_CLAIM_TERMS, kind: "negative_claim" },
  ];
  for (const { terms, kind } of groups) {
    for (const term of terms) {
      const re = termRegex(term);
      let match: RegExpExecArray | null;
      while ((match = re.exec(body)) !== null) {
        if (match.index === re.lastIndex) re.lastIndex += 1;
        if (isAssertiveClaimContext(body, match.index)) {
          findings.push({
            kind,
            term,
            reason: `${kind} "${term}" without same-comment proof`,
          });
        }
      }
    }
  }
  return findings;
}
