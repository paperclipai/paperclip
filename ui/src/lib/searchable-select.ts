export function normalizeSearchText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface FuzzySearchField {
  text: string | null | undefined;
  weight?: number;
}

function searchWords(value: string): string[] {
  return normalizeSearchText(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

interface SubsequenceMatch {
  score: number;
  indices: number[];
}

function fuzzyWordSubsequenceMatch(
  word: string,
  token: string,
  used?: Uint8Array,
): SubsequenceMatch | null {
  if (token.length < 3) return null;

  let tokenIndex = 0;
  let firstIndex = -1;
  let lastIndex = -1;
  let gaps = 0;
  const indices: number[] = [];

  for (let wordIndex = 0; wordIndex < word.length && tokenIndex < token.length; wordIndex += 1) {
    if (used?.[wordIndex]) continue;
    if (word[wordIndex] !== token[tokenIndex]) continue;
    if (firstIndex === -1) {
      firstIndex = wordIndex;
    } else {
      gaps += wordIndex - lastIndex - 1;
    }
    lastIndex = wordIndex;
    indices.push(wordIndex);
    tokenIndex += 1;
  }

  if (tokenIndex !== token.length) return null;

  const spread = lastIndex - firstIndex + 1;
  if (spread > token.length * 2) return null;

  return {
    score: 32 + gaps * 2 + firstIndex + Math.max(0, word.length - token.length) * 0.5,
    indices,
  };
}

function rangeUnused(used: Uint8Array | undefined, start: number, length: number): boolean {
  if (!used) return true;
  for (let i = start; i < start + length; i += 1) {
    if (used[i]) return false;
  }
  return true;
}

function findUnusedSubstring(word: string, token: string, used?: Uint8Array): number {
  let fromIndex = 0;
  while (fromIndex <= word.length - token.length) {
    const idx = word.indexOf(token, fromIndex);
    if (idx < 0) return -1;
    if (rangeUnused(used, idx, token.length)) return idx;
    fromIndex = idx + 1;
  }
  return -1;
}

interface TokenMatchResult {
  score: number;
  wordIndex?: number;
  start?: number;
  length?: number;
  indices?: number[];
  consumeWordIndices?: number[];
}

function scoreTokenAgainstWords(
  words: readonly string[],
  token: string,
  usedPerWord?: readonly Uint8Array[],
): TokenMatchResult | null {
  if (!token) return { score: 0 };
  if (words.length === 0) return null;

  let best: TokenMatchResult | null = null;

  const consider = (candidate: TokenMatchResult) => {
    if (!best || candidate.score < best.score) {
      best = candidate;
    }
  };

  words.forEach((word, wordIndex) => {
    const used = usedPerWord?.[wordIndex];
    const orderPenalty = wordIndex * 0.05;
    if (word === token && rangeUnused(used, 0, word.length)) {
      consider({ score: orderPenalty, wordIndex, start: 0, length: word.length });
    } else if (word.startsWith(token) && rangeUnused(used, 0, token.length)) {
      consider({
        score: 8 + (word.length - token.length) * 0.25 + orderPenalty,
        wordIndex,
        start: 0,
        length: token.length,
      });
    } else {
      const substringIndex = findUnusedSubstring(word, token, used);
      if (substringIndex >= 0) {
        consider({
          score: 16 + substringIndex + (word.length - token.length) * 0.1 + orderPenalty,
          wordIndex,
          start: substringIndex,
          length: token.length,
        });
      } else {
        const sub = fuzzyWordSubsequenceMatch(word, token, used);
        if (sub !== null) {
          consider({
            score: sub.score + orderPenalty,
            wordIndex,
            indices: sub.indices,
          });
        }
      }
    }
  });

  // Only consider compact/initials across words that have not already been consumed by another token.
  const unusedWordIndices: number[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const used = usedPerWord?.[i];
    if (!used || rangeUnused(used, 0, words[i]!.length)) {
      unusedWordIndices.push(i);
    }
  }

  if (unusedWordIndices.length > 0) {
    const compactText = unusedWordIndices.map((i) => words[i]!).join("");
    const compactIndex = compactText.indexOf(token);
    if (compactIndex >= 0) {
      const consumeWordIndices: number[] = [];
      let offset = 0;
      const matchEnd = compactIndex + token.length;
      for (const wordIdx of unusedWordIndices) {
        const len = words[wordIdx]!.length;
        if (offset < matchEnd && offset + len > compactIndex) {
          consumeWordIndices.push(wordIdx);
        }
        offset += len;
      }
      consider({ score: 24 + compactIndex * 0.05, consumeWordIndices });
    }

    const initials = unusedWordIndices.map((i) => words[i]![0]).join("");
    if (token.length <= 4) {
      if (initials.startsWith(token)) {
        consider({
          score: 28 + (initials.length - token.length) * 0.25,
          consumeWordIndices: unusedWordIndices.slice(0, token.length),
        });
      } else {
        const initialsIndex = initials.indexOf(token);
        if (initialsIndex >= 0) {
          consider({
            score: 36 + initialsIndex,
            consumeWordIndices: unusedWordIndices.slice(initialsIndex, initialsIndex + token.length),
          });
        }
      }
    }
  }

  return best;
}

export function scoreFuzzyTextFields(fields: readonly FuzzySearchField[], query: string): number | null {
  const queryTokens = searchWords(query);
  if (queryTokens.length === 0) return 0;

  if (queryTokens.length === 1) {
    const token = queryTokens[0]!;
    let bestScore = Number.POSITIVE_INFINITY;
    fields.forEach((field, fieldIndex) => {
      const words = searchWords(field.text ?? "");
      const match = scoreTokenAgainstWords(words, token);
      if (match === null) return;
      bestScore = Math.min(bestScore, match.score + (field.weight ?? fieldIndex * 20));
    });
    return Number.isFinite(bestScore) ? bestScore : null;
  }

  // Multi-token queries: match longer/more specific tokens first and prevent overlapping
  // character reuse so e.g. "paperclipai/paperclip" cannot match "paperclipai/.github"
  // by matching both tokens against the single word "paperclipai".
  const normalizedQuery = normalizeSearchText(query);
  for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
    const field = fields[fieldIndex]!;
    if (normalizeSearchText(field.text ?? "") === normalizedQuery) {
      return field.weight ?? fieldIndex * 20;
    }
  }

  const orderedTokens = [...queryTokens].sort((a, b) => b.length - a.length);
  const fieldWords = fields.map((field) => searchWords(field.text ?? ""));
  const fieldUsed = fieldWords.map((words) => words.map((word) => new Uint8Array(word.length)));

  let totalScore = 0;

  for (const token of orderedTokens) {
    let bestFieldIndex = -1;
    let bestMatch: TokenMatchResult | null = null;
    let bestWeightedScore = Number.POSITIVE_INFINITY;

    fields.forEach((field, fieldIndex) => {
      const match = scoreTokenAgainstWords(fieldWords[fieldIndex]!, token, fieldUsed[fieldIndex]!);
      if (match === null) return;
      const weighted = match.score + (field.weight ?? fieldIndex * 20);
      if (weighted < bestWeightedScore) {
        bestWeightedScore = weighted;
        bestFieldIndex = fieldIndex;
        bestMatch = match;
      }
    });

    if (bestMatch === null || bestFieldIndex < 0) return null;

    const match: TokenMatchResult = bestMatch;
    const usedForField = fieldUsed[bestFieldIndex]!;
    if (match.wordIndex !== undefined) {
      const used = usedForField[match.wordIndex]!;
      if (match.start !== undefined && match.length !== undefined) {
        used.fill(1, match.start, match.start + match.length);
      } else if (match.indices) {
        for (const idx of match.indices) used[idx] = 1;
      }
    } else if (match.consumeWordIndices) {
      for (const wordIdx of match.consumeWordIndices) {
        usedForField[wordIdx]!.fill(1);
      }
    }

    totalScore += bestWeightedScore;
  }

  return totalScore;
}

export function scoreFuzzyTextMatch(text: string, query: string): number | null {
  return scoreFuzzyTextFields([{ text }], query);
}

export function fuzzyTextMatchesQuery(text: string, query: string): boolean {
  return scoreFuzzyTextMatch(text, query) !== null;
}

export interface SearchableProjectRepository {
  fullName: string;
  connections: readonly string[];
}

export interface PreparedProjectRepository {
  fullNameLower: string;
  ownerLower: string;
  repoNameLower: string;
  connectionsLower: string;
}

export function prepareProjectRepository(repo: SearchableProjectRepository): PreparedProjectRepository {
  const fullNameLower = repo.fullName.trim().toLowerCase();
  const slashIndex = fullNameLower.indexOf("/");
  const ownerLower = slashIndex >= 0 ? fullNameLower.slice(0, slashIndex) : "";
  const repoNameLower = slashIndex >= 0 ? fullNameLower.slice(slashIndex + 1) : fullNameLower;
  const connectionsLower = repo.connections.join(" ").trim().toLowerCase();
  return {
    fullNameLower,
    ownerLower,
    repoNameLower,
    connectionsLower,
  };
}

function scoreRepoNameSegment(repoNameLower: string, repoQuery: string): number | null {
  if (repoNameLower === repoQuery) return 0;
  if (repoNameLower.startsWith(repoQuery)) {
    return 100 + Math.min(repoNameLower.length - repoQuery.length, 99) * 0.01;
  }
  const subIndex = repoNameLower.indexOf(repoQuery);
  if (subIndex >= 0) {
    return 200 + Math.min(subIndex, 99) * 0.01 + Math.min(repoNameLower.length - repoQuery.length, 99) * 0.0001;
  }
  if (searchWords(repoQuery).length > 0) {
    const fuzzy = scoreFuzzyTextMatch(repoNameLower, repoQuery);
    if (fuzzy !== null) {
      return 250 + Math.min(fuzzy, 999) * 0.001;
    }
  }
  return null;
}

/**
 * Scores a prepared GitHub repository against a search query (lower is better, `null` = no match).
 *
 * Ranking tiers:
 * 1. Exact match on full `owner/repo` or repo name (`0`)
 * 2. Prefix match on repo name (`100+`)
 * 3. Substring / fuzzy match on repo name (`200+`)
 * 4. Owner/org-only, combined `owner repo`, or secondary connection metadata matches (`300+` / `400+`)
 *
 * Queries containing `/` strictly match the owner before `/` and repo name after `/`.
 */
export function scorePreparedProjectRepository(
  prepared: PreparedProjectRepository,
  query: string,
): number | null {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return 0;

  const slashIndex = normalizedQuery.indexOf("/");
  if (slashIndex >= 0) {
    const ownerQuery = normalizedQuery.slice(0, slashIndex).trim();
    const repoQuery = normalizedQuery.slice(slashIndex + 1).trim();

    let ownerScore = 0;
    if (ownerQuery) {
      if (prepared.ownerLower === ownerQuery) {
        ownerScore = 0;
      } else if (prepared.ownerLower.startsWith(ownerQuery)) {
        ownerScore = 10 + Math.min(prepared.ownerLower.length - ownerQuery.length, 99) * 0.01;
      } else {
        const ownerIdx = prepared.ownerLower.indexOf(ownerQuery);
        if (ownerIdx >= 0) {
          ownerScore = 20 + Math.min(ownerIdx, 99) * 0.01;
        } else {
          return null;
        }
      }
    }

    if (!repoQuery) {
      return ownerScore;
    }

    const repoScore = scoreRepoNameSegment(prepared.repoNameLower, repoQuery);
    if (repoScore === null) return null;
    return repoScore + ownerScore;
  }

  // Tier 1: exact match on full owner/repo or repo name
  if (prepared.fullNameLower === normalizedQuery || prepared.repoNameLower === normalizedQuery) {
    return 0;
  }

  // Tier 2 & 3: prefix, substring, or fuzzy match on repo name
  const repoNameScore = scoreRepoNameSegment(prepared.repoNameLower, normalizedQuery);
  if (repoNameScore !== null) {
    return repoNameScore;
  }

  // Tier 4a: owner/org-only match
  if (prepared.ownerLower) {
    if (prepared.ownerLower === normalizedQuery) return 300;
    if (prepared.ownerLower.startsWith(normalizedQuery)) {
      return 310 + Math.min(prepared.ownerLower.length - normalizedQuery.length, 99) * 0.01;
    }
    const ownerIdx = prepared.ownerLower.indexOf(normalizedQuery);
    if (ownerIdx >= 0) {
      return 320 + Math.min(ownerIdx, 99) * 0.01;
    }
  }

  // Tier 4b: multi-token match spanning owner + repo name (e.g. "paperclipai paperclip")
  const queryTokens = searchWords(normalizedQuery);
  if (queryTokens.length > 1) {
    const ownerAndRepoFuzzy = scoreFuzzyTextFields(
      [
        { text: prepared.repoNameLower, weight: 0 },
        { text: prepared.ownerLower, weight: 10 },
      ],
      normalizedQuery,
    );
    if (ownerAndRepoFuzzy !== null) {
      return 330 + Math.min(ownerAndRepoFuzzy, 999) * 0.001;
    }
  }

  // Tier 4c: secondary connection metadata match
  if (prepared.connectionsLower) {
    if (prepared.connectionsLower.includes(normalizedQuery)) {
      return 400;
    }
    if (queryTokens.length > 0) {
      const connectionFuzzy = scoreFuzzyTextMatch(prepared.connectionsLower, normalizedQuery);
      if (connectionFuzzy !== null) {
        return 420 + Math.min(connectionFuzzy, 999) * 0.001;
      }
    }
  }

  return null;
}

export function scoreProjectRepositoryMatch(
  repo: SearchableProjectRepository,
  query: string,
): number | null {
  return scorePreparedProjectRepository(prepareProjectRepository(repo), query);
}

/**
 * Scores and ranks items by `scoreItem(item)` (lower is better). When `keepUnmatched` is true
 * (e.g. server-filtered results where the server may have matched fields not present client-side),
 * unmatched items are preserved at the end in their original order.
 */
export function rankBySearchScore<T>(
  items: readonly T[],
  scoreItem: (item: T) => number | null,
  options?: { keepUnmatched?: boolean },
): T[] {
  const keepUnmatched = options?.keepUnmatched ?? false;
  const scored: Array<{ item: T; index: number; score: number }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const score = scoreItem(item);
    if (score === null) {
      if (!keepUnmatched) continue;
      scored.push({ item, index, score: Number.MAX_SAFE_INTEGER });
    } else {
      scored.push({ item, index, score });
    }
  }
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}
