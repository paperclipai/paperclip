import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, chatActions, heartbeatRuns, issues } from "@paperclipai/db";
import { CHAT_COMPLETION_WAKE_REASON } from "../chat-completion-delivery.js";
import { parseObject } from "../../adapters/utils.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export type ClaimedRunRow = typeof heartbeatRuns.$inferSelect;
export type ClaimedAgentRow = typeof agents.$inferSelect;
export type ConversationIdentityRow = {
  conversationAgentId: string | null;
  conversationUserId: string | null;
};

export interface ClaimedRunPrefetchEntry {
  run: ClaimedRunRow;
  agent: ClaimedAgentRow;
  capturedAtMs: number;
}

export interface ClaimedRunPrefetchCache {
  capture: (run: ClaimedRunRow, agent: ClaimedAgentRow, nowMs?: number) => void;
  take: (
    runId: string,
    options: {
      nowMs?: number;
      nativeLeaseOwner?: boolean;
      nativeRestartRecovery?: boolean;
    },
  ) => ClaimedRunPrefetchEntry | null;
}

export function createClaimedRunPrefetchCache(options?: {
  maxEntries?: number;
  ttlMs?: number;
}): ClaimedRunPrefetchCache {
  const maxEntries = options?.maxEntries ?? 128;
  const ttlMs = options?.ttlMs ?? 1_000;
  const entries = new Map<string, ClaimedRunPrefetchEntry>();

  return {
    capture(run, agent, nowMs = Date.now()) {
      if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey) entries.delete(oldestKey);
      }
      entries.set(run.id, { run, agent, capturedAtMs: nowMs });
    },
    take(runId, opts) {
      const entry = entries.get(runId);
      if (!entry) return null;
      entries.delete(runId);
      const nowMs = opts.nowMs ?? Date.now();
      if (
        entry.run.id !== runId ||
        entry.run.status !== "running" ||
        opts.nativeLeaseOwner ||
        opts.nativeRestartRecovery ||
        nowMs - entry.capturedAtMs > ttlMs
      ) {
        return null;
      }
      return entry;
    },
  };
}

export function needsChatCompletionPreparation(run: Pick<ClaimedRunRow, "contextSnapshot">): boolean {
  const snapshot = parseObject(run.contextSnapshot);
  const wakeReason = readNonEmptyString(snapshot.wakeReason);
  if (wakeReason === "issue_children_completed" || wakeReason === CHAT_COMPLETION_WAKE_REASON) {
    return true;
  }
  return (
    Array.isArray(snapshot.chatCompletionDeliveryIds) &&
    snapshot.chatCompletionDeliveryIds.some((value) => typeof value === "string")
  );
}

