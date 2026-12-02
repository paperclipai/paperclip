import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  channels,
  companies,
  issueComments,
  issueLabels,
  issues,
  labels,
  primeDatabaseWorkTransactionId,
  projects,
} from "@paperclipai/db";
import type {
  BoardEventView,
  CommentView,
  HeadlessIssueView,
  IssuePriority,
  IssueScope,
  IssueStatus,
  SchemaBlock,
} from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import {
  createActivityDetailsRedactor,
  logActivitiesBatch,
  publishActivity,
  type ActivityPublication,
  type LogActivityInput,
} from "./activity-log.js";
import {
  appendBoardEvents,
  assertChannelAccess,
  assertProjectReadAccess,
  buildNextIssueCounterSql,
  enforceHeadlessScopes,
  loadHeadlessIssueView,
  publishCommittedBoardEvent,
  resolveProjectReference,
  serializeCommentView,
  serializeCreatedHeadlessIssueView,
  touchChannelsLastActivity,
  type AppendBoardEventInput,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";

const MAX_COALESCED_BATCH_SIZE = 64;

interface PendingEntry<TItem, TResult> {
  item: TItem;
  resolve: (value: TResult) => void;
  reject: (reason: unknown) => void;
}

interface CompanyBatchQueue<TItem, TResult> {
  inFlight: boolean;
  pending: Array<PendingEntry<TItem, TResult>>;
}

function createAdaptiveCompanyBatcher<TItem, TResult>(
  runBatch: (
    db: Db,
    companyId: string,
    entries: Array<PendingEntry<TItem, TResult>>,
    allowFallback: boolean,
  ) => Promise<void>,
) {
  const queuesByDb = new WeakMap<
    object,
    Map<string, CompanyBatchQueue<TItem, TResult>>
  >();

  const drain = async (
    db: Db,
    companyId: string,
    companyQueues: Map<string, CompanyBatchQueue<TItem, TResult>>,
    queue: CompanyBatchQueue<TItem, TResult>,
  ): Promise<void> => {
    if (queue.inFlight) return;
    queue.inFlight = true;
    try {
      while (queue.pending.length > 0) {
        const batch = queue.pending.splice(0, MAX_COALESCED_BATCH_SIZE);
        await runBatch(db, companyId, batch, batch.length > 1);
      }
    } finally {
      queue.inFlight = false;
      if (queue.pending.length === 0) {
        companyQueues.delete(companyId);
      } else {
        void drain(db, companyId, companyQueues, queue);
      }
    }
  };

  return (db: Db, companyId: string, item: TItem): Promise<TResult> => {
    let companyQueues = queuesByDb.get(db);
    if (!companyQueues) {
      companyQueues = new Map();
      queuesByDb.set(db, companyQueues);
    }
    let queue = companyQueues.get(companyId);
    if (!queue) {
      queue = { inFlight: false, pending: [] };
      companyQueues.set(companyId, queue);
    }
    return new Promise<TResult>((resolve, reject) => {
      queue.pending.push({ item, resolve, reject });
      if (!queue.inFlight) {
        void drain(db, companyId, companyQueues, queue);
      }
    });
  };
}

export interface ChannelPostBatchDeps {
  ensureChannel: (
    dbOrTx: DbOrTx,
    companyId: string,
    actor: HeadlessActorContext,
    input: { path: string },
    opts?: { publications?: ActivityPublication[] },
  ) => Promise<typeof channels.$inferSelect>;
  ensureCompanyTagLabels: (
    tx: DbOrTx,
    companyId: string,
    tagNames: string[],
  ) => Promise<Array<{ id: string; name: string }>>;
  resolveAssigneeAgent: (
    dbOrTx: DbOrTx,
    companyId: string,
    opts: { assigneeAgentId?: string | null; for?: string },
  ) => Promise<string | null>;
}

export interface CoalescedChannelPostInput {
  actor: HeadlessActorContext;
  channelPath: string;
  requestedStatus: IssueStatus;
  resolvedTitle: string;
  resolvedDescription: string | null;
  projectIdInput: string | null | undefined;
  board: boolean;
  priority: IssuePriority;
  forInput: string | undefined;
  assigneeAgentIdInput: string | null | undefined;
  mergedKvLabels: Record<string, string>;
  tagLabelsInput: string[];
  validatedBlocks: SchemaBlock[];
  resolvedResultSchemaRef: string | null;
  originId?: string | null;
  requestHash?: string | null;
  deps: ChannelPostBatchDeps;
}

export interface CoalescedChannelPostResult {
  issue: HeadlessIssueView;
  created: boolean;
}

function collectChannelAndAncestorPaths(paths: string[]): string[] {
  const all = new Set<string>();
  for (const path of paths) {
    all.add(path);
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      all.add(parts.slice(0, i).join("/"));
    }
  }
  return Array.from(all);
}

