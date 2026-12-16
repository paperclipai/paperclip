/**
 * Tasks read at the same time by one chat bootstrap request. Shared per-issue
 * tables are batched ahead of this fan-out, so concurrency bounds the remaining
 * per-task queries (comments, activity, recent runs).
 */
export const ISSUE_CHAT_BOOTSTRAP_TASK_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Resolve task references, keep the readable ones and read each in request
 * order. Missing, foreign and unreadable references are omitted without a
 * trace. The caller owns company scoping, authorization and the per-task
 * payloads, which must match the individual task endpoints. A task named twice
 * (by UUID and by identifier) is read once and returned under each reference.
 */
export async function readIssueChatBootstrapItems<TIssue extends { id: string; companyId: string }, TPayload extends object>(input: {
  companyId: string;
  refs: readonly string[];
  resolve?: (ref: string) => Promise<TIssue | null | undefined>;
  resolveBatch?: (refs: readonly string[]) => Promise<ReadonlyMap<string, TIssue>>;
  filterReadable: (issues: TIssue[]) => Promise<TIssue[]>;
  read?: (issue: TIssue) => Promise<TPayload>;
  readBatch?: (issues: TIssue[], concurrency: number) => Promise<ReadonlyMap<string, TPayload>>;
  concurrency?: number;
}): Promise<Array<{ ref: string } & TPayload>> {
  const concurrency = input.concurrency ?? ISSUE_CHAT_BOOTSTRAP_TASK_CONCURRENCY;
  let found: Array<{ ref: string; issue: TIssue }>;
  if (input.resolveBatch) {
    const resolvedByRef = await input.resolveBatch(input.refs);
    found = [];
    for (const ref of input.refs) {
      const issue = resolvedByRef.get(ref);
      if (issue && issue.companyId === input.companyId) {
        found.push({ ref, issue });
      }
    }
  } else {
    const resolve = input.resolve;
    if (!resolve) return [];
    const resolved = await mapWithConcurrency(input.refs, concurrency, async (ref) => {
      const issue = await resolve(ref);
      return issue && issue.companyId === input.companyId ? { ref, issue } : null;
    });
    found = resolved.filter((entry): entry is { ref: string; issue: TIssue } => entry !== null);
  }
  const issuesById = new Map<string, TIssue>();
  for (const entry of found) if (!issuesById.has(entry.issue.id)) issuesById.set(entry.issue.id, entry.issue);
  const readable = await input.filterReadable([...issuesById.values()]);
  if (readable.length === 0) return [];
  const payloads: ReadonlyMap<string, TPayload> = input.readBatch
    ? await input.readBatch(readable, concurrency)
    : new Map(
        await mapWithConcurrency(readable, concurrency, async (issue) => [issue.id, await input.read!(issue)] as const),
      );
  return found.flatMap(({ ref, issue }) => {
    const payload = payloads.get(issue.id);
    return payload ? [{ ref, ...payload }] : [];
  });
}
