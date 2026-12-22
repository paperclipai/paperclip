export type ProofWatchdogFindingKind = "claim" | "negative_claim";

export interface ProofWatchdogFinding {
  kind: ProofWatchdogFindingKind;
  term: string;
  reason: string;
}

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

const FENCE_RE = /```[\s\S]*?```/g;
const FILE_LINE_RE = /\b[A-Za-z0-9_./@-]+\.[A-Za-z][A-Za-z0-9]*:\d+\b/;
const PR_LINK_RE =
  /https?:\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\/pull\/\d+/;
const COMMIT_SHA_RE = /\b[0-9a-f]{7,40}\b/g;

const COMMAND_LINE_RE =
  /^\$\s+\S|^\s*(npm|npx|node|pnpm|yarn|git|grep|rg|ls|cat|curl|wget|bash|sh|zsh|python3?|taskpolicy|make|cargo|go|psql|gh|vitest|jest|timeout|find|xargs|echo|sed|awk|tsc|eslint)\b/;

const CUE_RE =
  /\b(won't|shouldn't|couldn't|can't|cannot|going to|about to|will|would|should|could|might|may|can|shall|tomorrow|later|next|soon)\b/gi;

const GOVERNING_GAP_RE =
  /^(?:be|been|being|get|gets|got|have|has|had|to|never|also|just|really|probably|likely|eventually|definitely|certainly|currently)$/i;

const MAX_GOVERNING_GAP_CHARS = 120;

interface ProofWatchdogClause {
  start: number;
  end: number;
}

interface ProofWatchdogSentence {
  start: number;
  end: number;
  isQuestion: boolean;
  clauses: ProofWatchdogClause[];
}

interface ProofWatchdogCue {
  start: number;
  end: number;
}

function escapeRegExp(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

function termRegex(term: string): RegExp {
  return new RegExp(`\\b${escapeRegExp(term)}\\b`, "gi");
}

function fenceContentLines(block: string): string[] {
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("```"));
}

function fencedBlockHasCommandAndOutput(block: string): boolean {
  const lines = fenceContentLines(block);
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (COMMAND_LINE_RE.test(lines[i])) return true;
  }
  return false;
}

function looksLikeCommitSha(token: string): boolean {
  return /\d/.test(token) && /[a-f]/.test(token);
}

function hasProof(body: string): boolean {
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(body)) !== null) {
    if (fencedBlockHasCommandAndOutput(match[0])) return true;
  }
  if (FILE_LINE_RE.test(body)) return true;
  if (PR_LINK_RE.test(body)) return true;
  COMMIT_SHA_RE.lastIndex = 0;
  while ((match = COMMIT_SHA_RE.exec(body)) !== null) {
    if (looksLikeCommitSha(match[0])) return true;
  }
  return false;
}

function buildSentence(
  body: string,
  start: number,
  end: number,
): ProofWatchdogSentence {
  const clauses: ProofWatchdogClause[] = [];
  let clauseStart = start;
  for (let i = start; i < end; i += 1) {
    if (body[i] === "," || body[i] === ";") {
      clauses.push({ start: clauseStart, end: i });
      clauseStart = i + 1;
    }
  }
  clauses.push({ start: clauseStart, end });
  return {
    start,
    end,
    isQuestion: body.slice(start, end).includes("?"),
    clauses,
  };
}

function splitSentences(body: string): ProofWatchdogSentence[] {
  const sentences: ProofWatchdogSentence[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "." || ch === "!" || ch === "?") {
      if (i > start) sentences.push(buildSentence(body, start, i + 1));
      start = i + 1;
    } else if (ch === "\n" && body[i + 1] === "\n") {
      if (i > start) sentences.push(buildSentence(body, start, i));
      start = i + 2;
      i += 1;
    }
  }
  if (start < body.length) {
    sentences.push(buildSentence(body, start, body.length));
  }
  return sentences;
}

function collectCues(body: string): ProofWatchdogCue[] {
  const cues: ProofWatchdogCue[] = [];
  CUE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CUE_RE.exec(body)) !== null) {
    cues.push({ start: match.index, end: match.index + match[0].length });
    if (match.index === CUE_RE.lastIndex) CUE_RE.lastIndex += 1;
  }
  return cues;
}

function sentenceIndexFor(
  sentences: ProofWatchdogSentence[],
  index: number,
): number {
  let lo = 0;
  let hi = sentences.length - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sentences[mid].start <= index) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

function clauseIndexFor(
  sentence: ProofWatchdogSentence,
  index: number,
): number {
  let lo = 0;
  let hi = sentence.clauses.length - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sentence.clauses[mid].start <= index) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

function isGovernedByFutureCue(
  body: string,
  cues: ProofWatchdogCue[],
  clause: ProofWatchdogClause,
  claimIndex: number,
): boolean {
  let lo = 0;
  let hi = cues.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].end <= claimIndex) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return false;
  const cue = cues[best];
  if (cue.start < clause.start) return false;
  const gap = body.slice(cue.end, claimIndex);
  if (gap.length > MAX_GOVERNING_GAP_CHARS) return false;
  return gap
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .every((token) => GOVERNING_GAP_RE.test(token));
}

function isAssertiveClaim(
  body: string,
  sentences: ProofWatchdogSentence[],
  cues: ProofWatchdogCue[],
  claimIndex: number,
): boolean {
  const sentenceIndex = sentenceIndexFor(sentences, claimIndex);
  if (sentenceIndex < 0) return true;
  const sentence = sentences[sentenceIndex];
  if (sentence.isQuestion) return false;
  const clauseIndex = clauseIndexFor(sentence, claimIndex);
  if (clauseIndex < 0) return true;
  return !isGovernedByFutureCue(
    body,
    cues,
    sentence.clauses[clauseIndex],
    claimIndex,
  );
}

export function detectUnprovenFactClaims(
  body: string,
): ProofWatchdogFinding[] {
  if (typeof body !== "string" || body.length === 0) return [];
  if (hasProof(body)) return [];

  const sentences = splitSentences(body);
  const cues = collectCues(body);
  const findings: ProofWatchdogFinding[] = [];
  const groups: Array<{
    terms: readonly string[];
    kind: ProofWatchdogFindingKind;
  }> = [
    { terms: CLAIM_TERMS, kind: "claim" },
    { terms: NEGATIVE_CLAIM_TERMS, kind: "negative_claim" },
  ];
  for (const { terms, kind } of groups) {
    for (const term of terms) {
      const re = termRegex(term);
      let match: RegExpExecArray | null;
      while ((match = re.exec(body)) !== null) {
        if (match.index === re.lastIndex) re.lastIndex += 1;
        if (!isAssertiveClaim(body, sentences, cues, match.index)) continue;
        findings.push({
          kind,
          term,
          reason: `${kind} "${term}" without same-comment proof`,
        });
      }
    }
  }
  return findings;
}
