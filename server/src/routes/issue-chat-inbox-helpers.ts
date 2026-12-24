import { isStandardTrustRequest } from "./agent-person-authz.js";
import { isCloudSupportSession, runsHiddenFromSupportSession, withoutGoogleActiveRunsForSupportSession, withoutGoogleActivityDetailsForSupportSession, withoutGoogleRunContentForSupportSession, withoutHandoffTextForSupportSession, withoutRecoveryTextForSupportSession } from "../services/cloud-support-session.js";
import { interactionsCarryingGoogleWorkspaceAction } from "../services/tool-access/connections/google-content-retention.js";
import { readInboxMine } from "../services/inbox-mine-read.js";
import { readPreloadedHeartbeatRunRedactions } from "../services/heartbeat/run-state.js";
import { INBOX_MINE_ISSUE_STATUS_FILTER, latestFailedRunsByAgent } from "@paperclipai/shared";
import { getHeartbeatRunReadDecisions, redactHeartbeatRunListRow } from "../services/heartbeat-run-privacy.js";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import { createChatBootstrapConcurrencyLimiter, readRecentCommentWindowsWithSidecarsForIssues } from "../services/issue-chat-bootstrap.js";
import { type ChatBootstrapTiming } from "../services/chat-bootstrap-timing.js";
import { redactUnauthorizedRecordActivityRows } from "../services/records/activity-redaction.js";
import { createIssueListTiming } from "../services/issue-list-timing.js";
import { createInboxMineTiming } from "../services/inbox-mine-timing.js";
import { type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { applyAntigravitySwarmMarkers, loadAntigravitySwarmCommentMarkersForIssues } from "../services/antigravity-swarm.js";
import { agents, heartbeatRuns, projects } from "@paperclipai/db";
import { issueThreadInteractionService, type IssueFilters, type IssueListOptions } from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { forbidden, HttpError } from "../errors.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { isLowTrustQuarantined, redactQuarantinedActivityRowsForAgent, sanitizeQuarantinedCommentForHigherTrust } from "../services/source-trust.js";
import { resolveCoreTrustPreset } from "../services/trust-preset-resolver.js";
import { presentReviewQuestion } from "../services/question-interaction-answers.js";
import { listSuccessfulRunHandoffStates } from "./issue-workspace-activity.js";
import { coordinateIssueListGet, issueListRequestKey, logIssueListRequest, serializeCompactIssueList, type IssueListPagination, type IssueListPreparedResponse } from "./issue-list-cache.js";

import type { issueService, activityService, documentService, workProductService, issueRecoveryActionService, heartbeatService } from "../services/index.js";
import type { issueRunPresenceService } from "../services/issue-run-presence.js";
import type { accessService } from "../services/index.js";
import type { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";

type Ctx = {
  access: ReturnType<typeof accessService>;
  activitySvc: ReturnType<typeof activityService>;
  actorCanReadCompanyScope: (req: Request, companyId: string) => Promise<boolean>;
  db: Db;
  documentsSvc: ReturnType<typeof documentService>;
  filterIssuesForActor: (req: Request, rows: any) => Promise<any>;
  heartbeat: ReturnType<typeof heartbeatService>;
  issueRunPresence: ReturnType<typeof issueRunPresenceService>;
  opts: any;
  readIssueCore: (...args: any[]) => Promise<any>;
  readRecentComments: (...args: any[]) => Promise<any>;
  recoveryActionsSvc: ReturnType<typeof issueRecoveryActionService>;
  redactIssueRelationEdgesOnRows: (req: Request, companyId: string, rows: any) => Promise<any>;
  resolveVisibleChannelPathsForIssues: (req: Request, companyId: string, rows: any) => Promise<Map<string, string>>;
  revalidateActiveSourceRecoveryForRead: (...args: any[]) => Promise<any>;
  runRedactions: ReturnType<typeof createRunSecretRedactionRegistry>;
  shouldRedactLowTrustForHeartbeatContext: (issue: any, actor: any) => Promise<boolean>;
  stripIssueClaimTokenHash: (...args: any[]) => any;
  svc: ReturnType<typeof issueService>;
  toCompactIssue: (...args: any[]) => any;
  withContentPath: (...args: any[]) => any;
  workProductsSvc: ReturnType<typeof workProductService>;
} & Record<string, any>;

export function createIssueChatInboxHelpers(ctx: Ctx) {
  const { access, activitySvc, actorCanReadCompanyScope, db, documentsSvc, filterIssuesForActor, heartbeat, issueRunPresence, opts, readIssueCore, readRecentComments, recoveryActionsSvc, redactIssueRelationEdgesOnRows, resolveVisibleChannelPathsForIssues, revalidateActiveSourceRecoveryForRead, runRedactions, shouldRedactLowTrustForHeartbeatContext, stripIssueClaimTokenHash, svc, toCompactIssue, withContentPath, workProductsSvc } = ctx;
  async function withoutGoogleReviewsForSupportSession<T extends { id: string }>(req: Request, companyId: string, interactions: T[]) {
    if (!isCloudSupportSession(req.actor)) return interactions;
    const google = await interactionsCarryingGoogleWorkspaceAction(db, companyId, interactions.map(interaction => interaction.id));
    return interactions.filter(interaction => !google.has(interaction.id));
  }

  type ChatBootstrapPreloaded = {
    documentPayload?: Awaited<ReturnType<typeof documentsSvc.getIssueDocumentPayload>>;
    workProducts?: Awaited<ReturnType<typeof workProductsSvc.listForIssue>>;
    channelPath?: string | null;
    interactions?: Awaited<ReturnType<ReturnType<typeof issueThreadInteractionService>["listForIssue"]>>;
    attachments?: Array<ReturnType<typeof withContentPath>>;
    presence?: Awaited<ReturnType<typeof issueRunPresence.presenceForIssue>>;
    recentComments?: Awaited<ReturnType<typeof readRecentComments>>;
    commentInputFacts?: Awaited<ReturnType<typeof activitySvc.inputFactsForIssue>>;
    recentActivity?: Awaited<ReturnType<typeof activitySvc.withActorNames<Awaited<ReturnType<typeof activitySvc.forIssue>>[number]>>>;
    recentRuns?: Awaited<ReturnType<typeof activitySvc.runsForIssue>>;
    redactLowTrust?: boolean;
  };

  /**
   * Batch shared per-issue tables (documents, work products, attachments,
   * interactions, live run presence, and channel paths) in one query per table
   * across all readable tasks, then fan out the remaining per-task reads.
   */
  async function readChatBootstrapPayloads(
    req: Request,
    companyId: string,
    readableIssues: Array<NonNullable<Awaited<ReturnType<typeof svc.getById>>>>,
    concurrency: number,
  ) {
    if (readableIssues.length === 0) {
      return new Map<string, Awaited<ReturnType<typeof readChatBootstrapPayload>>>();
    }
    if (readableIssues.length === 1) {
      const only = readableIssues[0]!;
      return new Map([[only.id, await readChatBootstrapPayload(req, only)]]);
    }
    const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
    const issueIds = readableIssues.map((issue) => issue.id);
    const conversationIssueIds = new Set(
      readableIssues.filter((issue) => Boolean(issue.conversationAgentId)).map((issue) => issue.id),
    );
    const interactionsSvc = issueThreadInteractionService(db);

    const readBatchedCommentsAndFacts = async () => {
      const {
        commentWindowsByIssue,
        swarmMarkers: swarmMarkersByIssue,
        redactor: redactForIssueInBatch,
        inputFacts: inputFactsByIssue,
      } = await readRecentCommentWindowsWithSidecarsForIssues(db, companyId, readableIssues, {
        loadSwarmMarkers: (inputs) =>
          loadAntigravitySwarmCommentMarkersForIssues(db, companyId, inputs.swarmCandidateIssueIds, {
            actorIds: inputs.swarmCandidateActorIds,
            minCreatedAt: inputs.minSwarmCandidateCreatedAt,
          }),
        prepareRedactor: (inputs) => runRedactions.prepareRedactorForIssues(companyId, inputs.redactionIssueIds),
        loadInputFacts: (inputs) =>
          activitySvc.inputFactsForIssues(companyId, inputs.commentIdsByIssue, {
            minCreatedAtByIssue: inputs.minCreatedAtByIssue,
          }),
      });

      const emptyMarkers: ReadonlySet<string> = new Set<string>();
      const recentCommentsByIssue = new Map<string, Awaited<ReturnType<typeof readRecentComments>>>();
      for (const issue of readableIssues) {
        const window = commentWindowsByIssue.get(issue.id)!;
        const comments = applyAntigravitySwarmMarkers(
          window.comments,
          swarmMarkersByIssue.get(issue.id) ?? emptyMarkers,
        );
        const payload = window.conversation
          ? {
              comments,
              latestCommentId: window.latestCommentId,
              oldestCommentId: window.oldestCommentId,
              hasMore: window.hasMore,
            }
          : {
              comments,
              latestCommentId: window.latestCommentId,
              hasMore: window.hasMore,
            };
        recentCommentsByIssue.set(issue.id, redactForIssueInBatch(issue.id, payload));
      }
      if (req.actor.type === "agent") {
        const flatEntries: Array<{ issueId: string; count: number }> = [];
        const flatFacts: Array<Awaited<ReturnType<typeof activitySvc.inputFactsForIssue>>[number]> = [];
        for (const issue of readableIssues) {
          const facts = inputFactsByIssue.get(issue.id) ?? [];
          flatEntries.push({ issueId: issue.id, count: facts.length });
          for (const fact of facts) flatFacts.push(fact);
        }
        if (flatFacts.length > 0) {
          const redactedFacts = await redactQuarantinedActivityRowsForAgent(db, req.actor, companyId, flatFacts);
          if (redactedFacts !== flatFacts) {
            let offset = 0;
            for (const { issueId, count } of flatEntries) {
              inputFactsByIssue.set(issueId, redactedFacts.slice(offset, offset + count));
              offset += count;
            }
          }
        }
      }
      return { recentCommentsByIssue, inputFactsByIssue };
    };

    const readBatchedRecentActivity = async () => {
      const rawByIssue = await activitySvc.forIssues(companyId, issueIds, 50);
      const flatEntries: Array<{ issueId: string; count: number }> = [];
      const flatRows: Array<Awaited<ReturnType<typeof activitySvc.forIssue>>[number]> = [];
      for (const issueId of issueIds) {
        const rows = rawByIssue.get(issueId) ?? [];
        flatEntries.push({ issueId, count: rows.length });
        for (const row of rows) flatRows.push(row);
      }
      const namedFlat = flatRows.length > 0
        ? await activitySvc.withActorNames(
            await redactQuarantinedActivityRowsForAgent(
              db,
              req.actor,
              companyId,
              await redactUnauthorizedRecordActivityRows(
                db,
                req.actor,
                companyId,
                await withoutGoogleActivityDetailsForSupportSession(db, req.actor, companyId, flatRows),
              ),
            ),
          )
        : [];
      const namedByIssue = new Map<string, typeof namedFlat>();
      let offset = 0;
      for (const { issueId, count } of flatEntries) {
        namedByIssue.set(issueId, namedFlat.slice(offset, offset + count));
        offset += count;
      }
      return namedByIssue;
    };

    const limitBatch = createChatBootstrapConcurrencyLimiter(concurrency);
    const presencePromise = limitBatch(() =>
      issueRunPresence.presenceForIssues(companyId, readableIssues),
    );
    const executionProjectionsPromise = presencePromise.then((byIssue) => {
      const merged = new Map<
        string,
        Awaited<ReturnType<typeof issueRunPresence.presenceForIssue>>["executionProjections"] extends Map<string, infer V> ? V : never
      >();
      for (const presence of byIssue.values()) {
        for (const [runId, projection] of presence.executionProjections) {
          merged.set(runId, projection);
        }
      }
      return merged;
    });
    executionProjectionsPromise.catch(() => {});
    const [
      presenceByIssue,
      { recentCommentsByIssue, inputFactsByIssue },
      recentActivityByIssue,
      recentRunsByIssue,
      documentPayloadsByIssue,
      workProductsByIssue,
      attachmentsByIssue,
      rawInteractionsByIssue,
      channelPathsByChannelId,
    ] = await Promise.all([
      presencePromise,
      limitBatch(readBatchedCommentsAndFacts),
      limitBatch(readBatchedRecentActivity),
      limitBatch(() =>
        activitySvc.runsForIssues(companyId, issueIds, viewerUserId, 2, {
          skipLivenessBackfill: true,
          precomputedExecutionProjections: executionProjectionsPromise,
          precomputedExecutionProjectionsLiveOnly: true,
          conversationIssueIds,
        }),
      ),
      limitBatch(() => documentsSvc.getIssueDocumentPayloads(companyId, readableIssues)),
      limitBatch(() => workProductsSvc.listForIssues(companyId, issueIds)),
      limitBatch(() => svc.listAttachmentsForIssues(companyId, issueIds)),
      limitBatch(() => interactionsSvc.listForIssues(companyId, readableIssues)),
      limitBatch(() => resolveVisibleChannelPathsForIssues(req, companyId, readableIssues)),
    ]);
    let googleInteractionIds: Set<string> | null = null;
    if (isCloudSupportSession(req.actor)) {
      const allInteractionIds = [...rawInteractionsByIssue.values()].flatMap((rows) => rows.map((row) => row.id));
      googleInteractionIds = allInteractionIds.length > 0
        ? await interactionsCarryingGoogleWorkspaceAction(db, companyId, allInteractionIds)
        : new Set<string>();
    }
    const redactLowTrustByProjectKey = new Map<string, boolean>();
    if (req.actor.type === "agent") {
      const projectsNeedingRedactionCheck = new Map<string, string | null>();
      for (const issue of readableIssues) {
        const docPayload = documentPayloadsByIssue.get(issue.id);
        const wps = workProductsByIssue.get(issue.id) ?? [];
        const comments = recentCommentsByIssue.get(issue.id)?.comments ?? [];
        const hasQuarantined =
          isLowTrustQuarantined(docPayload?.planDocument?.sourceTrust) ||
          (docPayload?.documentSummaries ?? []).some((summary) => isLowTrustQuarantined(summary.sourceTrust)) ||
          wps.some((wp) => isLowTrustQuarantined(wp.sourceTrust)) ||
          comments.some((comment: any) => isLowTrustQuarantined(comment.sourceTrust));
        if (hasQuarantined) {
          projectsNeedingRedactionCheck.set(issue.projectId ?? "", issue.projectId ?? null);
        }
      }
      if (projectsNeedingRedactionCheck.size > 0) {
        const actorInfo = getActorInfo(req);
        const actorAgentId = actorInfo.agentId;
        const actorRunId = actorInfo.runId ?? null;
        const distinctProjectIds = [...projectsNeedingRedactionCheck.values()].filter(
          (projectId): projectId is string => typeof projectId === "string" && projectId.length > 0,
        );
        const [agentRow, runRow, projectRows] = await Promise.all([
          actorAgentId
            ? db
                .select({ companyId: agents.companyId, permissions: agents.permissions })
                .from(agents)
                .where(and(eq(agents.id, actorAgentId), eq(agents.companyId, companyId)))
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
          actorRunId
            ? db
                .select({
                  companyId: heartbeatRuns.companyId,
                  agentId: heartbeatRuns.agentId,
                  contextSnapshot: heartbeatRuns.contextSnapshot,
                })
                .from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, actorRunId), eq(heartbeatRuns.companyId, companyId)))
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
          distinctProjectIds.length > 0
            ? db
                .select({
                  id: projects.id,
                  companyId: projects.companyId,
                  executionWorkspacePolicy: projects.executionWorkspacePolicy,
                })
                .from(projects)
                .where(and(eq(projects.companyId, companyId), inArray(projects.id, distinctProjectIds)))
            : Promise.resolve([]),
        ]);
        const runVerified = !actorRunId || (runRow !== null && runRow.agentId === actorAgentId);
        const runSnapshot =
          runRow?.contextSnapshot && typeof runRow.contextSnapshot === "object" && !Array.isArray(runRow.contextSnapshot)
            ? (runRow.contextSnapshot as Record<string, unknown>)
            : null;
        const runExecutionPolicy =
          runSnapshot?.executionPolicy &&
          typeof runSnapshot.executionPolicy === "object" &&
          !Array.isArray(runSnapshot.executionPolicy)
            ? (runSnapshot.executionPolicy as Record<string, unknown>)
            : null;
        const projectsById = new Map(projectRows.map((project) => [project.id, project]));
        for (const [projectKey, projectId] of projectsNeedingRedactionCheck.entries()) {
          if (!actorAgentId || !runVerified) {
            redactLowTrustByProjectKey.set(projectKey, true);
            continue;
          }
          const projectRow = projectId ? (projectsById.get(projectId) ?? null) : null;
          const resolution = resolveCoreTrustPreset({
            companyId,
            agent: agentRow,
            project: projectRow,
            run: runRow ? { companyId: runRow.companyId, executionPolicy: runExecutionPolicy } : null,
          });
          if (resolution.kind === "denied") {
            throw forbidden(resolution.detail);
          }
          redactLowTrustByProjectKey.set(projectKey, resolution.kind !== "low_trust_review");
        }
      }
    }
    const payloadEntries = await Promise.all(
      readableIssues.map(async (issue) => {
        const rawInteractions = rawInteractionsByIssue.get(issue.id) ?? [];
        const filteredInteractions = googleInteractionIds
          ? rawInteractions.filter((interaction) => !googleInteractionIds!.has(interaction.id))
          : rawInteractions;
        const payload = await readChatBootstrapPayload(req, issue, {
          documentPayload: documentPayloadsByIssue.get(issue.id),
          workProducts: workProductsByIssue.get(issue.id) ?? [],
          channelPath: issue.channelId ? (channelPathsByChannelId.get(issue.channelId) ?? null) : null,
          interactions: filteredInteractions,
          attachments: (attachmentsByIssue.get(issue.id) ?? []).map(withContentPath),
          presence: presenceByIssue.get(issue.id),
          recentComments: recentCommentsByIssue.get(issue.id),
          commentInputFacts: inputFactsByIssue.get(issue.id) ?? [],
          recentActivity: recentActivityByIssue.get(issue.id) ?? [],
          recentRuns: recentRunsByIssue.get(issue.id) ?? [],
          ...(redactLowTrustByProjectKey.has(issue.projectId ?? "")
            ? { redactLowTrust: redactLowTrustByProjectKey.get(issue.projectId ?? "") }
            : {}),
        });
        return [issue.id, payload] as const;
      }),
    );
    return new Map(payloadEntries);
  }

  /**
   * One task's chat bootstrap payload, shared by the batch and single-task
   * routes. Each field is the payload of the named single endpoint; the caller
   * has already resolved the task and authorized the read.
   */
  async function readChatBootstrapPayload<
    TIssue extends {
      id: string;
      companyId: string;
      projectId?: string | null;
      status: string;
      description: string | null;
      channelId?: string | null;
      assigneeAgentId: string | null;
      executionRunId: string | null;
      executionWorkspaceId: string | null;
      conversationAgentId?: string | null;
    },
  >(
    req: Request,
    issue: TIssue,
    preloaded?: ChatBootstrapPreloaded,
    timing?: ChatBootstrapTiming,
  ) {
    const timePhase = <T>(
      phase: Parameters<ChatBootstrapTiming["time"]>[0],
      read: () => Promise<T>,
    ): Promise<T> => (timing ? timing.time(phase, read) : read());
    const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
    const withoutGoogleRuns = <T extends object>(rows: T[], runIdOf: (row: T) => string) =>
      withoutGoogleRunContentForSupportSession(db, req.actor, issue.companyId, rows, runIdOf);
    const presencePromise = preloaded?.presence
      ? Promise.resolve(preloaded.presence)
      : timePhase("presence", () => issueRunPresence.presenceForIssue(issue));
    const readSingleCommentsAndFacts = async () => {
      const {
        commentWindowsByIssue,
        swarmMarkers: swarmMarkersByIssue,
        redactor: redactForIssue,
        inputFacts: inputFactsByIssue,
      } = await readRecentCommentWindowsWithSidecarsForIssues(
        db,
        issue.companyId,
        [issue],
        {
          loadSwarmMarkers: (inputs) =>
            loadAntigravitySwarmCommentMarkersForIssues(db, issue.companyId, inputs.swarmCandidateIssueIds, {
              actorIds: inputs.swarmCandidateActorIds,
              minCreatedAt: inputs.minSwarmCandidateCreatedAt,
            }),
          prepareRedactor: (inputs) => runRedactions.prepareRedactorForIssues(issue.companyId, inputs.redactionIssueIds),
          loadInputFacts: (inputs) =>
            activitySvc.inputFactsForIssues(issue.companyId, inputs.commentIdsByIssue, {
              minCreatedAtByIssue: inputs.minCreatedAtByIssue,
            }),
        },
        timing,
      );
      const window = commentWindowsByIssue.get(issue.id)!;
      const comments = applyAntigravitySwarmMarkers(
        window.comments,
        swarmMarkersByIssue.get(issue.id) ?? new Set<string>(),
      );
      const payload = window.conversation
        ? {
            comments,
            latestCommentId: window.latestCommentId,
            oldestCommentId: window.oldestCommentId,
            hasMore: window.hasMore,
          }
        : {
            comments,
            latestCommentId: window.latestCommentId,
            hasMore: window.hasMore,
          };
      const rawInputFacts = inputFactsByIssue.get(issue.id) ?? [];
      const commentInputFacts =
        req.actor.type === "agent"
          ? await redactQuarantinedActivityRowsForAgent(db, req.actor, issue.companyId, rawInputFacts)
          : rawInputFacts;
      return {
        recentComments: redactForIssue(issue.id, payload),
        commentInputFacts,
      };
    };
    const readSingleRecentActivity = async () => {
      if (typeof activitySvc.forIssueWithActorNames === "function") {
        const rows = await activitySvc.forIssueWithActorNames(issue.companyId, issue.id, 50);
        const filtered = await withoutGoogleActivityDetailsForSupportSession(db, req.actor, issue.companyId, rows);
        const recordRedacted = await redactUnauthorizedRecordActivityRows(db, req.actor, issue.companyId, filtered);
        return redactQuarantinedActivityRowsForAgent(db, req.actor, issue.companyId, recordRedacted);
      }
      const rows = await activitySvc.forIssue(issue.id, 50, issue.companyId);
      const filtered = await withoutGoogleActivityDetailsForSupportSession(db, req.actor, issue.companyId, rows);
      const recordRedacted = await redactUnauthorizedRecordActivityRows(db, req.actor, issue.companyId, filtered);
      const redacted = await redactQuarantinedActivityRowsForAgent(db, req.actor, issue.companyId, recordRedacted);
      return activitySvc.withActorNames(redacted);
    };
    const conversationIssueIds = issue.conversationAgentId ? new Set([issue.id]) : new Set<string>();
    const [issueCore, recentCommentsAndFacts, recentActivity, recentRuns, interactions, attachments, presence] = await Promise.all([
      timePhase("core", () =>
        readIssueCore(
          req,
          issue,
          timing
            ? (phase: any, read: any) => timing.timeSpanOnly(phase === "documents" ? "core.documents" : "core.work_products", read)
            : undefined,
          preloaded,
        ),
      ),
      preloaded?.recentComments !== undefined && preloaded?.commentInputFacts !== undefined
        ? Promise.resolve({
            recentComments: preloaded.recentComments,
            commentInputFacts: preloaded.commentInputFacts,
          })
        : timePhase("comments", readSingleCommentsAndFacts),
      preloaded?.recentActivity !== undefined
        ? Promise.resolve(preloaded.recentActivity)
        : timePhase("activity", readSingleRecentActivity),
      timePhase("runs", () =>
        (preloaded?.recentRuns !== undefined
          ? Promise.resolve(preloaded.recentRuns)
          : activitySvc.runsForIssue(issue.companyId, issue.id, viewerUserId, 2, undefined, {
              skipLivenessBackfill: true,
              precomputedExecutionProjections: presencePromise.then((result) => result.executionProjections),
              precomputedExecutionProjectionsLiveOnly: true,
              conversationIssueIds,
            })
        ).then((rows) => withoutGoogleRuns(rows, (run) => run.runId)),
      ),
      preloaded?.interactions !== undefined
        ? Promise.resolve(preloaded.interactions)
        : timePhase("interactions", () =>
            issueThreadInteractionService(db)
              .listForIssue(issue.id, issue)
              .then((rows) => withoutGoogleReviewsForSupportSession(req, issue.companyId, rows)),
          ),
      preloaded?.attachments !== undefined
        ? Promise.resolve(preloaded.attachments)
        : timePhase("attachments", () => svc.listAttachments(issue.id, issue.companyId).then((rows) => rows.map(withContentPath))),
      presencePromise.then(async (result) => ({
        liveRuns: await withoutGoogleRuns<(typeof result.liveRuns)[number]>(result.liveRuns, (run) => run.id),
        activeRun: result.activeRun && (await withoutGoogleRuns([result.activeRun], (run) => run.id))[0]!,
      })),
    ]);
    const hasQuarantinedComments = recentCommentsAndFacts.recentComments.comments.some((comment: any) =>
      isLowTrustQuarantined(comment.sourceTrust),
    );
    const redactComments =
      hasQuarantinedComments && req.actor.type === "agent"
        ? preloaded?.redactLowTrust ?? (await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req)))
        : false;
    const visibleRecentComments = redactComments
      ? {
          ...recentCommentsAndFacts.recentComments,
          comments: recentCommentsAndFacts.recentComments.comments.map(sanitizeQuarantinedCommentForHigherTrust),
        }
      : recentCommentsAndFacts.recentComments;
    return {
      issue: issueCore,
      recentComments: visibleRecentComments,
      commentInputFacts: recentCommentsAndFacts.commentInputFacts,
      recentActivity,
      recentRuns,
      interactions: interactions.map(presentReviewQuestion),
      attachments,
      liveRuns: presence.liveRuns,
      activeRun: presence.activeRun,
    };
  }

  async function prepareIssueListForActor(
    req: Request,
    companyId: string,
    listFilters: IssueFilters,
    view: string | undefined,
    options: {
      reportPagination?: boolean;
      listOptions?: IssueListOptions;
      canReadCompanyScope?: boolean;
      timing?: ReturnType<typeof createIssueListTiming>;
      skipEtag?: boolean;
    } = {},
  ): Promise<IssueListPreparedResponse> {
    const timing = options.timing;
    const time = <T>(
      phase: Parameters<ReturnType<typeof createIssueListTiming>["time"]>[0],
      read: () => Promise<T>,
    ): Promise<T> => (timing ? timing.time(phase, read) : read());
    const compactView = view === "compact" || view === "index" || view === "rows";
    const canReadCompanyScope = options.canReadCompanyScope ?? await time("access", () => actorCanReadCompanyScope(req, companyId));
    // Pagination describes the raw query page. An actor whose rows are filtered
    // after the query (for example a low-trust agent) gets no pagination: the
    // raw page's cursor and has-more state would reveal tasks it cannot read.
    const pageLimit = options.reportPagination && canReadCompanyScope && typeof listFilters.limit === "number"
      ? listFilters.limit
      : null;

    type DownstreamEnrichment = {
      interruptions: Awaited<ReturnType<typeof taskInterruptionPresentations>>;
      handoffStates: Awaited<ReturnType<typeof listSuccessfulRunHandoffStates>>;
      recoveryActionByIssue: Awaited<ReturnType<typeof recoveryActionsSvc.listActiveForIssues>>;
      channelPaths: Map<string, string> | null;
    };
    const startDownstreamEnrichment = (
      targetRows: Array<{
        id: string;
        companyId: string;
        status: string;
        assigneeAgentId: string | null;
        projectId: string | null;
        channelId?: string | null;
      }>,
    ): Promise<DownstreamEnrichment> => {
      const targetIds = targetRows.map((issue) => issue.id);
      if (targetIds.length === 0) {
        return Promise.resolve({
          interruptions: new Map(),
          handoffStates: new Map(),
          recoveryActionByIssue: new Map(),
          channelPaths: compactView ? null : new Map(),
        });
      }
      return Promise.all([
        time("interruptions", () =>
          taskInterruptionPresentations(
            db,
            companyId,
            targetRows,
            timing
              ? {
                  observePhase: (phase, read, attrs) =>
                    timing.subphase(`interruptions.${phase}`, read, attrs),
                }
              : undefined,
          ),
        ),
        time("handoff", () =>
          listSuccessfulRunHandoffStates(
            db,
            companyId,
            targetIds,
            timing
              ? {
                  observePhase: (phase, read, attrs) =>
                    timing.subphase(`handoff.${phase}`, read, attrs),
                }
              : undefined,
          ),
        ),
        time("recovery", () => recoveryActionsSvc.listActiveForIssues(companyId, targetIds)),
        compactView
          ? Promise.resolve(null)
          : time("channels", () => resolveVisibleChannelPathsForIssues(req, companyId, targetRows)),
      ]).then(([interruptions, allHandoffStates, recoveryActionByIssue, channelPaths]: any[]) => ({
        interruptions,
        handoffStates: withoutHandoffTextForSupportSession(req.actor, allHandoffStates),
        recoveryActionByIssue,
        channelPaths,
      }));
    };

    const overlappedDownstream: { promise: Promise<DownstreamEnrichment> | null } = { promise: null };
    // Probe one row past the page so a capped response can say more exist.
    // Compact projections (`toCompactIssue`) never include `displayStatus`, so skip
    // its correlated subqueries when rendering compact/index/rows views.
    const baseListOptions: IssueListOptions = {
      ...options.listOptions,
      ...(compactView ? { omitDisplayStatus: true } : {}),
      ...(options.listOptions?.timePhase ? {} : timing ? { timePhase: timing.listPhases } : {}),
      // When company scope is already enforced in SQL (`readCondition`), overlap
      // independent Wave 4 reads (interruptions/handoff/recovery/channels) with
      // `svc.list`'s Wave 3 enrichment queries as soon as the page rows arrive.
      ...(canReadCompanyScope && view !== "index"
        ? {
            onPageRows: (probedPageRows) => {
              const targetRows =
                pageLimit !== null && probedPageRows.length > pageLimit
                  ? probedPageRows.slice(0, pageLimit)
                  : probedPageRows;
              const promise = startDownstreamEnrichment(targetRows);
              promise.catch(() => {});
              overlappedDownstream.promise = promise;
            },
          }
        : {}),
    };
    let probedResult: Awaited<ReturnType<typeof svc.list>>;
    try {
      probedResult = await time("list", () =>
        svc.list(
          companyId,
          pageLimit === null ? listFilters : { ...listFilters, limit: pageLimit + 1 },
          baseListOptions,
        ),
      );
    } catch (error) {
      overlappedDownstream.promise?.catch(() => {});
      throw error;
    }
    const hasMore = pageLimit !== null && probedResult.length > pageLimit;
    const rawResult: any[] = await withoutGoogleActiveRunsForSupportSession(db, req.actor, companyId,
      hasMore ? probedResult.slice(0, pageLimit!) : probedResult);
    // An id cursor is valid only when the query is ordered by id alone.
    // oneChildPerParent orders by parentId first, so it pages by offset.
    const cursorOrder = listFilters.sortField === "id"
      && listFilters.sortDir === "asc"
      && !listFilters.offset
      && !listFilters.oneChildPerParent;
    const pagination: IssueListPagination | undefined = pageLimit === null ? undefined : {
      limit: pageLimit,
      hasMore,
      nextOffset: hasMore && !listFilters.afterId ? (listFilters.offset ?? 0) + pageLimit : null,
      nextAfterId: hasMore && cursorOrder ? rawResult[rawResult.length - 1]?.id ?? null : null,
    };
    let visibleRows: typeof rawResult;
    try {
      visibleRows = canReadCompanyScope
        ? rawResult
        : await time("filter", () => filterIssuesForActor(req, rawResult));
    } catch (error) {
      overlappedDownstream.promise?.catch(() => {});
      throw error;
    }
    let result: typeof visibleRows;
    let standardTrust: boolean;
    try {
      [result, standardTrust] = await Promise.all([
        time("redact_edges", () => redactIssueRelationEdgesOnRows(req, companyId, visibleRows)) as Promise<typeof visibleRows>,
        isStandardTrustRequest(db, req, companyId),
      ]);
    } catch (error) {
      overlappedDownstream.promise?.catch(() => {});
      throw error;
    }
    if (!standardTrust) {
      result = result.map((row) => ({ ...row, goalId: null }));
    }
    if (view === "index") {
      const body = result.map((issue) =>
        toCompactIssue(issue, { listProjection: "index" }),
      );
      const serialized = options.skipEtag ? null : serializeCompactIssueList(body);
      return {
        kind: "compact",
        body,
        etag: serialized?.etag ?? "",
        ...(serialized ? { serializedBody: serialized.serializedBody, bodyBytes: serialized.bodyBytes } : {}),
        cacheControl: "private, must-revalidate",
        pagination,
        serverTimingPhases: timing?.phases(),
      };
    }
    const {
      interruptions,
      handoffStates,
      recoveryActionByIssue,
      channelPaths,
    } = await (overlappedDownstream.promise ?? startDownstreamEnrichment(result));
    const issuesWithActiveRecovery = result.filter((issue) => recoveryActionByIssue.has(issue.id));
    if (issuesWithActiveRecovery.length > 0) {
      const actor = getActorInfo(req);
      await time("revalidate_recovery", () =>
        Promise.all(
          issuesWithActiveRecovery.map(async (issue) => {
            const activeRecoveryAction = recoveryActionByIssue.get(issue.id) ?? null;
            if (!activeRecoveryAction) return;
            const revalidated = await revalidateActiveSourceRecoveryForRead({
              issue,
              trigger: "read_projection",
              actor,
              activeRecoveryAction,
            });
            if (revalidated) recoveryActionByIssue.set(issue.id, revalidated);
            else recoveryActionByIssue.delete(issue.id);
          }),
        ),
      );
    }
    if (compactView) {
      const compactResult = result.map((issue) =>
        toCompactIssue(issue, {
          activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, recoveryActionByIssue.get(issue.id) ?? null),
          interruption: interruptions.get(issue.id) ?? null,
          successfulRunHandoff: handoffStates.get(issue.id) ?? null,
          ...(view === "rows" ? { listProjection: "rows" as const } : {}),
        }),
      );
      const serialized = options.skipEtag ? null : serializeCompactIssueList(compactResult);
      return {
        kind: "compact",
        body: compactResult,
        etag: serialized?.etag ?? "",
        ...(serialized ? { serializedBody: serialized.serializedBody, bodyBytes: serialized.bodyBytes } : {}),
        cacheControl: "private, must-revalidate",
        pagination,
        serverTimingPhases: timing?.phases(),
      };
    }
    const resolvedChannelPaths = channelPaths ?? new Map<string, string>();
    return {
      kind: "full",
      body: result.map((issue) => ({
        ...stripIssueClaimTokenHash(issue),
        channelPath: issue.channelId ? (resolvedChannelPaths.get(issue.channelId) ?? null) : null,
        successfulRunHandoff: handoffStates.get(issue.id) ?? null,
        activeRecoveryAction: withoutRecoveryTextForSupportSession(req.actor, recoveryActionByIssue.get(issue.id) ?? null),
        interruption: interruptions.get(issue.id) ?? null,
      })),
      pagination,
      serverTimingPhases: timing?.phases(),
    };
  }

  async function handleInboxMineSnapshot(req: Request, res: Response, companyId: string) {
    const startedAt = Date.now();
    const timing = createInboxMineTiming();
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    if (Object.keys(req.query).length > 0) {
      res.status(400).json({ error: "The Mine snapshot does not accept query parameters" });
      return;
    }
    const userId = req.actor.userId;
    if (!userId) throw new HttpError(401, "A signed-in user is required");
    const [readCondition, canReadCompanyScope] = await timing.time("access", () => Promise.all([
      issueReadSqlCondition(db, req.actor),
      actorCanReadCompanyScope(req, companyId),
    ]));
    const listFilters: IssueFilters = {
      readCondition, touchedByUserId: userId, touchedCandidates: "participation", inboxArchivedByUserId: userId,
      status: INBOX_MINE_ISSUE_STATUS_FILTER, listProjection: "index",
      sortField: "updated", sortDir: "desc", limit: 100,
      includeRoutineExecutions: true, includeLiveDescendantSummary: true,
    };
    const readCompact = async (filters: IssueFilters, projection: "index" | "rows", listOptions?: IssueListOptions) => {
      const prepared = await prepareIssueListForActor(req, companyId, filters, projection, {
        listOptions,
        canReadCompanyScope,
        skipEtag: true,
      });
      if (prepared.kind !== "compact") throw new Error("Expected compact inbox rows");
      return prepared.body;
    };
    const requestKey = issueListRequestKey({ req, companyId, normalizedQuery: { view: "mine-snapshot" }, route: "GET /api/companies/:companyId/inbox/mine" });
    const coordinated = await coordinateIssueListGet({
      req, companyId, requestKey, allowTtlCache: false, retireOnCompanyChange: true, diagnostics: opts.issueListDiagnostics,
      compute: async () => {
        const body = { companyId, userId, ...await readInboxMine({
          loadIssues: (issueOpts) => timing.time("issues", () => readCompact(listFilters, "index", {
            timePhase: timing.listPhases,
            ...(canReadCompanyScope && issueOpts?.onPageRows
              ? { onPageRowRefs: issueOpts.onPageRows }
              : {}),
          })),
          loadFailures: (failureOpts) => timing.time("failures", async () => {
            if (!canReadCompanyScope) throw new HttpError(403, "Run telemetry is outside this actor's authorization boundary");
            const runs = latestFailedRunsByAgent(await heartbeat.list(companyId, undefined, 200, { summary: true, latestFailuresOnly: true }));
            if (runs.length === 0) return [];
            const preloadedRegistries = readPreloadedHeartbeatRunRedactions(runs);
            const viewerUserId = req.actor.type === "board" ? getActorInfo(req).actorId : null;
            const redactPromise = runRedactions.prepareRedactorForRuns(
              companyId,
              runs.map((run) => run.id),
              viewerUserId,
              preloadedRegistries ? { preloadedRegistries } : undefined,
            );
            redactPromise.catch(() => {});
            const [decisions, hiddenRuns] = await Promise.all([
              getHeartbeatRunReadDecisions(db, access, req.actor, runs, {
                verifiedCompanyScopeReadId: companyId,
              }),
              runsHiddenFromSupportSession(db, req.actor, companyId, runs.map((run) => run.id)),
            ]);
            const authorizedRuns = runs.map((run, index) =>
              decisions[index] && !hiddenRuns.has(run.id) ? run : redactHeartbeatRunListRow(run),
            );
            failureOpts?.onCandidateRuns?.(authorizedRuns);
            const redact = await redactPromise;
            return redact(authorizedRuns);
          }),
          loadContext: (ids, projection) => timing.time(projection === "index" ? "parents" : "failure_context", () => readCompact({
            readCondition, issueIds: ids, listProjection: projection, sortField: "id", sortDir: "asc", limit: 100, includeRoutineExecutions: true,
          }, projection)),
          sourceError: (error, source) => {
            logger.warn({ err: error, companyId, source }, "inbox source read failed");
            return {
              status: error instanceof HttpError ? error.status : 503,
              message: error instanceof HttpError && error.status < 500 ? error.message
                : source === "failures" ? "Could not load failed runs" : "Could not load task context",
            };
          },
        }) };
        // Requests that coalesce onto this read report its phases too.
        return { kind: "inbox" as const, body, serverTimingPhases: timing.phases() };
      },
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Paperclip-Request-Cache", coordinated.cacheStatus);
    res.setHeader("Server-Timing", timing.header(
      coordinated.response?.kind === "inbox" ? coordinated.response.serverTimingPhases : undefined,
    ));
    if (!coordinated.response) {
      res.setHeader("Retry-After", String(coordinated.retryAfterSeconds ?? 1));
      res.status(429).json({ error: "Too many concurrent issue-list requests for this actor/client", retryAfterSeconds: coordinated.retryAfterSeconds ?? 1 });
      return;
    }
    const serializedBody = JSON.stringify(coordinated.response.body);
    logIssueListRequest({ req, res, companyId, requestKey, startedAt, cacheStatus: coordinated.cacheStatus,
      bodyBytes: Buffer.byteLength(serializedBody, "utf8"), etagOutcome: "none", identicalInFlightCount: coordinated.identicalInFlightCount });
    res.type("application/json").send(serializedBody);
  }
  return { withoutGoogleReviewsForSupportSession, readChatBootstrapPayloads, readChatBootstrapPayload, prepareIssueListForActor, handleInboxMineSnapshot };
}
