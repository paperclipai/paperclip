import { and, desc, eq, sql } from "drizzle-orm";
import { authUsers, fastResponseRequests, issueComments, type Db } from "@paperclipai/db";
import type { CommentReaction, IssueCommentReferencedAttachment } from "@paperclipai/shared";
import type { ChatBootstrapTiming } from "./chat-bootstrap-timing.js";
import { loadCommentReactions } from "./comment-reactions.js";
import { enrichIssueCommentsWithDb } from "./issue-comment-enrichment.js";
import { conversationCommentLimit, recentReplyWindow, taskCommentLimit } from "./recent-comment-window.js";

/**
 * Tasks read at the same time by one chat bootstrap request. Shared per-issue
 * tables are batched ahead of this fan-out, so concurrency bounds top-level
 * parallel query waves against small database pools.
 */
export const ISSUE_CHAT_BOOTSTRAP_TASK_CONCURRENCY = 4;

type RawIssueCommentRow = typeof issueComments.$inferSelect;

export type IssueChatBootstrapCommentInput = {
  id: string;
  companyId: string;
  description?: string | null;
  conversationAgentId?: string | null;
};

export type EnrichedIssueChatBootstrapComment = Awaited<
  ReturnType<typeof enrichIssueCommentsWithDb>
>[number] & {
  reactions?: CommentReaction[];
  referencedAttachments?: IssueCommentReferencedAttachment[];
};

function buildIssueChatBootstrapCommentWindow(
  isConversation: boolean,
  comments: EnrichedIssueChatBootstrapComment[],
  convRecent: RawIssueCommentRow[],
  ordRecent: RawIssueCommentRow[],
) {
  if (isConversation) {
    return {
      conversation: true as const,
      comments,
      latestCommentId: comments[0]?.id ?? null,
      oldestCommentId: comments.at(-1)?.id ?? null,
      hasMore: convRecent.length > comments.length,
    };
  }
  const included = new Set(comments.map((comment) => comment.id));
  return {
    conversation: false as const,
    comments,
    latestCommentId: ordRecent[0]?.id ?? null,
    hasMore: ordRecent.some((comment) => !included.has(comment.id)),
  };
}

export type IssueChatBootstrapCommentWindow = ReturnType<
  typeof buildIssueChatBootstrapCommentWindow
>;

/**
 * Fetch bounded recent-comment windows across all readable issues in a single
 * batched lateral SQL query with inline integer LIMIT literals, then enrich
 * the deduplicated comment set in one batch pass through the canonical
 * comment-enrichment service.
 */
type IssueCommentSlices = {
  convRecent: RawIssueCommentRow[];
  ordRecent: RawIssueCommentRow[];
  ordHuman: RawIssueCommentRow[];
  ordFirst: RawIssueCommentRow[];
};

type RawIssueChatBootstrapCommentWindows = {
  uniqueIssues: IssueChatBootstrapCommentInput[];
  slicesByIssue: Map<string, IssueCommentSlices>;
  rawCommentsByIssue: Map<string, RawIssueCommentRow[]>;
  uniqueComments: RawIssueCommentRow[];
  knownGenuineUserIds: ReadonlySet<string>;
  knownFastResponseSourceByRequestKey: ReadonlyMap<string, string | null>;
};

export type ChatBootstrapCommentSidecarInputs = {
  swarmCandidateIssueIds: string[];
  swarmCandidateActorIds: string[];
  minSwarmCandidateCreatedAt: Date | null;
  redactionIssueIds: string[];
  commentIdsByIssue: Map<string, string[]>;
  minCreatedAtByIssue: Map<string, Date>;
};

