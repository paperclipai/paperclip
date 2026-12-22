import { notifyChatRunMilestones } from "../../chat-run-milestone-notifications.js";
import { notifyNativeFinalizationWork } from "../../native-finalization-notifications.js";
import { accessService } from "../../access.js";
import { initializeRunIdentity } from "../../run-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "../../../__tests__/helpers/full-database-response-capture.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  approvals,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatGitHubConfigurations,
  chatGitHubReviews,
  chatIdentityLinks,
  chatMessageLinks,
  chatPublications,
  companies,
  companyMemberships,
  completionContracts,
  closeRegisteredClients,
  createDb,
  subscribeDatabaseWork,
  heartbeatRuns,
  issueComments,
  issueAttachments,
  issueApprovals,
  issueThreadInteractions,
  issueQuestionResponseDeliveries,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  runIdentityContexts,
  statusDecisions,
  toolApplications,
  toolConnections,
  toolOauthStates,
  chatVoiceSessions, chatVoiceReplies, chatVoiceToolCalls,
  workspaceOperations,
} from "@paperclipai/db";
import { validatePrpStructuredRunResult } from "../../../vendor/paperclip-runner/index.js";
import type {
  PrpStructuredRunResult,
  PrpTerminalState,
} from "../../../vendor/paperclip-runner/index.js";

import { startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { finalizeNativeRun, recoverCommittedNativeReviewResponse } from "../native-run-finalizer.js";
import { commitNativeStatusDecision } from "../status-decision-committer.js";
import { configureAgentLifecycle, createAgentLifecycle, processAgentLifecycle } from "../../agent-lifecycle.js";
import { createOAuthStateStore } from "../../tool-access/oauth/state.js";
import { approvalRecords } from "../../approvals.js";
import { issueApprovalService } from "../../issue-approvals.js";
import { NativeRunCoordinatorStore } from "../native-run-coordinator-store.js";
import { nativeReviewResponseWork } from "../native-review-response-work.js";
import { DELIVERY_QUEUES } from "../../delivery-work-notifications.js";
import { createDeliveryWorkCoordinator } from "../../delivery-work-coordinator.js";
import { idleWorkSnapshot } from "../../task-admission.js";
import { nativeCompletionFeedback } from "../native-completion-feedback.js";
import { hasPublishedGitHubReview, readInheritedGitHubReviewWait } from "../../chat-channels/github/review-wait.js";
import * as chatWaitAuthority from "../chat-attachment-reuse.js";
import * as publishedReviewAuthority from "../../chat-channels/github/review-wait.js";
import { toolAccessService } from "../../tool-access.js";
import { PaperclipControlPlanePort } from "../paperclip-control-plane-port.js";
import {
  authorizeNativeChatReviewPresentation,
  hasMaterializedNativeReviewResponse,
} from "../native-chat-review-presentation.js";
import * as nativeChatReviewPresentation from "../native-chat-review-presentation.js";
import { resolveChatRunPresentationAuthorizationReason } from "../../chat-run-publications.js";
import { resolveHeartbeatRunResponse } from "../../heartbeat-run-summary.js";
import { issueService } from "../../issues.js";
import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import { reconcileNativeFinalizations } from "../native-finalization-reconciler.js";
import { recoveryService } from "../../recovery/service.js";
import {
  authorizeChatConversationForBoundRun,
  isExternalChatWaitAuthorizationContention,
  resolveExternalChatResponseWaitAuthorization,
} from "../chat-attachment-reuse.js";
import { attestReviewedExternalChatRun, buildPaperclipWakePayload, heartbeatService } from "../../heartbeat.js";
import { voiceCredentialFingerprint } from "../../voice/voice-session-store.js";
import { nativeSha256 } from "../canonical.js";
import { questionResponseDeliveryValues } from "../../question-response-delivery.js";
import { resolveExternalChatQuestionResponse } from "../external-chat-question-response.js";
import { listExternalReviewWaits } from "../external-review-wait.js";
import { materializeExternalChatQuestionResponseInput } from "../external-chat-question-response-input.js";
import * as nativeInteractionBridge from "../native-interaction-bridge.js";
import { defaultGitHubReviewPolicy, type AskUserQuestionsInteraction } from "@paperclipai/shared";
import { PaperclipRunnerToolAuthority } from "../paperclip-runner-tool-authority.js";
import { createLocalDiskStorageProvider } from "../../../storage/local-disk-provider.js";
import { createStorageService } from "../../../storage/service.js";
import { subscribeAllCompanyLiveEvents } from "../../live-events.js";


export const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
export let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
export let db: ReturnType<typeof createDb>;

export function useExternalChatWaitHarness() {
  beforeAll(async () => {
    if (externalTestDatabaseUrl) {
      db = createDb(externalTestDatabaseUrl);
      return;
    }
    temporary = await startEmbeddedPostgresTestDatabase(
      "native-external-chat-wait-",
    );
    db = createDb(temporary.connectionString);
  }, 30_000);

  afterAll(async () => {
    await temporary?.cleanup();
    if (externalTestDatabaseUrl)
      await closeRegisteredClients(externalTestDatabaseUrl);
  });
}

export async function seedWaitTurn(
  provider:
    | "telegram"
    | "discord"
    | "github"
    | "microsoft-teams"
    | "slack"
    | "imessage-photon" = "telegram",
  attentionRequests: PrpStructuredRunResult["attentionRequests"] = [],
  resultOverrides: Partial<PrpStructuredRunResult> = {},
  deferCompletion = false,
  contractOverride?: { objective: string; criteria: Array<{ id: string; requirement: string }> },
) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();
  const sessionId = randomUUID();
  const runnerInstanceId = randomUUID();
  const contractId = randomUUID();
  const endpointId = randomUUID();
  const resourceId = randomUUID();
  const conversationId = randomUUID();
  const principalId = randomUUID();
  const commentId = randomUUID();
  const deliveryId = randomUUID();
  const userId = `wait-user-${randomUUID()}`;
  const applicationId = randomUUID();
  const connectionId = randomUUID();
  const contractSha256 = `external-chat-wait-${randomUUID()}`;
  // Keep prefix uniqueness as strong as the company's primary key. A five-
  // digit random prefix can collide within this fixture-heavy suite.
  const issuePrefix = `W${companyId.replaceAll("-", "").toUpperCase()}`;

  await db.insert(companies).values({
    id: companyId,
    name: "External chat wait",
    issuePrefix,
    issueCounter: 1,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Waiting chat agent",
    adapterType: "paperclip_runner",
    adapterConfig: { provider: "codex" },
    runtimeConfig: {},
    status: "active",
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    issueNumber: 1,
    identifier: `${issuePrefix}-1`,
    title: "Send the photo and wait",
    status: "in_progress",
    workMode: "standard",
    assigneeAgentId: agentId,
  });
  await db.insert(completionContracts).values({
    id: contractId,
    companyId,
    issueId,
    revision: 1,
    schemaVersion: "paperclip.completion-contract.v1",
    policyVersion: "phase6-v3",
    risk: "low",
    completionAuthority: "agent_claim_policy",
    incompleteCriteriaPolicy: "preserve_non_terminal",
    contractJson: {
      revision: "external-chat-wait-v1",
      objective: "Send the requested photo and wait for the next message",
      criteria: [
        { id: "response", requirement: "Return the requested photo" },
      ],
      ...contractOverride,
    },
    canonicalSha256: contractSha256,
    createdByActorType: "system",
    createdByActorId: "test",
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    status: "running",
    runtimeMode: "native",
    nativeIssueId: issueId,
    nativeSessionId: sessionId,
    runnerInstanceId,
    completionContractId: contractId,
    completionContractSha256: contractSha256,
    contextSnapshot: {},
  });
  await db
    .update(issues)
    .set({ executionRunId: runId })
    .where(eq(issues.id, issueId));
  await db.insert(toolApplications).values({
    id: applicationId,
    companyId,
    applicationKey: `chat:telegram:${endpointId}`,
    name: "Telegram wait",
    type: "chat",
    status: "active",
  });
  await db.insert(toolConnections).values({
    id: connectionId,
    companyId,
    applicationId,
    name: "Telegram wait",
    uid: `chat-telegram-${endpointId}`,
    connectionPurpose: "channel",
    transport: "chat_sdk",
    status: "active",
    enabled: true,
  });
  await db.insert(chatEndpoints).values({
    id: endpointId,
    companyId,
    connectionId,
    provider,
    publicId: randomUUID(),
    assignedAgentId: agentId,
    status: "active",
    providerAccountId: "telegram-bot",
    allowDirectMessages: true,
    allowUnlinkedPeople: false,
  });
  await db.insert(chatEndpointResources).values({
    id: resourceId,
    companyId,
    endpointId,
    type: provider === "github" ? "repository" : "direct_message",
    providerResourceId:
      provider === "github" ? "paperclip/test-repository" : "telegram-user",
    label:
      provider === "github"
        ? "Paperclip test repository"
        : "Telegram direct message",
    availability: "available",
    enabled: true,
  });
  await db.insert(chatConversations).values({
    id: conversationId,
    companyId,
    endpointId,
    resourceId,
    issueId,
    externalConversationId: "telegram-user",
    externalThreadId: "telegram:telegram-user",
    sessionGeneration: 1,
    externalLabel: "Telegram direct message",
    isDirectMessage: provider !== "github",
    state: "active",
  });
  await db.insert(chatExternalPrincipals).values({
    id: principalId,
    companyId,
    provider,
    providerAccountId: "telegram-bot",
    externalId: "telegram-user",
    kind: "user",
  });
  await db.insert(chatIdentityLinks).values({
    companyId,
    endpointId,
    principalId,
    paperclipUserId: userId,
    status: "linked",
  });
  await db.insert(authUsers).values({ id: userId, name: "Review owner", email: `${userId}@example.test`,
    createdAt: new Date(), updatedAt: new Date() });
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "member",
  });
  await db.insert(issueComments).values({
    id: commentId,
    companyId,
    issueId,
    authorType: "user",
    authorUserId: userId,
    body: "Send the photo, keep this task in progress, and wait.",
  });
  await db.insert(chatDeliveries).values({
    id: deliveryId,
    companyId,
    endpointId,
    conversationId,
    principalId,
    providerEventId: "telegram-wait-message",
    deduplicationKey: "telegram-wait-message",
    eventKind: "message",
    normalizedEvent: {},
    state: "processed",
    attempts: 1,
    processedAt: new Date(),
  });
  await db.insert(chatMessageLinks).values({
    companyId,
    endpointId,
    conversationId,
    deliveryId,
    commentId,
    providerMessageId: "telegram-user:1",
    direction: "inbound",
  });
  await db
    .update(heartbeatRuns)
    .set({
      contextSnapshot: {
        source: `chat:${provider}`,
        paperclipHarnessCheckedOut: true,
        issueId,
        wakeCommentId: commentId,
        wakeCommentIds: [commentId],
        paperclipWake: {
          reason: "External chat message received",
          externalChatProvider: provider,
          checkedOutByHarness: true,
          issue: { id: issueId, workMode: "standard" },
          commentIds: [commentId],
        },
      },
    })
    .where(eq(heartbeatRuns.id, runId));

  const port = new PaperclipControlPlanePort(db, {
    companyId,
    issueId,
    runId,
    agentId,
    sessionId,
    completionContractId: contractId,
    completionContractSha256: contractSha256,
    sourceInstanceId: runnerInstanceId,
    controlPlaneSourceInstanceId: `wait-control-${runId}`,
  });
  await port.openRun({
    identity: { companyId, issueId, runId, agentId, sessionId },
    backendKind: "mock",
    sourceInstanceId: runnerInstanceId,
  });
  const result: PrpStructuredRunResult = {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary:
      "The requested photo is prepared. I will wait for your next message.",
    completionClaim: {
      contractRevision: "external-chat-wait-v1",
      objectiveSatisfied: true,
      criteria: [
        {
          criterionId: "response",
          status: "satisfied",
          evidenceRefs: [],
        },
      ],
      remainingWork: [],
    },
    evidence: [],
    verification: [],
    attentionRequests,
    artifacts: [],
    continuation: {
      kind: "response_wake",
      summary: "Wait for the next authorized Telegram message.",
      idempotencyKey: `telegram-response-wait:${conversationId}`,
    },
    ...resultOverrides,
  };
  const terminal: PrpTerminalState = {
    schema: "paperclip.prp.terminal.v1",
    turnTerminalState: "completed",
    runTerminalState: "succeeded",
    reportedWorkDisposition: result.reportedWorkDisposition,
    workAssessmentId: randomUUID(),
    statusDecisionId: randomUUID(),
  };
  if (!deferCompletion) await port.completeRun({
    result,
    terminal,
    callerResultId: `wait-result-${runId}`,
  });
  await db
    .update(heartbeatRuns)
    .set({
      status: "running",
      resultJson: {
        nativeResult: result as unknown as Record<string, unknown>,
      },
      updatedAt: new Date(),
    })
    .where(eq(heartbeatRuns.id, runId));

  return {
    port, result, terminal,
    agentId,
    companyId,
    conversationId,
    endpointId,
    deliveryId,
    issueId,
    resourceId,
    runId,
    userId,
    commentId,
    principalId,
    storeBinding: { companyId, issueId, runId, agentId, normalizedSessionId: sessionId,
      runnerSourceInstanceId: runnerInstanceId, completionContractId: contractId,
      completionContractSha256: contractSha256, completionContractRevision: "external-chat-wait-v1",
      completionContractCriterionIds: ["response"] },
  };
}

