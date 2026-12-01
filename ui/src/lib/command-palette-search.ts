/**
 * Ranking for the ⌘K command palette.
 *
 * cmdk's built-in filter only scores the rendered text of each row, so a page
 * that is named differently from what people type ("settings" vs "General")
 * never shows up. The palette ranks its own entries here instead: every token
 * of the query must match the title, the context (the "where" line, such as an
 * agent's name) or a keyword, and the score prefers exact, prefix, word-start
 * and acronym hits over loose fuzzy ones.
 */

export type MatchRange = readonly [start: number, end: number];

export interface SearchableFields {
  title: string;
  context?: string | null;
  keywords?: readonly string[];
}

export interface PaletteMatch {
  score: number;
  titleRanges: MatchRange[];
  contextRanges: MatchRange[];
}

interface TokenMatch {
  score: number;
  ranges: MatchRange[];
}

const WORD_SEPARATOR = /[\s/›>·\-_.&,:()]/;

function wordStarts(text: string): number[] {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (WORD_SEPARATOR.test(text[i]!)) continue;
    if (i === 0 || WORD_SEPARATOR.test(text[i - 1]!)) starts.push(i);
  }
  return starts;
}

/** Score one query token against one piece of text (0–100), with the matched spans. */
export function matchToken(token: string, rawText: string | null | undefined): TokenMatch | null {
  if (!token || !rawText) return null;
  const text = rawText.toLowerCase();
  if (text === token) return { score: 100, ranges: [[0, token.length]] };
  if (text.startsWith(token)) {
    // Shorter titles win among prefix hits: "Settings" before "Settings sync".
    return { score: 90 - Math.min(8, (text.length - token.length) / 4), ranges: [[0, token.length]] };
  }
  const starts = wordStarts(text);
  for (const start of starts) {
    if (start > 0 && text.startsWith(token, start)) {
      return { score: 76, ranges: [[start, start + token.length]] };
    }
  }
  if (token.length >= 2) {
    // Acronym: "cos" → Chief of Staff, "hr" → Harness / Runtime.
    let t = 0;
    const ranges: MatchRange[] = [];
    for (const start of starts) {
      if (t < token.length && text[start] === token[t]) {
        ranges.push([start, start + 1]);
        t += 1;
      }
    }
    if (t === token.length) return { score: 68, ranges };
  }
  const index = text.indexOf(token);
  if (index >= 0 && token.length >= 2) return { score: 56, ranges: [[index, index + token.length]] };
  if (token.length < 2) return null;
  // Fuzzy subsequence, rewarded for consecutive runs and penalised for gaps.
  const ranges: MatchRange[] = [];
  let t = 0;
  let gaps = 0;
  let last = -1;
  for (let i = 0; i < text.length && t < token.length; i += 1) {
    if (text[i] !== token[t]) continue;
    if (last >= 0 && i !== last + 1) gaps += 1;
    const prev = ranges[ranges.length - 1];
    if (prev && prev[1] === i) ranges[ranges.length - 1] = [prev[0], i + 1];
    else ranges.push([i, i + 1]);
    last = i;
    t += 1;
  }
  if (t < token.length) return null;
  // Too scattered to be a deliberate match.
  if (gaps > Math.max(2, Math.floor(token.length / 2))) return null;
  return { score: Math.max(20, 44 - gaps * 6), ranges };
}

const CONTEXT_WEIGHT = 0.8;
const KEYWORD_WEIGHT = 0.7;

export function tokenizeQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Score an entry against the whole query; `null` when any token misses. */
export function scorePaletteEntry(query: string | readonly string[], fields: SearchableFields): PaletteMatch | null {
  const tokens = typeof query === "string" ? tokenizeQuery(query) : query;
  if (tokens.length === 0) return { score: 0, titleRanges: [], contextRanges: [] };
  let total = 0;
  const titleRanges: MatchRange[] = [];
  const contextRanges: MatchRange[] = [];
  for (const token of tokens) {
    const title = matchToken(token, fields.title);
    const context = matchToken(token, fields.context);
    let keywordScore = 0;
    for (const keyword of fields.keywords ?? []) {
      const hit = matchToken(token, keyword);
      if (hit && hit.score > keywordScore) keywordScore = hit.score;
    }
    const titleScore = title?.score ?? 0;
    const contextScore = (context?.score ?? 0) * CONTEXT_WEIGHT;
    const kwScore = keywordScore * KEYWORD_WEIGHT;
    const best = Math.max(titleScore, contextScore, kwScore);
    if (best === 0) return null;
    total += best;
    if (best === titleScore && title) titleRanges.push(...title.ranges);
    else if (best === contextScore && context) contextRanges.push(...context.ranges);
  }
  let score = total / tokens.length;
  // The whole phrase at the start of the title beats tokens scattered around it.
  const phrase = tokens.join(" ");
  if (tokens.length > 1 && fields.title.toLowerCase().startsWith(phrase)) score += 12;
  return { score, titleRanges: mergeRanges(titleRanges), contextRanges: mergeRanges(contextRanges) };
}

export function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: MatchRange[] = [];
  for (const range of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && range[0] <= prev[1]) merged[merged.length - 1] = [prev[0], Math.max(prev[1], range[1])];
    else merged.push(range);
  }
  return merged;
}

/** Split text into plain and highlighted parts for rendering. */
export function splitByRanges(text: string, ranges: readonly MatchRange[]): Array<{ text: string; match: boolean }> {
  if (ranges.length === 0) return [{ text, match: false }];
  const parts: Array<{ text: string; match: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), match: false });
    if (end > start) parts.push({ text: text.slice(start, end), match: true });
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

/** Most-recent-first list of palette picks, kept per company and person. */
export const PALETTE_RECENTS_LIMIT = 6;

export function paletteRecentsKey(companyId: string, userId: string | null | undefined) {
  return `paperclip:command-palette:recents:${companyId}:${userId ?? "anon"}`;
}

export function readPaletteRecents(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string").slice(0, PALETTE_RECENTS_LIMIT * 2) : [];
  } catch {
    return [];
  }
}

export function pushPaletteRecent(key: string, id: string): string[] {
  const next = [id, ...readPaletteRecents(key).filter((existing) => existing !== id)].slice(0, PALETTE_RECENTS_LIMIT * 2);
  try {
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Storage can be full or blocked; recents are a convenience only.
  }
  return next;
}
