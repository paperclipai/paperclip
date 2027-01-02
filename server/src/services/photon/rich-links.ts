export const MAX_PHOTON_LINK_PREVIEW_CARDS = 3;

const URL_CANDIDATE_PATTERN = /https:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCTUATION = new Set([".", ",", "!", "?", ";", ":", ">", "]", "}", "\"", "'"]);

function stripTrailingUrlPunctuation(candidate: string): string {
  let value = candidate;
  while (value.length > 0) {
    const last = value[value.length - 1]!;
    if (TRAILING_PUNCTUATION.has(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (value.match(/\(/g) ?? []).length;
      const closes = (value.match(/\)/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return value;
}

function isPublicHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (!lower || !lower.includes(".")) return false;
  if (lower.includes(":") || lower.startsWith("[") || lower.endsWith("]")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return false;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".home.arpa")
  ) {
    return false;
  }
  return true;
}

export function normalizeSafePhotonRichLinkUrl(candidate: string): string | null {
  const cleaned = stripTrailingUrlPunctuation(candidate.trim());
  if (!cleaned) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!isPublicHostname(parsed.hostname)) return null;
  return cleaned;
}

export function isStandalonePhotonRichLinkText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return normalizeSafePhotonRichLinkUrl(trimmed) === trimmed;
}

export function extractPhotonLinkPreviewUrls(
  text: string,
  maxCards = MAX_PHOTON_LINK_PREVIEW_CARDS,
): string[] {
  if (isStandalonePhotonRichLinkText(text)) return [];
  const matches = text.match(URL_CANDIDATE_PATTERN) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of matches) {
    const safeUrl = normalizeSafePhotonRichLinkUrl(match);
    if (!safeUrl || seen.has(safeUrl)) continue;
    seen.add(safeUrl);
    urls.push(safeUrl);
    if (urls.length > maxCards) return [];
  }
  return urls;
}
