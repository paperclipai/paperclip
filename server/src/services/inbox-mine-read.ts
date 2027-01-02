import type { InboxSourceError } from "@paperclipai/shared";

type IssueRow = { id: string; parentId?: string | null; interruption?: unknown };
type RunRow = { id: string; issueId?: unknown; contextSnapshot?: unknown };
type ContextResult<I> = { issues: I[]; error?: InboxSourceError };
const CONTEXT_BATCH_SIZE = 100;

function isResolvedInterruption(issue: IssueRow): boolean {
  const interruption = issue.interruption;
  if (!interruption || typeof interruption !== "object" || Array.isArray(interruption)) return false;
  return (interruption as { state?: unknown }).state === "resolved";
}

export function inboxFailureIssueId(run: RunRow): string | null {
  if (typeof run.issueId === "string" && run.issueId) return run.issueId;
  const context = run.contextSnapshot;
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  for (const key of ["issueId", "taskId"] as const) {
    const value = (context as Record<string, unknown>)[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function failureIssueIds(runs: ReadonlyArray<RunRow>): string[] {
  return [...new Set(runs.map(inboxFailureIssueId).filter((id): id is string => Boolean(id)))].sort();
}

/** Compose canonical, authorized reads without a browser round trip between them. */
export async function readInboxMine<I extends IssueRow, R extends RunRow>(deps: {
  loadIssues(options?: { onPageRows?: (rows: ReadonlyArray<IssueRow>) => void }): Promise<I[]>;
  loadFailures(options?: { onCandidateRuns?: (runs: ReadonlyArray<RunRow>) => void }): Promise<R[]>;
  loadContext(ids: string[], projection: "index" | "rows"): Promise<I[]>;
  sourceError(error: unknown, source: "failures" | "context"): InboxSourceError;
}) {
  const loadContext = async (ids: string[], projection: "index" | "rows"): Promise<ContextResult<I>> => {
    try {
      const batches: string[][] = [];
      for (let offset = 0; offset < ids.length; offset += CONTEXT_BATCH_SIZE) {
        batches.push(ids.slice(offset, offset + CONTEXT_BATCH_SIZE));
      }
      const settled = await Promise.allSettled(batches.map((batch) => deps.loadContext(batch, projection)));
      const issues: I[] = [];
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
        issues.push(...result.value);
      }
      return { issues };
    } catch (error) {
      return { issues: [], error: deps.sourceError(error, "context") };
    }
  };
  let settleEarlyIssues!: (
    outcome: { ok: true; issues: ReadonlyArray<IssueRow> } | { ok: false },
  ) => void;
  const earlyIssuesPromise = new Promise<
    { ok: true; issues: ReadonlyArray<IssueRow> } | { ok: false }
  >((resolve) => {
    settleEarlyIssues = resolve;
  });
  const issuesPromise = deps.loadIssues({
    onPageRows: (rows) => settleEarlyIssues({ ok: true, issues: rows }),
  });
  issuesPromise.then(
    (issues) => settleEarlyIssues({ ok: true, issues }),
    () => settleEarlyIssues({ ok: false }),
  );
  let settleCandidates!: (outcome: { ok: true; runs: ReadonlyArray<RunRow> } | { ok: false }) => void;
  const candidatesPromise = new Promise<{ ok: true; runs: ReadonlyArray<RunRow> } | { ok: false }>((resolve) => {
    settleCandidates = resolve;
  });
  const failuresPromise = deps.loadFailures({
    onCandidateRuns: (runs) => settleCandidates({ ok: true, runs }),
  }).then(
    (runs) => ({ runs, error: undefined as InboxSourceError | undefined }),
    (error: unknown) => ({ runs: [] as R[], error: deps.sourceError(error, "failures") }),
  );
  failuresPromise.then(() => settleCandidates({ ok: false }));
  // Start each branch as soon as its own input arrives. Parent captions can
  // start as soon as the primary query returns page rows (overlapping Wave 3
  // enrichment), while rich failure reads do not wait for the primary task list.
  const parentsPromise: Promise<ContextResult<I>> = earlyIssuesPromise.then((outcome): Promise<ContextResult<I>> => {
    if (!outcome.ok) return Promise.resolve({ issues: [] as I[] });
    const loaded = new Set(outcome.issues.map((issue) => issue.id));
    const ids = [...new Set(outcome.issues.map((issue) => issue.parentId)
      .filter((id): id is string => typeof id === "string" && id.length > 0 && !loaded.has(id)))].sort();
    return loadContext(ids, "index");
  });
  const speculativeContextPromise = candidatesPromise.then((outcome) => {
    if (!outcome.ok) return null;
    const ids = failureIssueIds(outcome.runs);
    if (ids.length === 0 || ids.length > CONTEXT_BATCH_SIZE) return null;
    return { ids, result: loadContext(ids, "rows") };
  });
  const failureContextPromise = failuresPromise.then(async ({ runs }) => {
    const ids = failureIssueIds(runs);
    const speculative = await speculativeContextPromise;
    if (speculative) {
      const loaded = await speculative.result;
      const candidates = new Set(speculative.ids);
      if (!loaded.error && ids.every((id) => candidates.has(id))) {
        const wanted = new Set(ids.map((id) => id.toLowerCase()));
        return { issues: loaded.issues.filter((issue) => wanted.has(issue.id.toLowerCase())), ids };
      }
    }
    return { ...await loadContext(ids, "rows"), ids };
  });
  // Admission remains occupied until every started read settles, including when
  // the critical primary query fails while a failure read is still running.
  const results = await Promise.allSettled([
    issuesPromise, failuresPromise, parentsPromise, failureContextPromise,
  ]);
  const [issueResult, failuresResult, parentsResult, contextResult] = results;
  if (issueResult.status === "rejected") throw issueResult.reason;
  if (failuresResult.status === "rejected") throw failuresResult.reason;
  if (parentsResult.status === "rejected") throw parentsResult.reason;
  if (contextResult.status === "rejected") throw contextResult.reason;
  const issues = issueResult.value, failures = failuresResult.value;
  const parents = parentsResult.value, failureContext = contextResult.value;
  // A task that serves both roles keeps its canonical rich failure state.
  const context = new Map(parents.issues.map((issue) => [issue.id, issue]));
  for (const issue of failureContext.issues) context.set(issue.id, issue);
  const resolvedFailureIssueIds = new Set<string>();
  for (const issue of issues) {
    if (isResolvedInterruption(issue)) resolvedFailureIssueIds.add(issue.id);
  }
  for (const issue of context.values()) {
    if (isResolvedInterruption(issue)) resolvedFailureIssueIds.add(issue.id);
  }
  const failureRuns = failures.runs.filter((run) => {
    const issueId = inboxFailureIssueId(run);
    return !issueId || !resolvedFailureIssueIds.has(issueId);
  });
  return {
    issues,
    contextIssues: [...context.values()],
    failureRuns,
    failureIssueIds: failureContext.error ? [] : failureContext.ids,
    ...(failures.error ? { failureError: failures.error } : {}),
    ...(parents.error || failureContext.error ? { contextError: parents.error ?? failureContext.error } : {}),
  };
}