async function runCoalescedChannelPostsBatch(
  db: Db,
  companyId: string,
  entries: Array<PendingEntry<CoalescedChannelPostInput, CoalescedChannelPostResult>>,
  allowFallback: boolean,
): Promise<void> {
  const publications: ActivityPublication[] = [];
  const committedEvents: BoardEventView[] = [];
  const rejectedEntries: Array<{
    entry: PendingEntry<CoalescedChannelPostInput, CoalescedChannelPostResult>;
    error: unknown;
  }> = [];

  try {
    const activityRedactor = await createActivityDetailsRedactor(db);

    const resolvedOutcomes = await db.transaction(async (tx) => {
      if (entries.length === 1 && entries[0]!.item.originId) {
        const singleItem = entries[0]!.item;
        const originId = singleItem.originId!;
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${companyId}), hashtext(${"post:" + originId}))`,
        );
        const [existingInTx] = await tx
          .select({
            id: issues.id,
            channelId: issues.channelId,
            originFingerprint: issues.originFingerprint,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              eq(issues.originKind, "manual"),
              eq(issues.originId, originId),
            ),
          )
          .limit(1);
        if (existingInTx) {
          if (existingInTx.channelId) {
            const [ch] = await tx
              .select()
              .from(channels)
              .where(eq(channels.id, existingInTx.channelId))
              .limit(1);
            if (ch) await assertChannelAccess(tx, ch, singleItem.actor);
          }
          if (
            existingInTx.originFingerprint &&
            existingInTx.originFingerprint !== singleItem.requestHash
          ) {
            throw conflict(
              "Idempotency key has already been used for a different payload",
              {
                error: "idempotency_conflict",
                code: "idempotency_conflict",
              },
            );
          }
          const view = await loadHeadlessIssueView(tx, existingInTx.id);
          return [{ entry: entries[0]!, result: { issue: view, created: false } }];
        }
      }

      const lookupPaths = collectChannelAndAncestorPaths(
        entries.map((e) => e.item.channelPath),
      );
      const existingRows =
        lookupPaths.length === 0
          ? []
          : lookupPaths.length === 1
            ? await tx
                .select()
                .from(channels)
                .where(
                  and(
                    eq(channels.companyId, companyId),
                    eq(channels.path, lookupPaths[0]!),
                  ),
                )
                .limit(1)
            : await tx
                .select()
                .from(channels)
                .where(
                  and(
                    eq(channels.companyId, companyId),
                    inArray(channels.path, lookupPaths),
                  ),
                );

      const channelByPath = new Map<string, typeof channels.$inferSelect>();
      for (const row of existingRows) {
        channelByPath.set(row.path, row);
      }

      const prevalidated: Array<{
        entry: PendingEntry<CoalescedChannelPostInput, CoalescedChannelPostResult>;
        existingChannel: typeof channels.$inferSelect | null;
        explicitProjectId: string | null | undefined;
        assigneeAgentId: string | null;
      }> = [];

      for (const entry of entries) {
        const { item } = entry;
        try {
          enforceHeadlessScopes(item.actor, { channelPath: item.channelPath });
          const parts = item.channelPath.split("/");
          for (let i = 1; i < parts.length; i += 1) {
            const anc = channelByPath.get(parts.slice(0, i).join("/"));
            if (anc && anc.archivedAt === null && anc.visibility === "private") {
              await assertChannelAccess(tx, anc, item.actor);
            }
          }

          const existing = channelByPath.get(item.channelPath) ?? null;
          if (existing) {
            if (existing.archivedAt !== null) {
              throw notFound(`Channel '${item.channelPath}' not found`);
            }
            if (existing.visibility === "private") {
              await assertChannelAccess(tx, existing, item.actor);
            }
          }

          let explicitProjectId: string | null | undefined = undefined;
          if (item.projectIdInput !== undefined) {
            explicitProjectId =
              item.projectIdInput === null
                ? null
                : await resolveProjectReference(
                    tx,
                    companyId,
                    item.projectIdInput,
                    item.actor,
                  );
          } else if (existing?.defaultProjectId) {
            await assertProjectReadAccess(
              tx,
              companyId,
              existing.defaultProjectId,
              item.actor,
            );
          }

          const assigneeAgentId = await item.deps.resolveAssigneeAgent(
            tx,
            companyId,
            {
              assigneeAgentId: item.assigneeAgentIdInput,
              for: item.forInput,
            },
          );

          prevalidated.push({
            entry,
            existingChannel: existing,
            explicitProjectId,
            assigneeAgentId,
          });
        } catch (err) {
          rejectedEntries.push({ entry, error: err });
        }
      }

      if (prevalidated.length === 0) {
        return [];
      }

      const missingPaths = Array.from(
        new Set(
          prevalidated
            .filter((p) => !p.existingChannel)
            .map((p) => p.entry.item.channelPath),
        ),
      ).sort();

      for (const missingPath of missingPaths) {
        const candidates = prevalidated.filter(
          (p) => !p.existingChannel && p.entry.item.channelPath === missingPath,
        );
        for (const candidate of candidates) {
          if (channelByPath.has(missingPath)) break;
          try {
            const createdCh = await candidate.entry.item.deps.ensureChannel(
              tx,
              companyId,
              candidate.entry.item.actor,
              { path: missingPath },
              { publications },
            );
            channelByPath.set(missingPath, createdCh);
          } catch (err) {
            rejectedEntries.push({ entry: candidate.entry, error: err });
          }
        }
      }

      const rejectedEntrySet = new Set(rejectedEntries.map((r) => r.entry));
      const activeItems: Array<{
        entry: PendingEntry<CoalescedChannelPostInput, CoalescedChannelPostResult>;
        channel: typeof channels.$inferSelect;
        projectId: string | null;
        assigneeAgentId: string | null;
      }> = [];

      for (const p of prevalidated) {
        if (rejectedEntrySet.has(p.entry)) continue;
        try {
          const channel = p.existingChannel ?? channelByPath.get(p.entry.item.channelPath);
          if (!channel) {
            throw notFound(`Channel '${p.entry.item.channelPath}' not found`);
          }
          if (!p.existingChannel && channel.visibility === "private") {
            await assertChannelAccess(tx, channel, p.entry.item.actor);
          }
          const projectId =
            p.explicitProjectId !== undefined
              ? p.explicitProjectId
              : (channel.defaultProjectId ?? null);
          if (!p.existingChannel && p.explicitProjectId === undefined && projectId) {
            await assertProjectReadAccess(tx, companyId, projectId, p.entry.item.actor);
          }
          activeItems.push({
            entry: p.entry,
            channel,
            projectId,
            assigneeAgentId: p.assigneeAgentId,
          });
        } catch (err) {
          rejectedEntries.push({ entry: p.entry, error: err });
        }
      }

      if (activeItems.length === 0) {
        return [];
      }

      const projectIdsToCheck = Array.from(
        new Set(
          activeItems
            .filter((x) => x.channel.visibility !== "private" && x.projectId !== null)
            .map((x) => x.projectId!),
        ),
      );
      const privateProjectIds = new Set<string>();
      if (projectIdsToCheck.length > 0) {
        const projRows = await tx
          .select({ id: projects.id, visibility: projects.visibility })
          .from(projects)
          .where(
            and(
              eq(projects.companyId, companyId),
              inArray(projects.id, projectIdsToCheck),
            ),
          );
        for (const r of projRows) {
          if (r.visibility === "private") {
            privateProjectIds.add(r.id);
          }
        }
      }

      const now = new Date();
      const nextCounterExpr = buildNextIssueCounterSql(companyId, activeItems.length);
      const [companyRow] = await tx
        .update(companies)
        .set({
          issueCounter: nextCounterExpr,
          updatedAt: now,
        })
        .where(eq(companies.id, companyId))
        .returning({
          issueCounter: companies.issueCounter,
          issuePrefix: companies.issuePrefix,
          xid: sql<string>`pg_current_xact_id()::text`,
        });

      if (companyRow?.xid) {
        primeDatabaseWorkTransactionId(tx, companyRow.xid);
      }

      const firstIssueNumber = companyRow!.issueCounter - activeItems.length + 1;
      const preparedIssues = activeItems.map((active, idx) => {
        const { item } = active.entry;
        const issueNumber = firstIssueNumber + idx;
        const identifier = `${companyRow!.issuePrefix}-${issueNumber}`;
        const newIssueId = randomUUID();
        const scope: IssueScope = item.board ? "board" : "channel";
        const issueVisibility: "open" | "private" =
          active.channel.visibility === "private" ||
          (active.projectId !== null && privateProjectIds.has(active.projectId))
            ? "private"
            : "open";
        const privacyRootIssueId = issueVisibility === "private" ? newIssueId : null;
        const normalizedTags = Array.from(
          new Set(item.tagLabelsInput.map((t) => t.trim()).filter((t) => t.length > 0)),
        ).sort();

        return {
          ...active,
          newIssueId,
          issueNumber,
          identifier,
          scope,
          issueVisibility,
          privacyRootIssueId,
          normalizedTags,
        };
      });

      await tx.insert(issues).values(
        preparedIssues.map((pi) => {
          const { item } = pi.entry;
          return {
            id: pi.newIssueId,
            companyId,
            projectId: pi.projectId,
            channelId: pi.channel.id,
            visibility: pi.issueVisibility,
            privacyRootIssueId: pi.privacyRootIssueId,
            title: item.resolvedTitle,
            description: item.resolvedDescription,
            status: item.requestedStatus,
            scope: pi.scope,
            priority: item.priority,
            assigneeAgentId: pi.assigneeAgentId,
            createdByAgentId: item.actor.agentId,
            createdByUserId: item.actor.agentId ? null : item.actor.userId,
            createdByProfile: item.actor.actorProfile,
            responsibleUserId: item.actor.responsibleUserId,
            kvLabels: item.mergedKvLabels,
            schemaBlocks: item.validatedBlocks,
            resultSchemaRef: item.resolvedResultSchemaRef,
            issueNumber: pi.issueNumber,
            identifier: pi.identifier,
            originKind: "manual" as const,
            originId: item.originId ?? null,
            originFingerprint: item.requestHash ?? "default",
            createdAt: now,
            updatedAt: now,
          };
        }),
      );

      await touchChannelsLastActivity(
        tx,
        preparedIssues.map((pi) => pi.channel.id),
        now,
      );

      const allTagNames = Array.from(
        new Set(preparedIssues.flatMap((pi) => pi.normalizedTags)),
      ).sort();
      const tagIdByName = new Map<string, string>();
      if (allTagNames.length > 0) {
        const labelRows =
          await preparedIssues[0]!.entry.item.deps.ensureCompanyTagLabels(
            tx,
            companyId,
            allTagNames,
          );
        for (const row of labelRows) {
          tagIdByName.set(row.name, row.id);
        }
        const issueLabelValues: Array<{
          issueId: string;
          labelId: string;
          companyId: string;
        }> = [];
        for (const pi of preparedIssues) {
          for (const name of pi.normalizedTags) {
            const labelId = tagIdByName.get(name);
            if (labelId) {
              issueLabelValues.push({
                issueId: pi.newIssueId,
                labelId,
                companyId,
              });
            }
          }
        }
        issueLabelValues.sort((a, b) =>
          a.issueId !== b.issueId
            ? a.issueId.localeCompare(b.issueId)
            : a.labelId.localeCompare(b.labelId),
        );
        if (issueLabelValues.length > 0) {
          await tx
            .insert(issueLabels)
            .values(issueLabelValues)
            .onConflictDoNothing({
              target: [issueLabels.issueId, issueLabels.labelId],
            });
        }
      }

      const activityInputs: LogActivityInput[] = preparedIssues.map((pi) => {
        const { item } = pi.entry;
        return {
          companyId,
          actorType: item.actor.principalType === "agent" ? "agent" : "user",
          actorId:
            item.actor.principalType === "agent"
              ? item.actor.agentId!
              : (item.actor.userId ?? "local-board"),
          agentId: item.actor.agentId,
          issueId: pi.newIssueId,
          responsibleUserIdOverride: item.actor.responsibleUserId,
          action:
            item.requestedStatus === "todo"
              ? "issue.created"
              : "channel.post_created",
          entityType: "issue",
          entityId: pi.newIssueId,
          details: {
            identifier: pi.identifier,
            channel: pi.channel.path,
            status: item.requestedStatus,
            scope: pi.scope,
          },
        };
      });

      await logActivitiesBatch(tx as unknown as Db, activityInputs, publications, {
        redactor: activityRedactor,
      });

      const eventInputs: AppendBoardEventInput[] = [];
      const lastEventIndexByItem: number[] = [];

      for (const pi of preparedIssues) {
        const { item } = pi.entry;
        const attachedTagNames = pi.normalizedTags.filter((n) => tagIdByName.has(n));
        const isReadyTask =
          item.requestedStatus === "todo" && pi.assigneeAgentId === null;

        eventInputs.push({
          companyId,
          type: item.requestedStatus === "todo" ? "task.created" : "thread.posted",
          channelId: pi.channel.id,
          channelPath: pi.channel.path,
          issueId: pi.newIssueId,
          identifier: pi.identifier,
          actor: item.actor,
          payload: {
            title: item.resolvedTitle,
            ...(item.resolvedDescription
              ? { description: item.resolvedDescription.slice(0, 4000) }
              : {}),
            blocks: item.validatedBlocks,
            labels: item.mergedKvLabels,
            kvLabels: item.mergedKvLabels,
            tagLabels: attachedTagNames,
            ...(isReadyTask ? { ready: true } : {}),
          },
        });

        if (isReadyTask) {
          eventInputs.push({
            companyId,
            type: "task.ready",
            channelId: pi.channel.id,
            channelPath: pi.channel.path,
            issueId: pi.newIssueId,
            identifier: pi.identifier,
            actor: item.actor,
            payload: {
              kvLabels: item.mergedKvLabels,
              tagLabels: attachedTagNames,
            },
          });
        }
        lastEventIndexByItem.push(eventInputs.length - 1);
      }

      const appendedEvents = await appendBoardEvents(tx, eventInputs);
      committedEvents.push(...appendedEvents);

      return preparedIssues.map((pi, idx) => {
        const { item } = pi.entry;
        const attachedTagNames = pi.normalizedTags.filter((n) => tagIdByName.has(n));
        const lastCursor = appendedEvents[lastEventIndexByItem[idx]!]!.cursor;
        const view = serializeCreatedHeadlessIssueView({
          id: pi.newIssueId,
          companyId,
          identifier: pi.identifier,
          title: item.resolvedTitle,
          description: item.resolvedDescription,
          status: item.requestedStatus,
          scope: pi.scope,
          priority: item.priority,
          channelId: pi.channel.id,
          channel: pi.channel.path,
          projectId: pi.projectId,
          assigneeAgentId: pi.assigneeAgentId,
          assigneeUserId: null,
          actorProfile: item.actor.actorProfile,
          kvLabels: item.mergedKvLabels,
          tagLabels: attachedTagNames,
          blocks: item.validatedBlocks,
          resultSchemaRef: item.resolvedResultSchemaRef,
          blockedByIssueIds: [],
          cursor: lastCursor,
          createdAt: now,
          updatedAt: now,
        });
        return { entry: pi.entry, result: { issue: view, created: true } };
      });
    });

    for (const rej of rejectedEntries) {
      rej.entry.reject(rej.error);
    }
    for (const pub of publications) {
      publishActivity(pub);
    }
    for (const evt of committedEvents) {
      publishCommittedBoardEvent(evt);
    }
    for (const outcome of resolvedOutcomes) {
      outcome.entry.resolve(outcome.result);
    }
  } catch (err) {
    if (allowFallback && entries.length > 1) {
      for (const single of entries) {
        await runCoalescedChannelPostsBatch(db, companyId, [single], false);
      }
      return;
    }
    for (const rej of rejectedEntries) {
      rej.entry.reject(rej.error);
    }
    const unsettled = new Set(entries.filter((e) => !rejectedEntries.some((r) => r.entry === e)));
    for (const entry of unsettled) {
      entry.reject(err);
    }
  }
}

export const executeCoalescedChannelPost = createAdaptiveCompanyBatcher<
  CoalescedChannelPostInput,
  CoalescedChannelPostResult
>(runCoalescedChannelPostsBatch);

export function executeImmediateChannelPost(
  db: Db,
  companyId: string,
  item: CoalescedChannelPostInput,
): Promise<CoalescedChannelPostResult> {
  return new Promise<CoalescedChannelPostResult>((resolve, reject) => {
    void runCoalescedChannelPostsBatch(
      db,
      companyId,
      [{ item, resolve, reject }],
      false,
    );
  });
}

export interface CoalescedCommentInput {
  actor: HeadlessActorContext;
  targetIssue: {
    id: string;
    identifier: string | null;
    companyId: string;
    channelId: string | null;
    kvLabels: Record<string, string> | null;
  };
  channelPath: string | null;
  authorUserId: string | null;
  bodyText: string;
  mergedKvLabels: Record<string, string>;
  validatedBlocks: SchemaBlock[];
  internal: boolean;
}

export interface CoalescedCommentResult {
  comment: CommentView;
  created: boolean;
}

async function runCoalescedCommentsBatch(
  db: Db,
  companyId: string,
  entries: Array<PendingEntry<CoalescedCommentInput, CoalescedCommentResult>>,
  allowFallback: boolean,
): Promise<void> {
  const publications: ActivityPublication[] = [];
  const committedEvents: BoardEventView[] = [];
  const rejectedEntries: Array<{
    entry: PendingEntry<CoalescedCommentInput, CoalescedCommentResult>;
    error: unknown;
  }> = [];

  try {
    const activityRedactor = await createActivityDetailsRedactor(db);

    const outcomes = await db.transaction(async (tx) => {
      const now = new Date();
      const distinctIssueIds = Array.from(
        new Set(entries.map((e) => e.item.targetIssue.id)),
      ).sort();

      const currentKvByIssueId = new Map<string, Record<string, string>>();
      if (distinctIssueIds.length === 1) {
        const updatedIssues = await tx
          .update(issues)
          .set({ updatedAt: now })
          .where(
            and(
              eq(issues.companyId, companyId),
              eq(issues.id, distinctIssueIds[0]!),
            ),
          )
          .returning({ id: issues.id, kvLabels: issues.kvLabels });
        for (const row of updatedIssues) {
          currentKvByIssueId.set(
            row.id,
            (row.kvLabels ?? {}) as Record<string, string>,
          );
        }
      } else {
        const lockedIssues = await tx
          .select({ id: issues.id, kvLabels: issues.kvLabels })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              inArray(issues.id, distinctIssueIds),
            ),
          )
          .orderBy(asc(issues.id))
          .for("no key update");
        for (const row of lockedIssues) {
          currentKvByIssueId.set(
            row.id,
            (row.kvLabels ?? {}) as Record<string, string>,
          );
        }
        if (lockedIssues.length > 0) {
          await tx
            .update(issues)
            .set({ updatedAt: now })
            .where(
              and(
                eq(issues.companyId, companyId),
                inArray(
                  issues.id,
                  lockedIssues.map((r) => r.id),
                ),
              ),
            );
        }
      }

      const activeEntries: Array<
        PendingEntry<CoalescedCommentInput, CoalescedCommentResult>
      > = [];
      for (const entry of entries) {
        if (!currentKvByIssueId.has(entry.item.targetIssue.id)) {
          rejectedEntries.push({ entry, error: notFound("Issue not found") });
        } else {
          activeEntries.push(entry);
        }
      }

      if (activeEntries.length === 0) {
        return [];
      }

      const activeIssueIds = Array.from(
        new Set(activeEntries.map((e) => e.item.targetIssue.id)),
      );
      const tagsByIssueId = new Map<string, string[]>();
      const tagRows = await tx
        .select({ issueId: issueLabels.issueId, name: labels.name })
        .from(issueLabels)
        .innerJoin(labels, eq(issueLabels.labelId, labels.id))
        .where(
          and(
            eq(issueLabels.companyId, companyId),
            inArray(issueLabels.issueId, activeIssueIds),
          ),
        )
        .orderBy(asc(labels.name));
      for (const r of tagRows) {
        let arr = tagsByIssueId.get(r.issueId);
        if (!arr) {
          arr = [];
          tagsByIssueId.set(r.issueId, arr);
        }
        arr.push(r.name);
      }

      const insertedRows = await tx
        .insert(issueComments)
        .values(
          activeEntries.map(({ item }) => ({
            companyId,
            issueId: item.targetIssue.id,
            authorAgentId: item.actor.agentId,
            authorUserId: item.authorUserId,
            authorType: item.actor.agentId ? ("agent" as const) : ("user" as const),
            actorProfile: item.actor.actorProfile,
            body: item.bodyText,
            kvLabels: item.mergedKvLabels,
            schemaBlocks: item.validatedBlocks,
            noSync: item.internal,
            clientRequestId: null,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .returning({
          id: issueComments.id,
          issueId: issueComments.issueId,
          body: issueComments.body,
          authorType: issueComments.authorType,
          authorUserId: issueComments.authorUserId,
          authorAgentId: issueComments.authorAgentId,
          actorProfile: issueComments.actorProfile,
          kvLabels: issueComments.kvLabels,
          schemaBlocks: issueComments.schemaBlocks,
          noSync: issueComments.noSync,
          createdAt: issueComments.createdAt,
          xid: sql<string>`pg_current_xact_id()::text`,
        });

      const firstXid = insertedRows[0]?.xid;
      if (firstXid) {
        primeDatabaseWorkTransactionId(tx, firstXid);
      }

      await touchChannelsLastActivity(
        tx,
        activeEntries.map((e) => e.item.targetIssue.channelId),
        now,
      );

      const activityInputs: LogActivityInput[] = activeEntries.map(({ item }, idx) => {
        const inserted = insertedRows[idx]!;
        const identifier = item.targetIssue.identifier ?? item.targetIssue.id;
        return {
          companyId,
          actorType: item.actor.principalType === "agent" ? "agent" : "user",
          actorId:
            item.actor.principalType === "agent"
              ? item.actor.agentId!
              : (item.actor.userId ?? "local-board"),
          agentId: item.actor.agentId,
          issueId: item.targetIssue.id,
          responsibleUserIdOverride: item.actor.responsibleUserId,
          action: "issue.comment_added",
          entityType: "issue",
          entityId: item.targetIssue.id,
          details: {
            commentId: inserted.id,
            identifier,
            internal: item.internal,
          },
        };
      });

      await logActivitiesBatch(tx as unknown as Db, activityInputs, publications, {
        redactor: activityRedactor,
      });

      const eventInputs: AppendBoardEventInput[] = activeEntries.map(({ item }, idx) => {
        const inserted = insertedRows[idx]!;
        const identifier = item.targetIssue.identifier ?? item.targetIssue.id;
        return {
          companyId,
          type: "comment.posted",
          channelId: item.targetIssue.channelId,
          channelPath: item.channelPath,
          issueId: item.targetIssue.id,
          identifier,
          actor: item.actor,
          payload: {
            commentId: inserted.id,
            body: item.bodyText.slice(0, 4000),
            blocks: item.validatedBlocks,
            labels: item.mergedKvLabels,
            kvLabels:
              currentKvByIssueId.get(item.targetIssue.id) ??
              item.targetIssue.kvLabels ??
              {},
            tagLabels: tagsByIssueId.get(item.targetIssue.id) ?? [],
            internal: item.internal,
          },
        };
      });

      const appendedEvents = await appendBoardEvents(tx, eventInputs);
      committedEvents.push(...appendedEvents);

      return activeEntries.map((entry, idx) => {
        const inserted = insertedRows[idx]!;
        const evt = appendedEvents[idx]!;
        const identifier =
          entry.item.targetIssue.identifier ?? entry.item.targetIssue.id;
        return {
          entry,
          result: {
            comment: serializeCommentView(inserted, identifier, evt.cursor),
            created: true,
          },
        };
      });
    });

    for (const rej of rejectedEntries) {
      rej.entry.reject(rej.error);
    }
    for (const pub of publications) {
      publishActivity(pub);
    }
    for (const evt of committedEvents) {
      publishCommittedBoardEvent(evt);
    }
    for (const outcome of outcomes) {
      outcome.entry.resolve(outcome.result);
    }
  } catch (err) {
    if (allowFallback && entries.length > 1) {
      for (const single of entries) {
        await runCoalescedCommentsBatch(db, companyId, [single], false);
      }
      return;
    }
    for (const rej of rejectedEntries) {
      rej.entry.reject(rej.error);
    }
    const unsettled = new Set(
      entries.filter((e) => !rejectedEntries.some((r) => r.entry === e)),
    );
    for (const entry of unsettled) {
      entry.reject(err);
    }
  }
}

export const executeCoalescedHeadlessComment = createAdaptiveCompanyBatcher<
  CoalescedCommentInput,
  CoalescedCommentResult
>(runCoalescedCommentsBatch);