export async function placeWaitTurnInSetupTest(
  fixture: Awaited<ReturnType<typeof seedWaitTurn>>,
  options: {
    credentialFingerprint?: string;
    generation?: number;
    processedAt?: Date;
    receivedAt?: Date;
    setupStep?: "provider_setup" | "test";
    testStartedAt?: Date;
  } = {},
) {
  const testStartedAt =
    options.testStartedAt ?? new Date(Date.now() - 5_000);
  const receivedAt = options.receivedAt ?? new Date(Date.now() - 4_000);
  const processedAt = options.processedAt ?? new Date(Date.now() - 3_000);
  const generation = options.generation ?? 1;
  await db
    .update(chatEndpoints)
    .set({
      status: "verifying",
      setup: {
        step: options.setupStep ?? "test",
        testStartedAt: testStartedAt.toISOString(),
        runtimeGeneration: generation,
      } as (typeof chatEndpoints.$inferSelect)["setup"] & {
        runtimeGeneration: number;
      },
      updatedAt: new Date(),
    })
    .where(eq(chatEndpoints.id, fixture.endpointId));
  await db
    .update(chatDeliveries)
    .set({
      normalizedEvent: {
        runtimeContext: {
          generation,
          credentialFingerprint:
            options.credentialFingerprint ?? "a".repeat(64),
        },
      },
      processedAt,
      receivedAt,
      updatedAt: new Date(),
    })
    .where(eq(chatDeliveries.id, fixture.deliveryId));
  return { processedAt, receivedAt, testStartedAt };
}