async function readRawRecentCommentWindowsForIssues(
  db: Db,
  companyId: string,
  issues: readonly IssueChatBootstrapCommentInput[],
): Promise<RawIssueChatBootstrapCommentWindows> {
  const uniqueIssues: IssueChatBootstrapCommentInput[] = [];
  const seenIssueIds = new Set<string>();
  for (const issue of issues) {
    if (issue.companyId !== companyId || seenIssueIds.has(issue.id)) continue;
    seenIssueIds.add(issue.id);
    uniqueIssues.push(issue);
  }
  const slicesByIssue = new Map<string, IssueCommentSlices>(
    uniqueIssues.map((issue) => [
      issue.id,
      { convRecent: [], ordRecent: [], ordHuman: [], ordFirst: [] },
    ]),
  );
  const rawCommentsByIssue = new Map<string, RawIssueCommentRow[]>();
  const knownGenuineUserIds = new Set<string>();
  const knownFastResponseSourceByRequestKey = new Map<string, string | null>();
  if (uniqueIssues.length === 0) {
    return {
      uniqueIssues,
      slicesByIssue,
      rawCommentsByIssue,
      uniqueComments: [],
      knownGenuineUserIds,
      knownFastResponseSourceByRequestKey,
    };
  }

  const conversationIds: string[] = [];
  const ordinaryIds: string[] = [];
  const firstInstructionIds: string[] = [];
  for (const issue of uniqueIssues) {
    if (issue.conversationAgentId) {
      conversationIds.push(issue.id);
    } else {
      ordinaryIds.push(issue.id);
      if (!issue.description?.trim()) {
        firstInstructionIds.push(issue.id);
      }
    }
  }

  const branches = [];
  if (conversationIds.length > 0) {
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'conv_recent'::text as slice_kind, r.ord, r.id as comment_id
      from unnest(${sql.param(conversationIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id, row_number() over (order by ic.created_at desc, ic.id desc)::int as ord
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
        order by ic.created_at desc, ic.id desc
        limit ${sql.raw(String(conversationCommentLimit))}
      ) r
    `);
  }
  if (ordinaryIds.length > 0) {
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'ord_recent'::text as slice_kind, r.ord, r.id as comment_id
      from unnest(${sql.param(ordinaryIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id, row_number() over (order by ic.created_at desc, ic.id desc)::int as ord
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
        order by ic.created_at desc, ic.id desc
        limit ${sql.raw(String(taskCommentLimit))}
      ) r
    `);
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'ord_human'::text as slice_kind, 1::int as ord, r.id as comment_id
      from unnest(${sql.param(ordinaryIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
          and (ic.author_type = 'user' or (ic.author_type is null and ic.author_user_id is not null))
        order by ic.created_at desc, ic.id desc
        limit 1
      ) r
    `);
  }
  if (firstInstructionIds.length > 0) {
    branches.push(sql`
      select ti.issue_id::text as target_issue_id, 'ord_first'::text as slice_kind, 1::int as ord, r.id as comment_id
      from unnest(${sql.param(firstInstructionIds)}::uuid[]) as ti(issue_id)
      cross join lateral (
        select ic.id
        from ${issueComments} ic
        where ic.company_id = ${companyId}::uuid
          and ic.issue_id = ti.issue_id
          and (ic.author_type = 'user' or (ic.author_type is null and ic.author_user_id is not null))
        order by ic.created_at asc, ic.id asc
        limit 1
      ) r
    `);
  }

  const matchedRows = conversationIds.length === 1 && ordinaryIds.length === 0
    ? await db
        .select({
          targetIssueId: sql<string>`${conversationIds[0]!}::text`,
          sliceKind: sql<string>`'conv_recent'::text`,
          ord: sql<number>`1::int`,
          comment: issueComments,
          authorUserExists: sql<boolean>`${authUsers.id} is not null`,
          fastResponseSourceCommentId: fastResponseRequests.sourceCommentId,
        })
        .from(issueComments)
        .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
        .leftJoin(
          fastResponseRequests,
          and(
            eq(fastResponseRequests.companyId, issueComments.companyId),
            eq(fastResponseRequests.id, issueComments.fastResponseRequestId),
          ),
        )
        .where(
          and(
            eq(issueComments.companyId, companyId),
            eq(issueComments.issueId, conversationIds[0]!),
          ),
        )
        .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
        .limit(conversationCommentLimit)
    : branches.length > 0
      ? await db
          .select({
            targetIssueId: sql<string>`matched.target_issue_id`,
            sliceKind: sql<string>`matched.slice_kind`,
            ord: sql<number>`matched.ord`,
            comment: issueComments,
            authorUserExists: sql<boolean>`${authUsers.id} is not null`,
            fastResponseSourceCommentId: fastResponseRequests.sourceCommentId,
          })
          .from(issueComments)
          .innerJoin(
            sql`(${sql.join(branches, sql` union all `)}) as matched`,
            and(
              eq(issueComments.companyId, companyId),
              sql`${issueComments.id} = matched.comment_id`,
            ),
          )
          .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
          .leftJoin(
            fastResponseRequests,
            and(
              eq(fastResponseRequests.companyId, issueComments.companyId),
              eq(fastResponseRequests.id, issueComments.fastResponseRequestId),
            ),
          )
          .orderBy(sql`matched.target_issue_id asc`, sql`matched.slice_kind asc`, sql`matched.ord asc`)
      : [];

  for (const row of matchedRows) {
    if (row.authorUserExists && row.comment.authorUserId) {
      knownGenuineUserIds.add(row.comment.authorUserId);
    }
    if (row.comment.fastResponseRequestId) {
      knownFastResponseSourceByRequestKey.set(
        `${row.comment.companyId}:${row.comment.fastResponseRequestId}`,
        row.fastResponseSourceCommentId ?? null,
      );
    }
    const slices = slicesByIssue.get(row.targetIssueId);
    if (!slices) continue;
    if (row.sliceKind === "conv_recent") slices.convRecent.push(row.comment);
    else if (row.sliceKind === "ord_recent") slices.ordRecent.push(row.comment);
    else if (row.sliceKind === "ord_human") slices.ordHuman.push(row.comment);
    else if (row.sliceKind === "ord_first") slices.ordFirst.push(row.comment);
  }

  const combinedUniqueById = new Map<string, RawIssueCommentRow>();
  for (const issue of uniqueIssues) {
    const slices = slicesByIssue.get(issue.id)!;
    const rawWindow = issue.conversationAgentId
      ? recentReplyWindow(slices.convRecent, true)
      : [
          ...new Map(
            [...slices.ordFirst, ...slices.ordHuman, ...recentReplyWindow(slices.ordRecent, false)].map((comment) => [
              comment.id,
              comment,
            ]),
          ).values(),
        ];
    rawCommentsByIssue.set(issue.id, rawWindow);
    for (const comment of rawWindow) {
      if (!combinedUniqueById.has(comment.id)) {
        combinedUniqueById.set(comment.id, comment);
      }
    }
  }

  return {
    uniqueIssues,
    slicesByIssue,
    rawCommentsByIssue,
    uniqueComments: [...combinedUniqueById.values()],
    knownGenuineUserIds,
    knownFastResponseSourceByRequestKey,
  };
}

async function enrichRawRecentCommentWindows(
  db: Db,
  rawWindows: RawIssueChatBootstrapCommentWindows,
): Promise<Map<string, IssueChatBootstrapCommentWindow>> {
  const result = new Map<string, IssueChatBootstrapCommentWindow>();
  if (rawWindows.uniqueIssues.length === 0) return result;

  const enrichedList = await enrichIssueCommentsWithDb(db, rawWindows.uniqueComments, {
    knownGenuineUserIds: rawWindows.knownGenuineUserIds,
    knownFastResponseSourceByRequestKey: rawWindows.knownFastResponseSourceByRequestKey,
  });
  const enrichedById = new Map(enrichedList.map((comment) => [comment.id, comment] as const));

  for (const issue of rawWindows.uniqueIssues) {
    const slices = rawWindows.slicesByIssue.get(issue.id)!;
    const rawWindow = rawWindows.rawCommentsByIssue.get(issue.id)!;
    const comments = rawWindow.map((comment) => enrichedById.get(comment.id)!);
    result.set(
      issue.id,
      buildIssueChatBootstrapCommentWindow(
        Boolean(issue.conversationAgentId),
        comments,
        slices.convRecent,
        slices.ordRecent,
      ),
    );
  }

  return result;
}

function collectChatBootstrapCommentSidecarInputs(
  issues: readonly { id: string }[],
  rawCommentsByIssue: ReadonlyMap<string, readonly RawIssueCommentRow[]>,
  inputFactsFloorSlackMs = 60_000,
): ChatBootstrapCommentSidecarInputs {
  const swarmCandidateIssueIds: string[] = [];
  const swarmCandidateActorIds = new Set<string>();
  let minSwarmCandidateMs: number | null = null;
  const redactionIssueIds: string[] = [];
  const commentIdsByIssue = new Map<string, string[]>();
  const minCreatedAtByIssue = new Map<string, Date>();

  for (const issue of issues) {
    const comments = rawCommentsByIssue.get(issue.id) ?? [];
    if (comments.length > 0) {
      redactionIssueIds.push(issue.id);
      let minIssueCommentMs: number | null = null;
      let issueHasSwarmCandidate = false;
      for (const comment of comments) {
        const commentMs = comment.createdAt instanceof Date
          ? comment.createdAt.getTime()
          : Date.parse(String(comment.createdAt));
        if (Number.isFinite(commentMs)) {
          minIssueCommentMs = minIssueCommentMs === null ? commentMs : Math.min(minIssueCommentMs, commentMs);
        }
        if (comment.authorUserId && !comment.authorAgentId) {
          issueHasSwarmCandidate = true;
          swarmCandidateActorIds.add(comment.authorUserId);
          if (Number.isFinite(commentMs)) {
            minSwarmCandidateMs = minSwarmCandidateMs === null ? commentMs : Math.min(minSwarmCandidateMs, commentMs);
          }
        }
      }
      if (issueHasSwarmCandidate) {
        swarmCandidateIssueIds.push(issue.id);
      }
      if (minIssueCommentMs !== null) {
        minCreatedAtByIssue.set(issue.id, new Date(minIssueCommentMs - inputFactsFloorSlackMs));
      }
    }
    commentIdsByIssue.set(
      issue.id,
      comments.map((comment) => comment.id).sort(),
    );
  }

  return {
    swarmCandidateIssueIds,
    swarmCandidateActorIds: [...swarmCandidateActorIds],
    minSwarmCandidateCreatedAt: minSwarmCandidateMs !== null ? new Date(minSwarmCandidateMs - inputFactsFloorSlackMs) : null,
    redactionIssueIds,
    commentIdsByIssue,
    minCreatedAtByIssue,
  };
}

export async function readRecentCommentWindowsWithSidecarsForIssues<TSwarm, TRedactor, TFacts>(
  db: Db,
  companyId: string,
  issues: readonly IssueChatBootstrapCommentInput[],
  loaders: {
    loadSwarmMarkers: (inputs: ChatBootstrapCommentSidecarInputs) => Promise<TSwarm>;
    prepareRedactor: (inputs: ChatBootstrapCommentSidecarInputs) => Promise<TRedactor>;
    loadInputFacts: (inputs: ChatBootstrapCommentSidecarInputs) => Promise<TFacts>;
    loadReferencedAttachments?: (
      comments: ReadonlyArray<{ id: string; body: string }>,
    ) => Promise<Map<string, IssueCommentReferencedAttachment[]>>;
  },
  timing?: Pick<ChatBootstrapTiming, "timeSpanOnly">,
): Promise<{
  commentWindowsByIssue: Map<string, IssueChatBootstrapCommentWindow>;
  swarmMarkers: TSwarm;
  redactor: TRedactor;
  inputFacts: TFacts;
}> {
  const span = <T>(name: Parameters<ChatBootstrapTiming["timeSpanOnly"]>[0], work: () => Promise<T>) =>
    timing ? timing.timeSpanOnly(name, work) : work();
  const rawWindows = await span("comments.raw", () => readRawRecentCommentWindowsForIssues(db, companyId, issues));
  const inputs = collectChatBootstrapCommentSidecarInputs(
    rawWindows.uniqueIssues,
    rawWindows.rawCommentsByIssue,
  );
  const [enrichResult, swarmResult, redactorResult, factsResult, reactionsResult, referencedAttachmentsResult] = await Promise.allSettled([
    Promise.resolve().then(() => span("comments.enrich", () => enrichRawRecentCommentWindows(db, rawWindows))),
    Promise.resolve().then(() => span("comments.swarm", () => loaders.loadSwarmMarkers(inputs))),
    Promise.resolve().then(() => span("comments.redactor", () => loaders.prepareRedactor(inputs))),
    Promise.resolve().then(() => span("comments.input_facts", () => loaders.loadInputFacts(inputs))),
    loadCommentReactions(db, companyId, [...inputs.commentIdsByIssue.values()].flat()),
    loaders.loadReferencedAttachments
      ? Promise.resolve().then(() => loaders.loadReferencedAttachments!(rawWindows.uniqueComments))
      : Promise.resolve(new Map<string, IssueCommentReferencedAttachment[]>()),
  ]);
  if (enrichResult.status === "rejected") throw enrichResult.reason;
  if (swarmResult.status === "rejected") throw swarmResult.reason;
  if (redactorResult.status === "rejected") throw redactorResult.reason;
  if (factsResult.status === "rejected") throw factsResult.reason;
  if (reactionsResult.status === "rejected") throw reactionsResult.reason;
  if (referencedAttachmentsResult.status === "rejected") throw referencedAttachmentsResult.reason;
  for (const window of enrichResult.value.values()) {
    window.comments = window.comments.map((comment) => {
      const reactions = reactionsResult.value.get(comment.id);
      const referencedAttachments = referencedAttachmentsResult.value.get(comment.id);
      if (!reactions && !referencedAttachments) return comment;
      return {
        ...comment,
        ...(reactions ? { reactions } : {}),
        ...(referencedAttachments ? { referencedAttachments } : {}),
      };
    });
  }
  return {
    commentWindowsByIssue: enrichResult.value,
    swarmMarkers: swarmResult.value,
    redactor: redactorResult.value,
    inputFacts: factsResult.value,
  };
}

export function createChatBootstrapConcurrencyLimiter(concurrency: number) {
  const maxActive = Math.max(1, Math.floor(concurrency));
  let active = 0;
  let aborted = false;
  let abortError: unknown;
  const queue: Array<{ start: () => void; reject: (reason?: unknown) => void }> = [];
  const abortQueued = (error: unknown) => {
    if (!aborted) {
      aborted = true;
      abortError = error;
    }
    const pending = queue.splice(0, queue.length);
    for (const entry of pending) {
      entry.reject(abortError);
    }
  };
  const drain = () => {
    while (!aborted && active < maxActive && queue.length > 0) {
      queue.shift()!.start();
    }
  };
  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (aborted) {
        reject(abortError);
        return;
      }
      const start = () => {
        if (aborted) {
          reject(abortError);
          return;
        }
        active += 1;
        let promise: Promise<T>;
        try {
          promise = Promise.resolve(task());
        } catch (error) {
          active -= 1;
          abortQueued(error);
          reject(error);
          return;
        }
        promise.then(
          (value) => {
            active -= 1;
            resolve(value);
            drain();
          },
          (error) => {
            active -= 1;
            abortQueued(error);
            reject(error);
          },
        );
      };
      if (active < maxActive) start();
      else queue.push({ start, reject });
    });
}

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>) {
  if (items.length === 0) return [];
  const limit = createChatBootstrapConcurrencyLimiter(concurrency);
  return Promise.all(items.map((item) => limit(() => mapper(item))));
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
