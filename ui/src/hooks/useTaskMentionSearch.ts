import { useEffect, useState } from "react";
import { COMPANY_SEARCH_MAX_QUERY_LENGTH, normalizeIssueIdentifier } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import type { MentionOption } from "@/components/MarkdownEditor";
import { buildIssueMentionOptions } from "@/lib/company-members";

interface TaskMatches {
  companyId: string;
  query: string;
  options: MentionOption[];
  failed: boolean;
  pending: false;
}

const NO_SEARCH = { options: [], pending: false, failed: false };
const PENDING_SEARCH = { ...NO_SEARCH, pending: true };

// Keep transient draft searches local to the editor. The shared recent-task
// pool remains available immediately, including while offline.
export function useTaskMentionSearch(companyId: string | null | undefined, query: string) {
  const [matches, setMatches] = useState<TaskMatches | null>(null);
  const enabled = !!companyId && query.length >= 2 && query.length <= COMPANY_SEARCH_MAX_QUERY_LENGTH;
  useEffect(() => {
    if (!enabled) {
      setMatches(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const rows = await issuesApi.listCompact(companyId, {
          projection: "index",
          q: query,
          limit: 20,
          includeRoutineExecutions: true,
        }, { signal });
        if (!signal.aborted) setMatches({ companyId, query, options: buildIssueMentionOptions(rows), pending: false, failed: false });
      } catch {
        if (!signal.aborted) setMatches({ companyId, query, options: [], pending: false, failed: true });
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [companyId, enabled, query]);

  const result = matches?.companyId === companyId && matches?.query === query ? matches : null;
  return result ?? (enabled ? PENDING_SEARCH : NO_SEARCH);
}

export function filterMentionOptions(
  mentions: MentionOption[] | undefined,
  search: ReturnType<typeof useTaskMentionSearch>,
  query: string,
  currentIssueId: string | null | undefined,
  limit: number,
) {
  const directory: MentionOption[] = [];
  const tasks = new Map<string, MentionOption>();
  const identifier = normalizeIssueIdentifier(query);
  let exact: MentionOption | undefined;
  // The search API also finds matches in descriptions and comments. Only
  // suggest tasks whose visible identifier or title matches the typed text.
  for (const options of [search.options, mentions]) {
    for (const option of options ?? []) {
      const name = option.name.toLowerCase();
      if (!name.includes(query)) continue;
      if (option.kind !== "issue") {
        if (directory.length < limit) directory.push(option);
        continue;
      }
      if (currentIssueId && option.issueId === currentIssueId) continue;
      if (tasks.has(option.id)) continue;
      tasks.set(option.id, option);
      if (identifier && option.issueIdentifier === identifier) exact = option;
    }
  }
  // While looking up PAP-42, Enter must not select a recent PAP-421.
  if (identifier && search.pending && !exact) return [];
  // Keep a few tasks in the first screenful, even in a large directory.
  if (exact) tasks.delete(exact.id);
  const results = Array.from(tasks.values());
  directory.splice(3, 0, ...results.splice(0, 3));
  if (exact) directory.unshift(exact);
  return directory.concat(results).slice(0, limit);
}