export async function readIssueConversationIdentity(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<ConversationIdentityRow | null> {
  return db
    .select({
      conversationAgentId: issues.conversationAgentId,
      conversationUserId: issues.conversationUserId,
    })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
    .then((rows) => rows[0] ?? null);
}

export async function readWakeupActionIsFailedRunRetry(
  db: Db,
  wakeupRequestId: string | null,
): Promise<boolean> {
  if (!wakeupRequestId) return false;
  return db
    .select({ kind: chatActions.kind })
    .from(chatActions)
    .where(eq(chatActions.id, wakeupRequestId))
    .limit(1)
    .then((rows) => rows[0]?.kind === "failed_run_retry");
}

export type InitialRunAttemptResult =
  | { status: "suppressed" }
  | { status: "missing" }
  | {
      status: "ready";
      run: ClaimedRunRow;
      prefetchedAgent: ClaimedAgentRow | null;
      conversationIdentity: ConversationIdentityRow | null | undefined;
      wakeupActionIsFailedRunRetry: boolean | undefined;
    };

export async function loadInitialRunAttempt(params: {
  db: Db;
  runId: string;
  attemptStartedAtMs: number;
  nativeLeaseOwner?: boolean;
  nativeRestartRecovery?: boolean;
  prefetchCache: ClaimedRunPrefetchCache;
  getSchedulingSuppression: () => Promise<{ suppressed: boolean }>;
  releaseSuppressedRun: (runId: string) => Promise<void>;
  getRun: (runId: string) => Promise<ClaimedRunRow | null>;
  timeInitialWave: <T>(work: () => Promise<T>) => Promise<T>;
}): Promise<InitialRunAttemptResult> {
  const prefetched = params.prefetchCache.take(params.runId, {
    nowMs: params.attemptStartedAtMs,
    nativeLeaseOwner: params.nativeLeaseOwner,
    nativeRestartRecovery: params.nativeRestartRecovery,
  });

  if (prefetched) {
    const hintedContext = parseObject(prefetched.run.contextSnapshot);
    const hintedIssueId = readNonEmptyString(hintedContext.issueId);
    const hintedHasChatFailedRunRetryKey = Object.hasOwn(hintedContext, "chatFailedRunRetry");
    const [suppressionRes, runRes, conversationIdentityRes, failedRetryRes] = await params.timeInitialWave(() =>
      Promise.allSettled([
        params.getSchedulingSuppression(),
        params.getRun(params.runId),
        hintedIssueId
          ? readIssueConversationIdentity(params.db, prefetched.run.companyId, hintedIssueId)
          : Promise.resolve(null),
        !hintedHasChatFailedRunRetryKey
          ? readWakeupActionIsFailedRunRetry(params.db, prefetched.run.wakeupRequestId)
          : Promise.resolve(false),
      ]),
    );
    if (suppressionRes.status === "rejected") throw suppressionRes.reason;
    if (suppressionRes.value.suppressed) {
      await params.releaseSuppressedRun(params.runId);
      return { status: "suppressed" };
    }
    if (runRes.status === "rejected") throw runRes.reason;
    if (!runRes.value) return { status: "missing" };
    const freshRun = runRes.value;
    const freshContext = parseObject(freshRun.contextSnapshot);
    const freshIssueId = readNonEmptyString(freshContext.issueId);
    const matchesHintedIssue = freshIssueId === hintedIssueId;
    const matchesHintedWakeup = freshRun.wakeupRequestId === prefetched.run.wakeupRequestId;
    return {
      status: "ready",
      run: freshRun,
      prefetchedAgent: freshRun.agentId === prefetched.agent.id ? prefetched.agent : null,
      conversationIdentity:
        matchesHintedIssue && conversationIdentityRes.status === "fulfilled"
          ? conversationIdentityRes.value
          : undefined,
      wakeupActionIsFailedRunRetry:
        matchesHintedWakeup && failedRetryRes.status === "fulfilled"
          ? failedRetryRes.value
          : undefined,
    };
  }

  const [suppressionRes, runRes] = await params.timeInitialWave(() =>
    Promise.allSettled([params.getSchedulingSuppression(), params.getRun(params.runId)]),
  );
  if (suppressionRes.status === "rejected") throw suppressionRes.reason;
  if (suppressionRes.value.suppressed) {
    await params.releaseSuppressedRun(params.runId);
    return { status: "suppressed" };
  }
  if (runRes.status === "rejected") throw runRes.reason;
  if (!runRes.value) return { status: "missing" };
  return {
    status: "ready",
    run: runRes.value,
    prefetchedAgent: null,
    conversationIdentity: undefined,
    wakeupActionIsFailedRunRetry: undefined,
  };
}

export async function settleWorkspaceAndContextWave<TWorkspace, TIssue, TDeps, TSettings>(params: {
  loadWorkspaceSelection: () => Promise<TWorkspace>;
  loadIssueContext: () => Promise<TIssue>;
  loadDependencyReadiness: () => Promise<TDeps>;
  loadExperimentalSettings: () => Promise<TSettings>;
  shouldRefetchIssueContext: () => boolean;
}): Promise<{
  freshWorkspace: TWorkspace;
  issueContext: TIssue;
  issueDependencyReadiness: TDeps;
  experimentalInstanceSettings: TSettings;
}> {
  const [workspaceRes, issueContextRes, dependencyRes, settingsRes] = await Promise.allSettled([
    params.loadWorkspaceSelection(),
    params.loadIssueContext(),
    params.loadDependencyReadiness(),
    params.loadExperimentalSettings(),
  ]);
  if (workspaceRes.status === "rejected") throw workspaceRes.reason;
  if (issueContextRes.status === "rejected") throw issueContextRes.reason;
  if (dependencyRes.status === "rejected") throw dependencyRes.reason;
  if (settingsRes.status === "rejected") throw settingsRes.reason;

  let issueContext = issueContextRes.value;
  if (params.shouldRefetchIssueContext()) {
    issueContext = await params.loadIssueContext();
  }
  return {
    freshWorkspace: workspaceRes.value,
    issueContext,
    issueDependencyReadiness: dependencyRes.value,
    experimentalInstanceSettings: settingsRes.value,
  };
}
