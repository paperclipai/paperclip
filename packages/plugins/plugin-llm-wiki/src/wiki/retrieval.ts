const statusToken = /^[a-z][a-z0-9_-]{0,31}$/;
const stopWords = new Set(["and", "are", "can", "for", "from", "how", "the", "what", "when", "where", "which", "with"]);

export function indexedFrontmatter(contents: string) {
  if (!/^\uFEFF?---\r?\n/.test(contents)) return {};
  let status: string | undefined;
  for (const [text] of contents.slice(contents.indexOf("\n") + 1).matchAll(/[^\r\n]+/g)) {
    if (/^(---|\.\.\.)[ \t]*$/.test(text)) return status ? { status } : {};
    if (!text.startsWith("status:")) continue;
    const value = text.slice(7).trim();
    const token = value.replace(/^(['"])(.*)\1$/, "$2");
    if (status || !statusToken.test(token)) return {};
    status = token;
  }
  return {};
}

export function searchWords(query: string) {
  const words = new Set<string>();
  for (const [word] of query.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (word.length < 3 || word.length > 40 || stopWords.has(word)) continue;
    words.add(word);
    if (words.size === 8) break;
  }
  if (words.size === 1 && words.has(query.toLowerCase())) return [];
  return [...words];
}

export function withPageStatus<T extends { status?: unknown }>({ status, ...row }: T) {
  return typeof status === "string" && statusToken.test(status) ? { ...row, status } : row;
}

export function pageLabel(row: { path: string; title: string | null; status?: string }) {
  return row.path + (row.title ? ` - ${row.title}` : "") + (row.status ? ` [${row.status}]` : "");
}
