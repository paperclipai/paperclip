import { GROK_CHAT_OFFER_MARKDOWN_KEY, RENDERED_TASK_MARKDOWN_KEYS } from "../../lib/task-markdown-context.js";
import { readOnboardingWelcomeAnswer } from "../onboarding-interview.js";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { assets, companies, issueAttachments } from "@paperclipai/db";
import type { Db, agents, agentTaskSessions, heartbeatRuns } from "@paperclipai/db";
import { readByEarlierTurnCommentIds } from "../queued-comment-delivery.js";
import { AUTOMATION_CONVERSATION_ORIGIN_KIND, FAST_RESPONSE_AGENT_GUIDANCE, ONBOARDING_CHAT_ORIGIN_KIND, ONBOARDING_FIRST_TASK_ORIGIN_KIND, RESPONSIBILITY_BAR_ORIGIN_KIND, RESPONSIBILITY_DASHBOARD_ORIGIN_KIND, RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND, fastResponseHistoryBody, isValidIanaTimeZone } from "@paperclipai/shared";
import type { PaperclipTurnContext } from "@paperclipai/adapter-utils/server-utils";
import { parseObject } from "../../adapters/utils.js";
import { isConversation } from "../agent-conversations.js";
import { chatCompletionInstruction } from "../chat-completion-delivery.js";
import { getConversationConfirmationContext } from "../conversation-confirmation-context.js";
import { buildExecutionContinuation } from "../execution-continuation.js";
import { getIssueContinuationSummaryDocument } from "../issue-continuation-summary.js";
import type { issueService } from "../issues.js";
import { createRunSecretRedactionRegistry, redactRegisteredSecretValues } from "../run-secret-redaction.js";
import { loadProjectChatRoomContext } from "../project-chat.js";
import { getTaskPlanContext } from "../task-plan-context.js";
import { loadResponsibilityBarGuidance } from "../responsibility-bar-guidance.js";
import { loadAutomationConversationGuidance } from "../automation-conversation-guidance.js";
import { loadDashboardConversationGuidance } from "../responsibility-dashboard-guidance.js";
import { loadStatusRefreshReminder, loadStatusUpdateGuidance } from "../responsibility-status-guidance.js";
import { loadResponsibilityStandardsForIssueInTx } from "../coordination/responsibility-access.js";
import { loadStandingCheckGuidance } from "../routine-standing-checks.js";
import type { TrustPresetResolution } from "../trust-preset-resolver.js";
import { liveVoiceExecutionGuidance } from "../voice/voice-execution-guidance.js";
import { buildPaperclipWakePayload, ConfigurationIncompleteFailure, readHeartbeatWakeComments, PAPERCLIP_WAKE_PAYLOAD_KEY, type createHeartbeatRunPreparation } from "./run-preparation.js";
import { buildPaperclipTaskMarkdown } from "./task-markdown.js";
import { connectionGuidanceFor, issueHasConnectionCard, wakeNeedsConnectionGuidance } from "./connection-guidance.js";
import { deriveCommentId, extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import { workspacePreferenceService } from "../workspace-preferences.js";
import { heartbeatExternalProvider } from "./external-provider.js";
import { readNativeReviewAssignmentContext } from "../native-runtime/native-review-participant.js";

type RunPreparation = ReturnType<typeof createHeartbeatRunPreparation>;
type IssueContext = NonNullable<Awaited<ReturnType<RunPreparation["getIssueExecutionContext"]>>>;

export interface HeartbeatTaskContextInput {
  run: Pick<typeof heartbeatRuns.$inferSelect, "id"> &
    Partial<Pick<typeof heartbeatRuns.$inferSelect, "runtimeMode" | "runnerProfileJson" | "retryOfRunId">>;
  agent: Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType"> &
    Partial<Pick<typeof agents.$inferSelect, "adapterConfig">>;
  task: {
    issueRef: Pick<IssueContext,
      "id" | "identifier" | "title" | "status" | "priority" | "workMode" |
      "conversationAgentId" | "description" | "projectId"> | null;
    issueContext: IssueContext | null;
    context: Record<string, unknown>;
    taskSession: Pick<typeof agentTaskSessions.$inferSelect, "lastRunId"> | null;
  };
  policy: {
    recovering?: boolean;
    trustPreset: Pick<TrustPresetResolution, "kind">;
    experimentalInstanceSettings: { enableSimplifiedEnglishInteractions?: boolean; enableResponsibilities?: boolean; enableInstallableRoutines?: boolean; enableCodeMode?: boolean; enableInteractiveDecisionViews?: boolean };
  };
  services: {
    issuesSvc: Pick<ReturnType<typeof issueService>, "getAncestors">;
    getPinnedSkillTestContext: RunPreparation["getPinnedSkillTestContext"];
  };
  preloaded?: {
    wakeCommentsPromise?: Promise<Awaited<ReturnType<typeof readHeartbeatWakeComments>>>;
    redactionValuesPromise?: Promise<string[]>;
    companyIssuePrefixPromise?: Promise<{ issuePrefix: string } | undefined>;
    readByEarlierTurnPromise?: Promise<Set<string>>;
    wakeAttachmentsPromise?: Promise<
      Array<{
        id: string;
        issueCommentId: string | null;
        filename: string | null;
        contentType: string | null;
        byteSize: number | null;
      }>
    >;
    conversationOwnerPreferencePromise?: Promise<Awaited<ReturnType<ReturnType<typeof workspacePreferenceService>["get"]>> | null>;
    conversationConfirmationsPromise?: Promise<Awaited<ReturnType<typeof getConversationConfirmationContext>>>;
    continuationSummaryPromise?: Promise<Awaited<ReturnType<typeof getIssueContinuationSummaryDocument>>>;
    executionContinuationPromise?: Promise<Awaited<ReturnType<typeof buildExecutionContinuation>> | null>;
    taskPlanPromise?: Promise<Awaited<ReturnType<typeof getTaskPlanContext>>>;
  };
}

function unwrapSettled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Rebuilds task prompt fields on the run's context; acquires no execution resources. */
export async function prepareHeartbeatTaskContext(db: Db, input: HeartbeatTaskContextInput) {
  const { run, agent } = input;
  const { issueRef, issueContext, context, taskSession } = input.task;
  const { trustPreset, experimentalInstanceSettings } = input.policy;
  const { issuesSvc, getPinnedSkillTestContext } = input.services;
  const admittedScope = parseObject(context.paperclipAgentJwtScope);
  if (!input.policy.recovering || (admittedScope.kind !== "standard" && admittedScope.kind !== "skill_test")) {
    const savedIssue = parseObject(context.paperclipIssue);
    const skillTest = input.policy.recovering
      ? savedIssue.workMode === "skill_test" || Boolean(context.paperclipSkillTest)
      : issueRef?.workMode === "skill_test";
    context.paperclipAgentJwtScope = skillTest && issueRef
      ? { kind: "skill_test", issueId: issueRef.id }
      : { kind: "standard" };
  }
  const isSkillTest = parseObject(context.paperclipAgentJwtScope).kind === "skill_test";
  const exposeLowTrustRaw = trustPreset.kind === "low_trust_review";
  const wakeCommentId = deriveCommentId(context, null);
  const commentIds = [...new Set([...extractWakeCommentIds(context), ...(wakeCommentId ? [wakeCommentId] : [])])];
  const onboardingChat = issueContext?.originKind === ONBOARDING_CHAT_ORIGIN_KIND;
  const interactionId = readNonEmptyString(context.interactionId);
  const acceptedPlan = (() => {
    const accepted = parseObject(
      parseObject(context.planReviewInteraction).acceptedTargetRevision,
    );
    const revisionId = readNonEmptyString(accepted.revisionId);
    if (!revisionId) return null;
    return {
      documentId: readNonEmptyString(accepted.documentId),
      revisionId,
      revisionNumber:
        typeof accepted.revisionNumber === "number"
          ? accepted.revisionNumber
          : null,
    };
  })();

  const summaryPromise = issueRef && !isConversation(issueContext)
    ? (input.preloaded?.continuationSummaryPromise ?? getIssueContinuationSummaryDocument(db, issueRef.id))
    : Promise.resolve(null);
  // Skip the ancestor lookup query completely when issueContext already proves
  // parentId is null (all chat conversations and root issues), or pass the known
  // parentId so getAncestors skips its initial parent_id lookup query.
  const ancestorsPromise = !issueRef
    ? Promise.resolve([])
    : issueContext && issueContext.id === issueRef.id
      ? issueContext.parentId === null
        ? Promise.resolve([])
        : issuesSvc.getAncestors(issueRef.id, { parentId: issueContext.parentId })
      : issuesSvc.getAncestors(issueRef.id);
  const pinnedSkillTestPromise = isSkillTest && issueRef
    ? getPinnedSkillTestContext(agent.companyId, issueRef.id)
    : Promise.resolve(null);
  const targetIssueId = readNonEmptyString(context.issueId);
  const wakeCommentsPromise =
    input.preloaded?.wakeCommentsPromise ??
    readHeartbeatWakeComments(db, agent.companyId, targetIssueId, commentIds, run.id);
  const issueRedactionValuesPromise =
    input.preloaded?.redactionValuesPromise ??
    (issueRef
      ? createRunSecretRedactionRegistry(db).redactionValuesForIssue(agent.companyId, issueRef.id)
      : Promise.resolve<string[]>([]));
  // Start attachment and earlier-turn reads in parallel with wakeCommentsPromise
  // when the wake comment list fits within the inline window (8 comments).
  const canOverlapWakeCommentSubreads = Boolean(
    typeof db.select === "function" && targetIssueId && commentIds.length > 0 && commentIds.length <= 8,
  );
  const overlappedReadByEarlierTurnPromise =
    input.preloaded?.readByEarlierTurnPromise ??
    (canOverlapWakeCommentSubreads
      ? readByEarlierTurnCommentIds(db, {
          companyId: agent.companyId,
          issueId: targetIssueId!,
          agentId: agent.id,
          commentIds,
          currentRunId: run.id ?? null,
        }).catch(() => new Set<string>())
      : undefined);
  const overlappedWakeAttachmentsPromise =
    input.preloaded?.wakeAttachmentsPromise ??
    (canOverlapWakeCommentSubreads
      ? db
          .select({
            id: issueAttachments.id,
            issueCommentId: issueAttachments.issueCommentId,
            filename: assets.originalFilename,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
          })
          .from(issueAttachments)
          .innerJoin(
            assets,
            and(
              eq(issueAttachments.assetId, assets.id),
              eq(assets.companyId, agent.companyId),
            ),
          )
          .where(
            and(
              eq(issueAttachments.companyId, agent.companyId),
              eq(issueAttachments.issueId, targetIssueId!),
              inArray(issueAttachments.issueCommentId, commentIds),
            ),
          )
          .orderBy(desc(issueAttachments.createdAt), desc(issueAttachments.id))
          .limit(21)
          .then((rows) => rows)
      : undefined);
  overlappedWakeAttachmentsPromise?.catch(() => {});

  const earlyExecutionContinuationPromise =
    issueRef && !isConversation(issueContext) && issueContext?.assigneeAgentId === agent.id && !isSkillTest
      ? (input.preloaded?.executionContinuationPromise ??
          buildExecutionContinuation({
            db,
            companyId: agent.companyId,
            issueId: issueRef.id,
            agentId: agent.id,
            runId: run.id,
            currentRunRetryTarget: run.retryOfRunId,
            hasChildIssues: (issueContext as { hasChildIssues?: boolean }).hasChildIssues,
            context: { ...context },
            previousContextRunId: taskSession?.lastRunId,
            summary: null,
            exposeLowTrustRaw,
          }))
      : null;
  earlyExecutionContinuationPromise?.catch(() => {});

  const loadContinuationAndWake = async () => {
    const [summaryRead, wakeCommentsRead, pinnedRead] = await Promise.allSettled([
      summaryPromise,
      wakeCommentsPromise,
      isSkillTest ? pinnedSkillTestPromise : Promise.resolve(null),
    ]);
    if (summaryRead.status === "rejected" || wakeCommentsRead.status === "rejected") {
      return null;
    }
    if (isSkillTest && (pinnedRead.status === "rejected" || !pinnedRead.value)) {
      return null;
    }
    const continuationSummaryValue = summaryRead.value;
    const safeContinuationSummaryValue = continuationSummaryValue;
    const continuationContext: Record<string, unknown> = { ...context };
    if (continuationSummaryValue) {
      continuationContext.paperclipContinuationSummary = {
        key: safeContinuationSummaryValue!.key,
        title: safeContinuationSummaryValue!.title,
        body: safeContinuationSummaryValue!.body,
        sourceTrust: safeContinuationSummaryValue!.sourceTrust ?? null,
        updatedAt: safeContinuationSummaryValue!.updatedAt.toISOString(),
      };
    } else {
      delete continuationContext.paperclipContinuationSummary;
    }
    if (isSkillTest && pinnedRead.status === "fulfilled" && pinnedRead.value) {
      continuationContext.paperclipSkillTest = {
        ...pinnedRead.value,
        directive:
          "Use this pinned file inventory as the exact skill revision under test, regardless of synced runtime skills.",
      };
    } else {
      delete continuationContext.paperclipSkillTest;
    }
    const executionContinuationPromise =
      issueRef && !isConversation(issueContext) && issueContext?.assigneeAgentId === agent.id
        ? (earlyExecutionContinuationPromise
            ? earlyExecutionContinuationPromise.then((envelope) =>
                envelope && safeContinuationSummaryValue?.body
                  ? { ...envelope, completedWork: safeContinuationSummaryValue.body }
                  : envelope,
              )
            : buildExecutionContinuation({
                db,
                companyId: agent.companyId,
                issueId: issueRef.id,
                agentId: agent.id,
                runId: run.id,
                currentRunRetryTarget: run.retryOfRunId,
                hasChildIssues: (issueContext as { hasChildIssues?: boolean }).hasChildIssues,
                context: continuationContext,
                previousContextRunId: taskSession?.lastRunId,
                summary: safeContinuationSummaryValue?.body ?? null,
                exposeLowTrustRaw,
              }))
        : Promise.resolve(null);
    const [executionContinuationRes, paperclipWakePayloadRes] = await Promise.allSettled([
      executionContinuationPromise,
      buildPaperclipWakePayload({
        db,
        companyId: agent.companyId,
        agentId: agent.id,
        runId: run.id,
        contextSnapshot: continuationContext,
        executionContinuationPromise,
        wakeCommentRows: wakeCommentsRead.value,
        continuationSummary: continuationSummaryValue,
        issueSummary: issueRef
          ? {
              id: issueRef.id,
              identifier: issueRef.identifier,
              title: issueRef.title,
              description: issueContext?.description ?? null,
              status: issueRef.status,
              priority: issueRef.priority,
              workMode: issueRef.workMode,
              projectId: issueRef.projectId,
              executionPolicy: issueContext?.executionPolicy ?? null,
              originKind: issueContext?.originKind ?? null,
            }
          : null,
        exposeLowTrustRaw,
        simplifiedEnglishInteractions:
          experimentalInstanceSettings.enableSimplifiedEnglishInteractions ===
          true,
        preloadedRedactionValues: issueRedactionValuesPromise,
        preloadedReadByEarlierTurnPromise: overlappedReadByEarlierTurnPromise,
        preloadedAttachmentRowsDescPromise: overlappedWakeAttachmentsPromise,
      }),
    ]);
    if (executionContinuationRes.status === "rejected") throw executionContinuationRes.reason;
    if (paperclipWakePayloadRes.status === "rejected") throw paperclipWakePayloadRes.reason;
    const executionContinuation = executionContinuationRes.value;
    continuationContext.executionContinuation = executionContinuation;
    const paperclipWakePayload = paperclipWakePayloadRes.value;
    return { executionContinuation, paperclipWakePayload };
  };

  const [
    summary,
    ancestors,
    pinnedSkillTestRead,
    wakeComments,
    continuationAndWakeResult,
    liveVoiceGuidanceResult,
    conversationOwnerPreferenceResult,
    chatCompanyResult,
    welcomeResult,
    responsibilityBarGuidanceResult,
    automationConversationGuidanceResult,
    responsibilityStatusUpdateGuidanceResult,
    responsibilityDashboardGuidanceResult,
    responsibilityStatusReminderResult,
    responsibilityStandardsGuidanceResult,
    conversationConfirmationsResult,
    taskPlanResult,
    standingChecksResult,
    issueRedactionValuesResult,
    projectChatRoomResult,
    connectionCardResult,
  ] = await Promise.allSettled([
    summaryPromise,
    ancestorsPromise,
    pinnedSkillTestPromise,
    wakeCommentsPromise,
    loadContinuationAndWake(),
    issueContext?.chatAssignedAgentId === agent.id && issueContext.chatProvider === "speko"
      ? liveVoiceExecutionGuidance(db, { companyId: agent.companyId, issueId: issueContext.id, agentId: agent.id })
      : Promise.resolve(null),
    isConversation(issueContext) && issueContext?.conversationUserId && !input.policy.recovering
      ? (input.preloaded?.conversationOwnerPreferencePromise ?? workspacePreferenceService(db).get(issueContext.conversationUserId))
      : Promise.resolve(null),
    issueRef?.conversationAgentId && !issueRef.identifier
      ? (input.preloaded?.companyIssuePrefixPromise ??
        db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, agent.companyId)).then((rows) => rows[0]))
      : Promise.resolve(undefined),
    onboardingChat && issueRef && interactionId
      && context.interactionKind === "ask_user_questions" && context.interactionStatus === "answered"
      ? readOnboardingWelcomeAnswer(db, { companyId: agent.companyId, agentId: agent.id, issueId: issueRef.id, interactionId })
      : Promise.resolve(null),
    experimentalInstanceSettings.enableResponsibilities === true && issueRef && issueContext
      && issueContext.originKind === RESPONSIBILITY_BAR_ORIGIN_KIND
      ? loadResponsibilityBarGuidance(db, {
        issue: {
          id: issueRef.id,
          companyId: agent.companyId,
          originKind: issueContext.originKind,
          originId: issueContext.originId ?? null,
          assigneeAgentId: issueContext.assigneeAgentId ?? null,
        },
        agentId: agent.id,
      })
      : Promise.resolve(null),
    experimentalInstanceSettings.enableResponsibilities === true && issueRef && issueContext
      && issueContext.originKind === AUTOMATION_CONVERSATION_ORIGIN_KIND
      ? loadAutomationConversationGuidance(db, {
        issue: {
          id: issueRef.id,
          companyId: agent.companyId,
          originKind: issueContext.originKind,
          originId: issueContext.originId ?? null,
          assigneeAgentId: issueContext.assigneeAgentId ?? null,
        },
        agentId: agent.id,
      })
      : Promise.resolve(null),
    experimentalInstanceSettings.enableResponsibilities === true && issueRef && issueContext
      && issueContext.originKind === RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND
      ? loadStatusUpdateGuidance(db, {
        issue: {
          id: issueRef.id,
          companyId: agent.companyId,
          originKind: issueContext.originKind,
          originId: issueContext.originId ?? null,
          assigneeAgentId: issueContext.assigneeAgentId ?? null,
        },
        agentId: agent.id,
        runId: run.id,
      })
      : Promise.resolve(null),
    experimentalInstanceSettings.enableResponsibilities === true && issueRef && issueContext
      && issueContext.originKind === RESPONSIBILITY_DASHBOARD_ORIGIN_KIND
      ? loadDashboardConversationGuidance(db, {
        issue: {
          id: issueRef.id,
          companyId: agent.companyId,
          originKind: issueContext.originKind,
          originId: issueContext.originId ?? null,
          assigneeAgentId: issueContext.assigneeAgentId ?? null,
        },
        agentId: agent.id,
      })
      : Promise.resolve(null),
    experimentalInstanceSettings.enableResponsibilities === true && issueRef && issueContext
      && !isConversation(issueContext) && (issueRef.workMode ?? "standard") === "standard"
      && issueContext.originKind !== RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND
      ? loadStatusRefreshReminder(db, {
        issue: {
          id: issueRef.id,
          companyId: agent.companyId,
          projectId: issueRef.projectId ?? null,
          originKind: issueContext.originKind ?? null,
          assigneeAgentId: issueContext.assigneeAgentId ?? null,
        },
        agentId: agent.id,
      })
      : Promise.resolve(null),
    experimentalInstanceSettings.enableResponsibilities === true &&
      issueRef &&
      issueContext &&
      !isConversation(issueContext)
      ? loadResponsibilityStandardsForIssueInTx(db, agent.companyId, issueRef.id, {
          actorType: "agent",
          actorId: agent.id,
          userId: null,
          agentId: agent.id,
          isInstanceAdmin: false,
          isLocalImplicit: false,
        }).then((items) =>
          items.length > 0
            ? items
                .map(
                  (item) =>
                    `<responsibility_standards title=${JSON.stringify(item.title)}>\n${item.standardsMarkdown.trim()}\n</responsibility_standards>`,
                )
                .join("\n\n")
            : null,
        )
      : Promise.resolve(null),
    issueRef && isConversation(issueContext)
      ? (input.preloaded?.conversationConfirmationsPromise ??
        getConversationConfirmationContext({ db, companyId: agent.companyId, issueId: issueRef.id, agentId: agent.id }))
      : Promise.resolve(null),
    issueRef && !isConversation(issueContext) && !acceptedPlan
      ? (input.preloaded?.taskPlanPromise ??
        getTaskPlanContext({
          db,
          companyId: agent.companyId,
          issueId: issueRef.id,
          approvedRevisionId: undefined,
          exposeLowTrustRaw,
        }))
      : issueRef && !isConversation(issueContext)
        ? getTaskPlanContext({
            db,
            companyId: agent.companyId,
            issueId: issueRef.id,
            approvedRevisionId: acceptedPlan?.revisionId,
            exposeLowTrustRaw,
          })
        : Promise.resolve(null),
    !issueRef && experimentalInstanceSettings.enableResponsibilities === true
      && readNonEmptyString(context.wakeReason) === "heartbeat_timer"
      ? loadStandingCheckGuidance(db, { companyId: agent.companyId, agentId: agent.id })
      : Promise.resolve(null),
    issueRedactionValuesPromise,
    issueRef && issueContext?.conversationProjectId
      ? loadProjectChatRoomContext(db, { companyId: agent.companyId, issueId: issueRef.id, agentId: agent.id })
      : Promise.resolve(null),
    issueRef ? issueHasConnectionCard(db, issueRef.id) : Promise.resolve(false),
  ]);
  if (summary.status === "rejected") throw summary.reason;
  if (ancestors.status === "rejected") throw ancestors.reason;
  if (pinnedSkillTestRead.status === "rejected") throw pinnedSkillTestRead.reason;
  if (wakeComments.status === "rejected") throw wakeComments.reason;
  const wakeCommentRows = wakeComments.value;
  const selectedWakeComment = issueRef && wakeCommentId ? wakeCommentRows.find(comment => comment.id === wakeCommentId && comment.issueId === issueRef.id) ?? null : null;
  const wakeCommentContext = selectedWakeComment ? {
    id: selectedWakeComment.id,
    body: selectedWakeComment.deletedAt ? "" : selectedWakeComment.body,
    authorType: selectedWakeComment.authorType,
    authorAgentId: selectedWakeComment.authorAgentId,
    authorUserId: selectedWakeComment.authorUserId,
    presentation: selectedWakeComment.deletedAt ? null : selectedWakeComment.presentation,
    metadata: selectedWakeComment.deletedAt ? null : selectedWakeComment.metadata,
    deletedAt: selectedWakeComment.deletedAt,
    deletedByType: selectedWakeComment.deletedByType,
    deletedByAgentId: selectedWakeComment.deletedByAgentId,
    deletedByUserId: selectedWakeComment.deletedByUserId,
    deletedByRunId: selectedWakeComment.deletedByRunId,
    sourceTrust: selectedWakeComment.sourceTrust,
  } : null;
  const continuationSummary = summary.value;
  const issueAncestors = ancestors.value;
  const pinnedSkillTestContext = pinnedSkillTestRead.value;
  const safeContinuationSummary = continuationSummary;
  const safeWakeCommentContext = wakeCommentContext;
  if (continuationSummary) {
    context.paperclipContinuationSummary = {
      key: safeContinuationSummary!.key,
      title: safeContinuationSummary!.title,
      body: safeContinuationSummary!.body,
      sourceTrust: safeContinuationSummary!.sourceTrust ?? null,
      updatedAt: safeContinuationSummary!.updatedAt.toISOString(),
    };
  } else {
    delete context.paperclipContinuationSummary;
  }
  if (isSkillTest && !pinnedSkillTestContext) {
    throw new ConfigurationIncompleteFailure("The skill test's saved version is unavailable.", {
      configurationIncomplete: { reason: "skill_unavailable", actionUrl: "/skills" },
    });
  }
  if (pinnedSkillTestContext) {
    context.paperclipSkillTest = {
      ...pinnedSkillTestContext,
      directive:
        "Use this pinned file inventory as the exact skill revision under test, regardless of synced runtime skills.",
    };
  } else {
    delete context.paperclipSkillTest;
  }
  const { executionContinuation, paperclipWakePayload } = unwrapSettled(continuationAndWakeResult)!;
  context.executionContinuation = executionContinuation;
  const liveVoiceGuidance = unwrapSettled(liveVoiceGuidanceResult);
  const conversationOwnerPreference = unwrapSettled(conversationOwnerPreferenceResult);
  const chatCompany = unwrapSettled(chatCompanyResult);
  const welcome = unwrapSettled(welcomeResult);
  const responsibilityBarGuidance = unwrapSettled(responsibilityBarGuidanceResult);
  const automationConversationGuidance = unwrapSettled(automationConversationGuidanceResult);
  const responsibilityStatusUpdateGuidance = unwrapSettled(responsibilityStatusUpdateGuidanceResult);
  const responsibilityDashboardGuidance = unwrapSettled(responsibilityDashboardGuidanceResult);
  const responsibilityStatusReminder = unwrapSettled(responsibilityStatusReminderResult);
  const responsibilityStandardsGuidance = unwrapSettled(responsibilityStandardsGuidanceResult);
  const conversationConfirmations = unwrapSettled(conversationConfirmationsResult);
  const taskPlan = unwrapSettled(taskPlanResult);
  const standingChecks = unwrapSettled(standingChecksResult);
  const issueRedactionValues = unwrapSettled(issueRedactionValuesResult);
  if (paperclipWakePayload) {
    context[PAPERCLIP_WAKE_PAYLOAD_KEY] = paperclipWakePayload;
  } else {
    delete context[PAPERCLIP_WAKE_PAYLOAD_KEY];
  }
  const safeWakeComments = (paperclipWakePayload?.comments ?? []).flatMap(
    (comment) =>
      typeof comment.id === "string" && typeof comment.body === "string"
        ? [
            {
              id: comment.id,
              body: fastResponseHistoryBody({ body: comment.body, origin: typeof comment.origin === "string" ? comment.origin : null }),
              attachments: Array.isArray(comment.attachments)
                ? comment.attachments.flatMap((attachment) => {
                    const descriptor = parseObject(attachment);
                    const id = readNonEmptyString(descriptor.id);
                    const filename = readNonEmptyString(
                      descriptor.filename,
                    );
                    const contentType = readNonEmptyString(
                      descriptor.contentType,
                    );
                    const contentPath = readNonEmptyString(
                      descriptor.contentPath,
                    );
                    const byteSize = descriptor.byteSize;
                    return id &&
                      filename &&
                      contentType &&
                      contentPath &&
                      typeof byteSize === "number"
                      ? [
                          {
                            id,
                            filename,
                            contentType,
                            byteSize,
                            contentPath,
                          },
                        ]
                      : [];
                  })
                : [],
            },
          ]
        : [],
  );
  // Always replace caller-supplied context with the immutable, company-scoped
  // conversation snapshot. It belongs only to the endpoint's assigned agent.
  context.paperclipTaskCommunicationGuidance =
    issueContext?.chatAssignedAgentId === agent.id
      ? issueContext.chatCommunicationGuidance
      : null;
  // Use the standing chat owner's saved preferences, never worker text.
  // Recovery retains the admitted choices instead of silently changing its prompt.
  const coordinatorWorkspace = agent.adapterType === "paperclip_runner" && isConversation(issueContext)
    && issueContext?.conversationUserId
    ? input.policy.recovering
      ? context.paperclipCoordinatorWorkspaceEnabled === true
      : conversationOwnerPreference?.coordinatorWorkspaceEnabled === true
    : false;
  context.paperclipCoordinatorWorkspaceEnabled = Boolean(coordinatorWorkspace);
  const savedPersonTimeZone = input.policy.recovering
    ? readNonEmptyString(context.paperclipConversationTimeZone)
    : conversationOwnerPreference?.timeZone ?? null;
  const personTimeZone = isConversation(issueContext) && issueContext?.conversationUserId
    && savedPersonTimeZone && isValidIanaTimeZone(savedPersonTimeZone)
    ? savedPersonTimeZone
    : null;
  if (personTimeZone) context.paperclipConversationTimeZone = personTimeZone;
  else delete context.paperclipConversationTimeZone;
  const isNativeReview = readNativeReviewAssignmentContext(context) !== null;
  const externalProvider = heartbeatExternalProvider({
    run: {
      runtimeMode: run.runtimeMode ?? null,
      runnerProfileJson: run.runnerProfileJson,
    },
    agent: {
      adapterType: agent.adapterType,
      adapterConfig: agent.adapterConfig,
    },
  });
  const codeModeToolAvailable =
    experimentalInstanceSettings.enableCodeMode === true &&
    agent.adapterType === "paperclip_runner" &&
    externalProvider !== "muse" &&
    !isNativeReview;
  const taskMarkdownInput = {
    companyPrefix: chatCompany?.issuePrefix,
    coordinatorWorkspace: Boolean(coordinatorWorkspace),
    personTimeZone,
    responsibilitiesEnabled: experimentalInstanceSettings.enableResponsibilities === true,
    codeModeEnabled: experimentalInstanceSettings.enableCodeMode === true,
    codeModeToolAvailable,
    // Work a routine created, the onboarding task, bar and automation conversations and status update requests are never offered as routines.
    routineSuggestionsEnabled: experimentalInstanceSettings.enableResponsibilities === true
      && issueContext?.originKind !== "routine_execution"
      && issueContext?.originKind !== ONBOARDING_FIRST_TASK_ORIGIN_KIND
      && issueContext?.originKind !== RESPONSIBILITY_BAR_ORIGIN_KIND
      && issueContext?.originKind !== AUTOMATION_CONVERSATION_ORIGIN_KIND
      && issueContext?.originKind !== RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND
      && issueContext?.originKind !== RESPONSIBILITY_DASHBOARD_ORIGIN_KIND,
    // The bar conversation's instructions, rebuilt from the responsibility each wake.
    responsibilityBarGuidance,
    // The automation conversation's instructions, rebuilt from the task being automated each wake.
    automationConversationGuidance,
    // A status update request's instructions, rebuilt from the responsibility each wake.
    responsibilityStatusUpdateGuidance,
    // The dashboard conversation's instructions, rebuilt from the person's dashboard each wake; they differ by mode.
    responsibilityDashboardGuidance,
    // On other work under a responsibility this agent reports on: a short reminder to refresh its status.
    responsibilityStatusReminder,
    responsibilityStandardsGuidance,
    conversationConfirmations,
    onboardingChat,
    onboardingStartingPoint: welcome?.startingPoint,
    interviewLookup: welcome?.workLookup,
    onboardingGreeting: context.wakeReason === "onboarding_chat_greeting",
    issue: issueRef
      ? {
          id: issueRef.id,
          identifier: issueRef.identifier,
          title: issueRef.title,
          titleNeedsGeneration: issueContext?.titleNeedsGeneration,
          workMode: issueRef.workMode,
          conversationAgentId: issueContext?.conversationAgentId,
          executionPolicy: issueContext?.executionPolicy,
          description: issueRef.description,
        }
      : null,
    ancestors: issueAncestors,
    wakeComment: safeWakeCommentContext,
    wakeComments: safeWakeComments,
    attachmentOmissions: paperclipWakePayload?.attachmentOmissions,
    addressedInteraction: paperclipWakePayload?.addressedInteraction ?? null,
    externalChatProvider: paperclipWakePayload?.externalChatProvider,
    slackCommand: issueContext?.chatAssignedAgentId === agent.id
      ? issueContext.chatSlackCommand
      : null,
    nativeRunner: agent.adapterType === "paperclip_runner",
    interaction: {
      kind: readNonEmptyString(context.interactionKind),
      status: readNonEmptyString(context.interactionStatus),
    },
    planReview: paperclipWakePayload?.planReviewContext?.interaction
      ? {
          status: paperclipWakePayload.planReviewContext.interaction.status,
          reason: paperclipWakePayload.planReviewContext.interaction.result?.reason,
        }
      : null,
    acceptedPlanContinuation:
      readNonEmptyString(context.workspaceRefreshReason) ===
        "accepted_plan_confirmation" &&
      Object.keys(parseObject(context.acceptedPlanWakeRouting)).length ===
        0,
    acceptedPlan,
  };
  // Unlike the frozen initial communication preferences, live-call context
  // must also reach resumed turns. Rebuild it from server records each wake.
  const liveVoiceTaskPrefix = liveVoiceGuidance ? `${liveVoiceGuidance}\n\n` : "";
  context.paperclipResponsibilitiesEnabled = experimentalInstanceSettings.enableResponsibilities === true;
  context.paperclipInstallableRoutinesEnabled = experimentalInstanceSettings.enableInstallableRoutines === true;
  context.paperclipCodeModeEnabled = experimentalInstanceSettings.enableCodeMode === true;
  context.paperclipInteractiveDecisionViewsEnabled = true;
  const projectChatRoom = unwrapSettled(projectChatRoomResult);
  const assignmentPrefix = `${liveVoiceTaskPrefix}${projectChatRoom ? `${projectChatRoom}\n\n` : ""}`;
  // Experimental standing checks (enableResponsibilities): a timer wake with
  // no task carries the agent's active standing checks, rebuilt each wake.
  // A wake with no task builds no task markdown; never let that read as "null".
  const compactPlanBody = false;
  const grokChatOffer = externalProvider === "grok_bot" && context.source === "issue.comment" && context.conversationMode === true
    && issueRef?.workMode === "standard" && isConversation(issueContext) && issueContext?.originKind === "manual"
    && !liveVoiceGuidance && !paperclipWakePayload?.externalChatProvider;
  const markdown = (options: { includeDescription?: boolean; includeWakeComments?: boolean; includePlanBody?: boolean; grokChatOffer?: "full" | "compact" }) =>
    assignmentPrefix
      + [buildPaperclipTaskMarkdown({ ...taskMarkdownInput, taskPlan, ...options }), standingChecks].filter(Boolean).join("\n\n")
      + chatCompletionInstruction(context);
  let taskMarkdown = markdown({});
  let taskMarkdownAssignment = markdown({ includeWakeComments: false, ...(grokChatOffer ? { grokChatOffer: "full" } : {}) });
  const taskMarkdownCompact = markdown({ includeDescription: false, includePlanBody: compactPlanBody });
  const taskMarkdownAssignmentCompact = markdown({ includeDescription: false, includePlanBody: compactPlanBody, includeWakeComments: false });
  if (grokChatOffer) {
    context[GROK_CHAT_OFFER_MARKDOWN_KEY] = markdown({ includeWakeComments: false, grokChatOffer: "compact" });
  } else {
    delete context[GROK_CHAT_OFFER_MARKDOWN_KEY];
  }
  if (issueRef) {
    context.paperclipIssue = {
      id: issueRef.id,
      identifier: issueRef.identifier,
      title: issueRef.title,
      description: isConversation(issueContext) ? null : issueRef.description,
      workMode: issueRef.workMode,
    };
  } else {
    delete context.paperclipIssue;
  }
  if (wakeCommentContext) {
    context.paperclipWakeComment = safeWakeCommentContext;
  } else {
    delete context.paperclipWakeComment;
  }
  if (taskMarkdown) {
    context.paperclipTaskMarkdown = taskMarkdown;
  } else {
    delete context.paperclipTaskMarkdown;
  }
  if (taskMarkdownAssignment) {
    context.paperclipTaskMarkdownAssignment = taskMarkdownAssignment;
  } else {
    delete context.paperclipTaskMarkdownAssignment;
  }
  if (taskMarkdownCompact && taskMarkdownCompact !== taskMarkdown) {
    context.paperclipTaskMarkdownCompact = taskMarkdownCompact;
  } else {
    delete context.paperclipTaskMarkdownCompact;
  }
  if (taskMarkdownAssignmentCompact && taskMarkdownAssignmentCompact !== taskMarkdownAssignment) {
    context.paperclipTaskMarkdownAssignmentCompact = taskMarkdownAssignmentCompact;
  } else {
    delete context.paperclipTaskMarkdownAssignmentCompact;
  }
  // The default prompt template shows "Connection tools:" through this key,
  // only on wakes that may need it.
  const connectionGuidance = connectionGuidanceFor(wakeNeedsConnectionGuidance({
    hasIssue: Boolean(issueRef),
    wakeInteractionKind: readNonEmptyString(context.interactionKind),
    issueHasConnectionCard: unwrapSettled(connectionCardResult),
    texts: [issueRef?.title, issueRef?.description, ...safeWakeComments.map((comment) => comment.body)],
  }));
  if (connectionGuidance) context.paperclipConnectionGuidance = connectionGuidance;
  else delete context.paperclipConnectionGuidance;
  context.paperclipTaskCommunicationGuidance = [context.paperclipTaskCommunicationGuidance, FAST_RESPONSE_AGENT_GUIDANCE].filter(Boolean).join("\n\n");
  if (issueRef) {
    const renderedMarkdown: Partial<Record<(typeof RENDERED_TASK_MARKDOWN_KEYS)[number], unknown>> =
      Object.fromEntries(RENDERED_TASK_MARKDOWN_KEYS.map(key => [key, context[key]]));
    const redactedWakeContext = redactRegisteredSecretValues(
      {
        paperclipIssue: context.paperclipIssue,
        paperclipWakeComment: context.paperclipWakeComment,
        paperclipTaskCommunicationGuidance: context.paperclipTaskCommunicationGuidance,
        ...renderedMarkdown,
      },
      issueRedactionValues,
    );
    context.paperclipIssue = redactedWakeContext.paperclipIssue;
    context.paperclipTaskCommunicationGuidance = redactedWakeContext.paperclipTaskCommunicationGuidance;
    if (redactedWakeContext.paperclipWakeComment) {
      context.paperclipWakeComment =
        redactedWakeContext.paperclipWakeComment;
    }
    for (const key of RENDERED_TASK_MARKDOWN_KEYS) {
      if (redactedWakeContext[key]) context[key] = redactedWakeContext[key];
    }
  }
  if (issueRef) {
    const digest = (value: string | null | undefined) =>
      value?.trim()
        ? createHash("sha256")
            .update(value.trim().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ""))
            .digest("hex")
        : null;
    const redactedIssue = parseObject(context.paperclipIssue);
    context.paperclipTurnContext = {
      version: 1,
      assignment: {
        owner: "task_markdown",
        description: {
          id: issueRef.id,
          revision: digest(readNonEmptyString(redactedIssue.description)),
        },
      },
      events: {
        owner: "wake_prompt",
        comments: safeWakeComments.map((comment) => ({
          id: comment.id,
          revision: digest(comment.body),
        })),
      },
    } satisfies PaperclipTurnContext;
  } else {
    delete context.paperclipTurnContext;
  }
  const pinnedSkillTest = pinnedSkillTestContext
    ? { key: pinnedSkillTestContext.skillKey, versionId: pinnedSkillTestContext.skillVersionId } : null;
  return { continuationSummary, executionContinuation, paperclipWakePayload, safeWakeComments, safeWakeCommentContext, pinnedSkillTest };
}