export async function seedPriorCompletionReview(
  fixture: Awaited<ReturnType<typeof seedWaitTurn>>,
) {
  const [current] = await db
    .select()
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, fixture.runId));
  const [accepted] = await db
    .select()
    .from(nativeRunResults)
    .where(eq(nativeRunResults.runId, fixture.runId));
  const runId = randomUUID();
  const sessionId = randomUUID();
  const runnerInstanceId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId: fixture.companyId,
    agentId: fixture.agentId,
    status: "running",
    runtimeMode: "native",
    nativeIssueId: fixture.issueId,
    nativeSessionId: sessionId,
    runnerInstanceId,
    completionContractId: current!.completionContractId,
    completionContractSha256: current!.completionContractSha256,
    contextSnapshot: {},
    createdAt: new Date(Date.now() - 60_000),
  });
  await db
    .update(issues)
    .set({ executionRunId: runId })
    .where(eq(issues.id, fixture.issueId));
  const port = new PaperclipControlPlanePort(db, {
    companyId: fixture.companyId,
    issueId: fixture.issueId,
    agentId: fixture.agentId,
    runId,
    sessionId,
    completionContractId: current!.completionContractId!,
    completionContractSha256: current!.completionContractSha256!,
    sourceInstanceId: runnerInstanceId,
    controlPlaneSourceInstanceId: `review-control-${runId}`,
  });
  await port.openRun({
    identity: {
      companyId: fixture.companyId,
      issueId: fixture.issueId,
      agentId: fixture.agentId,
      runId,
      sessionId,
    },
    backendKind: "mock",
    sourceInstanceId: runnerInstanceId,
  });
  const result = {
    ...(accepted!.resultJson.result as PrpStructuredRunResult),
    reportedWorkDisposition: "needs_review" as const,
  };
  delete result.continuation;
  result.attentionRequests = [{ kind: "review", ownerClass: "human", summary: "Approve the prepared response before continuing." }];
  const terminal = {
    ...(accepted!.resultJson.terminal as PrpTerminalState),
    reportedWorkDisposition: "needs_review" as const,
  };
  await port.completeRun({
    result,
    terminal,
    callerResultId: `prior-review-${runId}`,
  });
  await finalizeNativeRun({
    db,
    runId,
    workspaceFinalizeStatus: "succeeded",
    projectRunStatus: true,
  });
  const [gate] = await db
    .select()
    .from(issueThreadInteractions)
    .where(eq(issueThreadInteractions.sourceRunId, runId));
  expect(gate).toMatchObject({
    kind: "request_confirmation",
    status: "pending",
    createdByAgentId: fixture.agentId,
    createdByUserId: null,
  });
  await db
    .update(issues)
    .set({ executionRunId: fixture.runId })
    .where(eq(issues.id, fixture.issueId));
  await db
    .update(heartbeatRuns)
    .set({ startedAt: new Date(gate!.createdAt.getTime() + 1) })
    .where(eq(heartbeatRuns.id, fixture.runId));
  return gate!;
}

export async function finishReviewResponse(
  fixture: Awaited<ReturnType<typeof seedWaitTurn>>,
) {
  await finalizeNativeRun({
    db,
    runId: fixture.runId,
    workspaceFinalizeStatus: "succeeded",
    projectRunStatus: true,
  });
  const [run] = await db
    .select()
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, fixture.runId));
  return run!.resultJson!;
}

