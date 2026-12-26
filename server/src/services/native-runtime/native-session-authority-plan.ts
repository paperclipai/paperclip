import { logger } from "../../middleware/logger.js";
import { nativeHarnessBackupOwner } from "./native-harness-backup-storage.js";
import { isNativeUsageAccountingEvent, isNativeUsageDeliveryEvent } from "./native-usage-accounting.js";
import { createRunPreparationTiming } from "../execution-preparation-timing.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";
import { antigravityUsesRunScopedState } from "./antigravity-release.js";
import { type NativeToolTrace } from "./native-tool-trace.js";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join, resolve } from "node:path";
import type { NativeExecutionInput, PaperclipQuestionSet, PrpEvent, PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { createRunnerdCodexTransport, parseNativeExecutionInput, parsePaperclipQuestionSet, validatePrpEvent, validatePrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { type AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { NativeRunnerAttachmentRegistry } from "./native-runner-attachment-contexts.js";
import type { Db } from "@paperclipai/db";
import { and, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { documentRevisions, heartbeatRunEvents, heartbeatRuns, issueDocuments, issueThreadInteractions, nativeRunResults } from "@paperclipai/db";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { nativeSha256 } from "./canonical.js";
import { RepeatedToolFailureGuard, ToolCallLoopError } from "./repeated-tool-failure-guard.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { dispatchToolCallback, interruptedToolCallbackOutcome, recoverToolCallback, toolCallbackRunningInThisProcess, type SemanticInputAdmission } from "../../vendor/paperclip-runner/index.js";
import { summarizePostTerminalEvents } from "./remote-warm-session-recovery.js";
import { assertNativeWarmIngressRetirement, nativeWarmIngressAllocation, type NativeWarmIngressClaim } from "./native-warm-ingress-ownership.js";
import { nativeSupervisorBusyError, type NativeSupervisorBusyReason } from "./native-supervisor-busy-diagnostics.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { documentService } from "../documents.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { HttpError } from "../../errors.js";
import { planReviewConfirmationInput } from "./native-plan-review-card.js";
import { type NativeRunTrace } from "./native-run-trace.js";
import { noteNativeRunnerEvidence } from "./native-runner-evidence-signal.js";
import { record } from "./native-session-failure-steering.js";
import { CODEX_HOME_NON_PERSISTENT_ENTRIES, MAX_REMOTE_CHECKPOINT_ENTRIES, MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, NATIVE_RUNNER_STATE_MAX_BYTES, RUNNERD_STATE_LIFECYCLES, RUNNERD_STATE_SCHEMA, canonicalJson, closingWarmNativeSessions, detachEndedSandboxWarmInBackground, durableIdentityMatchesExecution, durableIdentityMatchesSession, forgetUnretiredOwnerOnOtherSandbox, forgetWarmNativeSession, isDifferentSandboxTarget, isSafeNativeStateDirectory, priorRemoteSandboxLeasesEnded, readRunnerdControlPlaneState, readRunnerdDurableIdentity, retireWarmPredecessor, sandboxProviderLeaseId, verifyNativeHarnessBackup, warmNativeSessions } from "./native-session-executor.js";
import type { RunnerdDurableIdentity, WarmNativeSession } from "./native-session-executor.js";

export function readBoundedNativeFile(
  path: string,
  maxBytes: number,
  errorCode: string,
): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size > maxBytes) throw new Error(errorCode);
    const output = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < output.length) {
      const bytesRead = readSync(
        descriptor,
        output,
        offset,
        output.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = fstatSync(descriptor);
    if (
      offset !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ino !== before.ino
    ) {
      throw new Error("native_state_file_changed");
    }
    return output;
  } finally {
    closeSync(descriptor);
  }
}

export const NATIVE_PROVIDER_HOST_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SystemRoot",
  "PATHEXT",
] as const;

export async function measureNativeRunnerSpan<T>(
  trace: NativeRunTrace | undefined,
  name: string,
  fn: () => Promise<T>,
  options:
    | string
    | {
        parentName?: string;
        attributes?: Record<string, string | number | boolean>;
      } = {},
): Promise<T> {
  return trace
    ? trace.measure(
        name,
        fn,
        typeof options === "string" ? { parentName: options } : options,
      )
    : fn();
}

/**
 * Provider bootstrap needs a small amount of host process context even when
 * the agent has no configured env. In particular, an empty environment makes
 * a bare `codex` command unresolvable. Agent-configured values remain
 * authoritative and may intentionally override the host defaults, while the
 * server-selected workspace remains an immutable containment boundary.
 */
export function buildNativeProviderEnvironment(
  configured: NodeJS.ProcessEnv,
  host: NodeJS.ProcessEnv = process.env,
  assignedWorkspaceCwd?: string,
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    NATIVE_PROVIDER_HOST_ENV_KEYS.flatMap((key) => {
      const value = host[key];
      return typeof value === "string" && value.length > 0
        ? [[key, value]]
        : [];
    }),
  );
  const environment = { ...inherited, ...configured };
  if (assignedWorkspaceCwd?.trim()) {
    environment.PAPERCLIP_WORKSPACE_CWD = assignedWorkspaceCwd;
  }
  return environment;
}

/** Missing candidate bindings must not turn the controller's ambient credentials into explicit input. */
export function resolveNativeProviderEnvironment(
  provider: NativeExecutionInput["provider"],
  configured: NodeJS.ProcessEnv | undefined,
  target: { kind: string } | null | undefined,
  host: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (configured !== undefined) return configured;
  if (target?.kind === "remote") return {};
  if (provider.kind === "acpx" && ["pi", "cursor", "copilot", "kimi", "antigravity"].includes(provider.agent)) {
    return buildNativeProviderEnvironment({}, host);
  }
  if (provider.kind === "cursor_cloud") return {};
  return host;
}

export type PlanSynchronization = {
  eventId: string;
  planId: string;
  providerRevision: number;
  status:
    | "synchronized"
    | "already_synchronized"
    | "conflict"
    | "invalid"
    | "approval_failed";
  baseRevisionId: string | null;
  digest: string;
  documentRevision: number | null;
  currentRevisionId: string | null;
  confirmationId: string | null;
};

export type RuntimeQuestionFallback = {
  kind: "ask_user_questions";
  idempotencyKey: string;
  sourceRunId: string;
  title: string | null;
  summary: string | null;
  continuationPolicy: "wake_assignee";
  payload: {
    version: 1;
    title?: string;
    submitLabel?: string;
    supersedeOnUserComment: false;
    runtimeRequestId: string;
    questionSet: PaperclipQuestionSet;
    questions: Array<{
      id: string;
      prompt: string;
      helpText?: string;
      selectionMode: "single" | "multi";
      required: boolean;
      options: Array<{
        id: string;
        label: string;
        description?: string;
        freeText?: boolean;
      }>;
    }>;
  };
};

/** Translate non-replayable live-input expirations into one durable interaction. */
export function runtimeQuestionFallbackFromEvent(
  event: Pick<PrpEvent, "eventType" | "payload" | "runId">,
): RuntimeQuestionFallback | null {
  if (event.eventType !== "runtime_request.expired") return null;
  const payload = record(event.payload);
  if (
    !["durable_handoff", "provider_process_lost"].includes(
      String(payload.reason),
    ) ||
    payload.replayAllowed !== false
  )
    return null;
  const request = record(payload.request);
  if (
    payload.requestKind !== "runtime" ||
    payload.requestType !== "input" ||
    request.schema !== "paperclip.runtime_request.v2" ||
    request.requestKind !== "runtime" ||
    request.type !== "input" ||
    typeof request.requestId !== "string" ||
    payload.requestId !== request.requestId ||
    typeof request.turnId !== "string" ||
    typeof request.itemId !== "string"
  )
    return null;
  let questionSet: PaperclipQuestionSet;
  try {
    questionSet = parsePaperclipQuestionSet(request.input);
  } catch {
    return null;
  }
  const questions = questionSet.questions.map((question: any) => ({
    id: question.id,
    prompt: question.prompt,
    ...(question.helpText ? { helpText: question.helpText } : {}),
    selectionMode:
      question.answerMode === "multi_select"
        ? ("multi" as const)
        : ("single" as const),
    required: question.required,
    options:
      question.answerMode === "text"
        ? [
            {
              id: "__paperclip_text__",
              label:
                question.textValidation?.inputType === "integer"
                  ? "Enter an integer"
                  : question.textValidation?.inputType === "number"
                    ? "Enter a number"
                    : "Enter your answer",
              freeText: true,
            },
          ]
        : (question.options ?? []).map((option: any) => ({
            id: option.id,
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
          })),
  }));
  return {
    kind: "ask_user_questions",
    idempotencyKey: `runtime-input-durable:v1:${event.runId}:${request.requestId}`,
    sourceRunId: event.runId,
    title: questionSet.title?.slice(0, 240) ?? null,
    summary: questionSet.description?.slice(0, 1000) ?? null,
    continuationPolicy: "wake_assignee",
    payload: {
      version: 1,
      ...(questionSet.title ? { title: questionSet.title.slice(0, 240) } : {}),
      ...(questionSet.submitLabel
        ? { submitLabel: questionSet.submitLabel.slice(0, 120) }
        : {}),
      supersedeOnUserComment: false,
      runtimeRequestId: request.requestId,
      questionSet,
      questions,
    },
  };
}

/**
 * Materialize the durable replacement for a non-replayable runtime question.
 *
 * The interaction service enforces the fallback's stable idempotency key, so
 * this is safe both immediately after the event commit and while recovering an
 * exact duplicate whose original post-commit callback did not finish.
 */
export async function materializeRuntimeQuestionFallback(input: {
  db: Db;
  binding: {
    companyId: string;
    issueId: string;
    runId: string;
    agentId: string;
  };
  event: Pick<PrpEvent, "eventType" | "payload" | "runId">;
}): Promise<{
  fallback: RuntimeQuestionFallback;
  interaction: { id: string };
} | null> {
  const fallback = runtimeQuestionFallbackFromEvent(input.event);
  if (!fallback) return null;
  const interaction = await issueThreadInteractionService(input.db).create(
    {
      id: input.binding.issueId,
      companyId: input.binding.companyId,
    },
    fallback as never,
    {
      agentId: input.binding.agentId,
      runId: input.binding.runId,
      systemId: "native-runtime-question-handoff",
    },
  );
  return { fallback, interaction };
}

export function runtimeInputLifecycleMetric(
  event: Pick<PrpEvent, "eventType" | "payload">,
): {
  outcome:
    | "normalized"
    | "rejected"
    | "resolved"
    | "expired"
    | "durable_handoff"
    | "provider_loss_handoff"
    | "cancelled";
  adapter: string;
  requestId: string | null;
} | null {
  const payload = record(event.payload);
  const request = record(payload.request);
  if (
    event.eventType === "runtime_request.created" &&
    request.type === "input"
  ) {
    const origin = record(request.origin);
    return {
      outcome: "normalized",
      adapter: typeof origin.adapter === "string" ? origin.adapter : "unknown",
      requestId:
        typeof request.requestId === "string" ? request.requestId : null,
    };
  }
  if (
    event.eventType === "harness.diagnostic" &&
    payload.code === "runtime_input_rejected"
  ) {
    return {
      outcome: "rejected",
      adapter:
        typeof payload.adapter === "string" ? payload.adapter : "unknown",
      requestId: null,
    };
  }
  const terminalOutcome =
    event.eventType === "runtime_request.resolved"
      ? "resolved"
      : event.eventType === "runtime_request.expired" &&
          payload.reason === "durable_handoff"
        ? "durable_handoff"
        : event.eventType === "runtime_request.expired" &&
            payload.reason === "provider_process_lost"
          ? "provider_loss_handoff"
          : event.eventType === "runtime_request.expired"
            ? "expired"
            : event.eventType === "runtime_request.cancelled"
              ? "cancelled"
              : null;
  const requestType = payload.requestType ?? request.type;
  if (!terminalOutcome || requestType !== "input") return null;
  const origin = record(request.origin);
  return {
    outcome: terminalOutcome,
    adapter:
      typeof payload.adapter === "string"
        ? payload.adapter
        : typeof origin.adapter === "string"
          ? origin.adapter
          : "unknown",
    requestId:
      typeof payload.requestId === "string"
        ? payload.requestId
        : typeof request.requestId === "string"
          ? request.requestId
          : null,
  };
}

export function providerPlanMarkdown(payload: Record<string, unknown>): string {
  const completedMarkdown =
    typeof payload.markdown === "string" ? payload.markdown.trim() : "";
  if (completedMarkdown) return completedMarkdown.slice(0, 256_000);
  const explanation =
    typeof payload.explanation === "string" ? payload.explanation.trim() : "";
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const lines = steps.slice(0, 256).flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const step = value as Record<string, unknown>;
    const body =
      typeof step.body === "string" ? step.body.trim().slice(0, 4_000) : "";
    if (!body) return [];
    const status = step.status === "completed" ? "x" : " ";
    const suffix =
      step.status === "blocked"
        ? " _(blocked)_"
        : step.status === "in_progress"
          ? " _(in progress)_"
          : "";
    return [`- [${status}] ${body}${suffix}`];
  });
  return [explanation, lines.join("\n")]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 256_000);
}

export function semanticProviderPlanMarkdown(
  result: Record<string, unknown>,
): string | null {
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  for (const value of artifacts) {
    const artifact = record(value);
    if (
      artifact.kind !== "native_provider_plan" ||
      typeof artifact.ref !== "string"
    )
      continue;
    const match = artifact.ref.match(
      /<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>/i,
    );
    const completedMarkdown = match?.[1]?.trim();
    if (completedMarkdown) return completedMarkdown.slice(0, 256_000);

    const embedded = artifact.ref.match(
      /^native-provider-plan:([^\n]+)\n([\s\S]+)$/i,
    );
    if (embedded) {
      const title = embedded[1]!
        .replace(/^(?:DOT-\d+-)?/i, "")
        .replace(/-v\d+$/i, "")
        .replace(/-/g, " ")
        .trim();
      const body = embedded[2]!.trim();
      if (title && body) {
        return [`# ${title.charAt(0).toUpperCase()}${title.slice(1)}`, "", body]
          .join("\n")
          .slice(0, 256_000);
      }
    }

    if (/^\s*1\.\s+/.test(artifact.ref)) {
      const numberedPlan = artifact.ref
        .split(/\s+\|\s+(?=\d+\.\s+)/)
        .join("\n")
        .trim();
      if (numberedPlan) return `# Plan\n\n${numberedPlan}`.slice(0, 256_000);
    }

    // Some qualified Codex builds use the artifact reference itself as a
    // compact, human-readable plan. Accept only an explicitly numbered form;
    // arbitrary opaque artifact references must never become plan documents.
    const inlineNumbered = artifact.ref.trim();
    if (/\(1\)\s+.+\(2\)\s+/s.test(inlineNumbered)) {
      const body = inlineNumbered
        .replace(/^DOT-\d+\s+plan:\s*/i, "")
        .replace(/^\(1\)\s*/, "1. ")
        .replace(/;\s*\((\d+)\)\s*/g, "\n$1. ")
        .trim();
      if (body) return `# Plan\n\n${body}`.slice(0, 256_000);
    }

    const compact =
      artifact.ref.match(/^native-provider-plan:([^#]+)#(.+)$/i) ??
      artifact.ref.match(/^native-plan:\/\/[^/]+\/([^#]+)#(.+)$/i);
    if (!compact) continue;
    const humanize = (slug: string) =>
      slug
        .replace(
          /\b(GET|POST|PUT|PATCH|DELETE)-([a-z0-9][a-z0-9-]*)/gi,
          (_whole, method: string, path: string) =>
            `${method.toUpperCase()} /${path}`,
        )
        .replace(/-/g, " ")
        .replace(/\bjson\b/gi, "JSON")
        .replace(/\bapi\b/gi, "API")
        .replace(/\s+/g, " ")
        .trim();
    const title = humanize(compact[1]!.replace(/-v\d+$/i, ""));
    const steps = compact[2]!.split(";").flatMap((encoded) => {
      const parsed = encoded.match(/^\d+-(.+)$/);
      const sentence = humanize(parsed?.[1] ?? encoded);
      return sentence
        ? [sentence.charAt(0).toUpperCase() + sentence.slice(1)]
        : [];
    });
    if (!title || steps.length === 0) continue;
    return [
      `# ${title.charAt(0).toUpperCase()}${title.slice(1)}`,
      "",
      ...steps.map((step, index) => `${index + 1}. ${step}`),
    ]
      .join("\n")
      .slice(0, 256_000);
  }
  const hasNativePlanArtifact = artifacts.some(
    (value) => record(value).kind === "native_provider_plan",
  );
  const summary =
    typeof result.summary === "string" ? result.summary.trim() : "";
  const summaryPlan = hasNativePlanArtifact
    ? summary.match(
        /(?:^|:\s*)(1\)\s+[\s\S]+;\s*2\)\s+[\s\S]+;\s*3\)\s+[\s\S]+)$/,
      )
    : null;
  if (summaryPlan) {
    const body = summaryPlan[1]!
      .replace(/^1\)\s*/, "1. ")
      .replace(/;\s*(\d+)\)\s*/g, "\n$1. ")
      .trim();
    if (body) return `# Plan\n\n${body}`.slice(0, 256_000);
  }
  return null;
}

/**
 * Convert a server-owned pending interaction into the semantic wait that a
 * provider omitted. This is not a fabricated final response: it records that
 * the current turn intentionally yielded to a durable governance surface.
 */
export function nativeGovernedWaitResult(input: {
  interaction: { id: string; title: string | null; summary: string | null };
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult {
  const interactionRef = `interaction:${input.interaction.id}`;
  const label =
    input.interaction.title?.trim() ||
    input.interaction.summary?.trim() ||
    "the requested response";
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary: `Waiting for ${label}.`,
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion: any) => ({
        criterionId: criterion.id,
        status: "unknown",
        evidenceRefs: [interactionRef],
      })),
      remainingWork: [
        {
          description: "Resume after the durable interaction is resolved.",
          blocksCompletion: true,
        },
      ],
    },
    evidence: [{ ref: interactionRef }],
    verification: [],
    attentionRequests: [],
    artifacts: [{ kind: "issue_thread_interaction", ref: interactionRef }],
    continuation: {
      kind: "response_wake",
      summary:
        "Resume from the resolved interaction response without repeating prior work.",
      idempotencyKey: `interaction-response:${input.interaction.id}`,
    },
  };
}

/** A completed chat reply yields to the next message without claiming task completion. */
export function nativeConversationReplyResult(input: {
  conversation: boolean;
  terminalEvent: PrpEvent;
  replyEvent: PrpEvent | null;
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult | null {
  const reply = input.replyEvent;
  const payload = record(reply?.payload);
  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!input.conversation || input.terminalEvent.eventType !== "turn.completed" ||
      !reply || reply.eventType !== "item.completed" || payload.kind !== "agentMessage" ||
      payload.channel !== "final" || !text || reply.runId !== input.terminalEvent.runId ||
      reply.turnId !== input.terminalEvent.turnId ||
      reply.normalizedSessionId !== input.terminalEvent.normalizedSessionId) return null;
  const ref = `run-event:${reply.sourceEventId}`;
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary: text.slice(0, 12_000),
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion: any) => ({
        criterionId: criterion.id, status: "unknown", evidenceRefs: [ref],
      })),
      remainingWork: [],
    },
    evidence: [{ ref }],
    verification: [],
    attentionRequests: [],
    artifacts: [],
    continuation: {
      kind: "response_wake",
      summary: "Wait for the next user message in this conversation.",
      idempotencyKey: `conversation-reply:${reply.sourceEventId}`,
    },
  };
}

/**
 * Bridge an asynchronous durable-interaction lookup to the runner package's
 * synchronous governed-wait boundary. Observations are single-use and bound
 * to one exact source event so a delayed or replayed lookup cannot leak into a
 * later provider event.
 */
export function createGovernedWaitEventObservation(
  resolvePending: () => Promise<PrpStructuredRunResult | null>,
) {
  const pendingTools = new Set<string>();
  let providerLost = false;
  let generation = 0;
  let observation: {
    sourceInstanceId: string;
    sourceEventId: string;
    sourceSeq: number;
    result: PrpStructuredRunResult;
  } | null = null;

  return {
    async observe(event: PrpEvent, eligible: boolean): Promise<void> {
      const currentGeneration = ++generation;
      observation = null;
      const payload = record(event.payload);
      providerLost ||= event.eventType === "runtime_request.expired" && payload.reason === "provider_process_lost";
      const kind = payload.kind;
      const tool = ["dynamicToolCall", "mcpToolCall", "commandExecution"].includes(String(kind));
      if (event.itemId) {
        if (tool && event.eventType === "item.started") pendingTools.add(event.itemId);
        // Terminal error events can omit kind; the tracked ID owns cleanup.
        if (event.eventType === "item.completed" || event.eventType === "item.failed") {
          pendingTools.delete(event.itemId);
        }
      }
      // Usage/model messages can arrive while the tool creating the card is
      // still awaiting its response. Parking then interrupts that in-flight
      // response and cannot produce a durable suspension checkpoint.
      if (event.eventType === "item.completed" && (
        pendingTools.size > 0 || (!tool && !(kind === "agentMessage" && payload.channel === "final"))
      )) return;
      // A replacement question preserves human input after a provider crash;
      // it does not authorize a successful suspension of the failed execution.
      if (providerLost || !eligible) return;
      const result = await resolvePending();
      if (generation !== currentGeneration || result === null) return;
      // If the interaction is answered after this read, parking remains the
      // fail-closed outcome: the durable answer owns the response-wake path.
      // Continuing provider work on a possibly stale authorization does not.
      observation = {
        sourceInstanceId: event.sourceInstanceId,
        sourceEventId: event.sourceEventId,
        sourceSeq: event.sourceSeq,
        result,
      };
    },
    consume(event: PrpEvent): PrpStructuredRunResult | null {
      generation += 1;
      const current = observation;
      observation = null;
      if (
        current === null ||
        current.sourceInstanceId !== event.sourceInstanceId ||
        current.sourceEventId !== event.sourceEventId ||
        current.sourceSeq !== event.sourceSeq
      ) {
        return null;
      }
      return current.result;
    },
  };
}

export function nativeToolsRefreshWaitResult(input: {
  wakeId: string;
  key: string;
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult {
  const ref = `wakeup:${input.wakeId}`;
  return {
    schema: "paperclip.run_result.v1",
    reportedWorkDisposition: "yielded",
    summary: "Continuing with the newly installed connection tools.",
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion: any) => ({
        criterionId: criterion.id,
        status: "unknown",
        evidenceRefs: [ref],
      })),
      remainingWork: [
        {
          description: "Continue in the queued session with updated tools.",
          blocksCompletion: true,
        },
      ],
    },
    evidence: [{ ref }],
    verification: [],
    attentionRequests: [],
    artifacts: [],
    continuation: {
      kind: "same_agent",
      summary: "Use the updated connection tools in a fresh session.",
      idempotencyKey: input.key,
    },
  };
}

export function nativeToolCallLoopWaitResult(input: {
  wakeId: string;
  key: string;
  completionContract: NativeExecutionInput["completionContract"]["contract"];
}): PrpStructuredRunResult {
  const ref = `wakeup:${input.wakeId}`;
  return {
    ...nativeToolsRefreshWaitResult(input),
    summary: "Paperclip stopped a tool call that kept failing the same way. The task continues in a fresh session.",
    completionClaim: {
      contractRevision: input.completionContract.revision,
      objectiveSatisfied: false,
      criteria: input.completionContract.criteria.map((criterion: any) => ({
        criterionId: criterion.id,
        status: "unknown",
        evidenceRefs: [ref],
      })),
      remainingWork: [{ description: "Continue the task in a fresh session.", blocksCompletion: true }],
    },
    continuation: { kind: "same_agent", summary: "Continue the task in a fresh session.", idempotencyKey: input.key },
  };
}

/**
 * Partial item-verdict responses deliberately leave their original durable
 * interaction pending. They are already authority-checked before entering the
 * closed native envelope, so that exact interaction may park the continuation
 * run without requiring the model to recreate a second request.
 */
/**
 * Cards whose tool tells the agent to finish its independent work (such as its
 * chat reply) before it yields. They park a turn only after the provider stops:
 * parking on the tool result drops the reply the agent is about to write.
 */
export const TURN_END_GOVERNED_WAIT_KINDS = ["connection_intent"] as const;

/**
 * The newest pending interaction that ends this run's turn as a governed wait.
 * `midTurn` is the eager check on a provider event; it skips the kinds in
 * `TURN_END_GOVERNED_WAIT_KINDS`, which the turn-end check still returns.
 */
export async function readPendingGovernedWaitInteraction(db: Db, input: {
  companyId: string;
  issueId: string;
  runId: string;
  agentId: string;
  continuingInteractionIds: readonly string[];
  midTurn: boolean;
}): Promise<{ id: string; title: string | null; summary: string | null } | null> {
  const rows = await db
    .select({
      id: issueThreadInteractions.id,
      title: issueThreadInteractions.title,
      summary: issueThreadInteractions.summary,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.issueId),
        or(
          eq(issueThreadInteractions.sourceRunId, input.runId),
          and(
            eq(issueThreadInteractions.kind, "connection_intent"),
            eq(issueThreadInteractions.createdByAgentId, input.agentId),
          ),
          ...(input.continuingInteractionIds.length > 0
            ? [inArray(issueThreadInteractions.id, [...input.continuingInteractionIds])]
            : []),
        ),
        eq(issueThreadInteractions.status, "pending"),
        activeIssueInteractionCondition({ runId: input.runId }),
        // Live provider questions resume their current turn; only durable
        // wake-based cards park it. A timeout creates a separate fallback.
        sql`not (${issueThreadInteractions.kind} = 'ask_user_questions' and ${issueThreadInteractions.continuationPolicy} = 'none' and coalesce(${issueThreadInteractions.idempotencyKey}, '') like 'paperclip-runner-question:%')`,
        ...(input.midTurn
          ? [notInArray(issueThreadInteractions.kind, [...TURN_END_GOVERNED_WAIT_KINDS])]
          : []),
      ),
    )
    .orderBy(
      desc(issueThreadInteractions.createdAt),
      desc(issueThreadInteractions.id),
    )
    .limit(1);
  return rows[0] ?? null;
}

export function continuingPendingInteractionIds(
  execution: NativeExecutionInput,
): string[] {
  return execution.interactionResponses
    .filter(
      (response: any) =>
        response.kind === "request_item_verdicts" &&
        response.response.status === "pending",
    )
    .map((response: any) => response.interactionId);
}

/**
 * A planning run can synchronize its completed checklist before the harness's
 * full proposal arrives. The proposal then supersedes that same-run revision
 * (its pending review expires as stale); a revision written by anyone else
 * since the pinned base still fails the revision check.
 */
export async function proposalBaseRevisionId(input: {
  db: Db;
  issueId: string;
  runId: string;
  pinnedRevisionId: string | null;
  proposal: boolean;
}): Promise<string | null> {
  if (!input.proposal) return input.pinnedRevisionId;
  const latest = await documentService(input.db).getIssueDocumentByKey(input.issueId, "plan");
  if (!latest?.latestRevisionId || latest.latestRevisionId === input.pinnedRevisionId) {
    return input.pinnedRevisionId;
  }
  const latestRevision = await input.db
    .select({ createdByRunId: documentRevisions.createdByRunId })
    .from(documentRevisions)
    .where(eq(documentRevisions.id, latest.latestRevisionId))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return latestRevision?.createdByRunId === input.runId
    ? latest.latestRevisionId
    : input.pinnedRevisionId;
}

export async function synchronizeCompletedProviderPlan(input: {
  db: Db;
  execution: NativeExecutionInput;
  event: {
    sourceEventId: string;
    turnId?: string;
    eventType: string;
    payload: Record<string, unknown>;
  };
}): Promise<PlanSynchronization | null> {
  const planMode =
    "executionMode" in input.execution &&
    input.execution.executionMode === "plan";
  // A harness's own proposed-plan document (Codex plan item, Claude
  // ExitPlanMode) asks for approval in any work mode: in Planning it is the
  // planning deliverable, and in Standard the agent opted to stop and ask.
  // A within-turn checklist only stands in for the plan in Planning mode.
  const proposal =
    input.event.eventType === "plan.proposed" &&
    input.event.payload.status === "completed";
  const completedChecklist =
    input.event.eventType === "plan.updated" &&
    input.event.payload.complete === true;
  if (!proposal && !(completedChecklist && planMode)) return null;
  // Only plan-capable work modes may write the Plan document. Ask and skill
  // test runs answer in the thread; a proposal there must not become a plan.
  const workMode = input.execution.task.workMode;
  if (proposal && workMode !== "standard" && workMode !== "planning") return null;
  const planningContext =
    "executionMode" in input.execution && input.execution.executionMode === "plan"
      ? input.execution.planningContext
      : null;
  if (planMode && !planningContext) return null;
  const baseRevisionId = planningContext
    ? await proposalBaseRevisionId({
        db: input.db,
        issueId: input.execution.binding.issueId,
        runId: input.execution.binding.runId,
        pinnedRevisionId: planningContext.baseRevisionId,
        proposal,
      })
    : ((
        await documentService(input.db).getIssueDocumentByKey(
          input.execution.binding.issueId,
          "plan",
        )
      )?.latestRevisionId ?? null);
  const planId = proposal
    ? typeof input.event.payload.proposalId === "string"
      ? input.event.payload.proposalId
      : ""
    : typeof input.event.payload.planId === "string"
      ? input.event.payload.planId
      : "";
  const providerRevision = proposal
    ? 1
    : Number.isSafeInteger(input.event.payload.revision)
      ? Number(input.event.payload.revision)
      : 0;
  const body = providerPlanMarkdown(input.event.payload);
  const digest = createHash("sha256").update(body).digest("hex");
  if (!planId || providerRevision < 1 || !body) {
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "invalid",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: null,
      currentRevisionId: null,
      confirmationId: null,
    };
  }
  const provenance = `runner-plan-sync:v2 run=${input.execution.binding.runId} turn=${input.event.turnId ?? "unknown"} provider=${input.execution.provider.kind} plan=${planId} revision=${providerRevision} digest=${digest}`;
  const existingRevision = await input.db
    .select({
      revisionNumber: documentRevisions.revisionNumber,
      id: documentRevisions.id,
    })
    .from(documentRevisions)
    .innerJoin(
      issueDocuments,
      eq(issueDocuments.documentId, documentRevisions.documentId),
    )
    .where(
      and(
        eq(issueDocuments.issueId, input.execution.binding.issueId),
        eq(issueDocuments.key, "plan"),
        eq(documentRevisions.changeSummary, provenance),
      ),
    )
    .orderBy(desc(documentRevisions.revisionNumber))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const documents = documentService(input.db);
  let revision = existingRevision;
  let status: PlanSynchronization["status"] = existingRevision
    ? "already_synchronized"
    : "synchronized";
  if (!revision) {
    const latest = await documents.getIssueDocumentByKey(
      input.execution.binding.issueId,
      "plan",
    );
    if (latest?.latestRevisionId && latest.body === body) {
      const sameRunRevision = await input.db
        .select({
          id: documentRevisions.id,
          revisionNumber: documentRevisions.revisionNumber,
          createdByRunId: documentRevisions.createdByRunId,
        })
        .from(documentRevisions)
        .where(eq(documentRevisions.id, latest.latestRevisionId))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (sameRunRevision?.createdByRunId === input.execution.binding.runId) {
        revision = sameRunRevision;
        status = "already_synchronized";
      }
    }
  }
  try {
    if (!revision) {
      const write = await documents.upsertIssueDocument({
        issueId: input.execution.binding.issueId,
        key: "plan",
        title: "Plan",
        format: "markdown",
        body,
        baseRevisionId: baseRevisionId,
        changeSummary: provenance,
        createdByAgentId: input.execution.binding.agentId,
        createdByRunId: input.execution.binding.runId,
      });
      revision = {
        revisionNumber: write.document.latestRevisionNumber,
        id: write.document.latestRevisionId!,
      };
    }
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    const latest = await documents.getIssueDocumentByKey(
      input.execution.binding.issueId,
      "plan",
    );
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "conflict",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: latest?.latestRevisionNumber ?? null,
      currentRevisionId: latest?.latestRevisionId ?? null,
      confirmationId: null,
    };
  }
  const current = await documents.getIssueDocumentByKey(
    input.execution.binding.issueId,
    "plan",
  );
  if (!current || !revision?.id || current.latestRevisionId !== revision.id) {
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "conflict",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: current?.latestRevisionNumber ?? null,
      currentRevisionId: current?.latestRevisionId ?? null,
      confirmationId: null,
    };
  }
  let confirmationId: string;
  try {
    const confirmation = await issueThreadInteractionService(input.db).create(
      {
        id: input.execution.binding.issueId,
        companyId: input.execution.binding.companyId,
      },
      planReviewConfirmationInput({
        issueId: input.execution.binding.issueId,
        documentId: current.id,
        revisionId: revision.id,
        revisionNumber: revision.revisionNumber,
        sourceRunId: input.execution.binding.runId,
        source: "provider_plan",
        idempotencyKey: `runner-plan-approval:v1:${input.execution.binding.runId}:${planId}:${providerRevision}:${digest}`,
      }) as never,
      {
        agentId: input.execution.binding.agentId,
        runId: input.execution.binding.runId,
      },
    );
    confirmationId = confirmation.id;
  } catch {
    return {
      eventId: input.event.sourceEventId,
      planId,
      providerRevision,
      status: "approval_failed",
      baseRevisionId: baseRevisionId,
      digest,
      documentRevision: revision.revisionNumber,
      currentRevisionId: revision.id,
      confirmationId: null,
    };
  }
  // Synchronization runs while the native run still owns the task. Changing
  // the task status here would revoke the run's execution lease; the pending
  // confirmation is a governance gate that the run finalizer turns into the
  // review wait.
  return {
    eventId: input.event.sourceEventId,
    planId,
    providerRevision,
    status,
    baseRevisionId: baseRevisionId,
    digest,
    documentRevision: revision.revisionNumber,
    currentRevisionId: revision.id,
    confirmationId,
  };
}

export class SessionAuthorityEpoch {
  readonly runId: string;
  #authority: PaperclipRunnerToolAuthority;
  // Per run: a new run gets a new epoch and starts with no remembered failures.
  readonly #repeatedFailures = new RepeatedToolFailureGuard();
  #revoked = false;
  readonly #drainingRun?: { runId: string; capture?: (event: PrpEvent) => Promise<void> };

  constructor(runId: string, authority: PaperclipRunnerToolAuthority, private readonly toolTrace?: NativeToolTrace,
    private readonly onAccountingEvent?: (event: PrpEvent) => Promise<void>, previous?: SessionAuthorityEpoch,
    readonly trace?: NativeRunTrace) {
    this.runId = runId;
    this.#authority = authority;
    if (previous) {
      this.#drainingRun = previous.runId === runId ? previous.#drainingRun
        : { runId: previous.runId, capture: previous.onAccountingEvent };
    }
  }

  get revoked(): boolean {
    return this.#revoked;
  }

  revoke(): void {
    this.#revoked = true;
    this.#authority.close();
  }

  #assertCurrent(): void {
    if (this.#revoked) {
      throw new Error("native_tool_authority_epoch_revoked");
    }
  }

  async acceptAccountingEvent(event: PrpEvent) {
    if (!isNativeUsageDeliveryEvent(event)) return;
    // A restore carries no usage; it never fails delivery for another run.
    if (!isNativeUsageAccountingEvent(event) && event.runId !== this.runId && event.runId !== this.#drainingRun?.runId) return;
    this.#assertCurrent();
    if (event.runId !== this.runId && event.runId !== this.#drainingRun?.runId) throw new Error("native_usage_run_binding_mismatch");
    await (event.runId === this.runId ? this.onAccountingEvent : this.#drainingRun?.capture)?.(event);
    this.#assertCurrent();
  }

  async acceptRecoveryAccountingEvent(event: PrpEvent, capture: () => Promise<void>) {
    if (!isNativeUsageAccountingEvent(event)) return;
    this.#assertCurrent();
    if (event.runId === this.runId) throw new Error("native_recovery_usage_source_unproven");
    if (event.runId === this.#drainingRun?.runId) {
      await this.acceptAccountingEvent(event);
      return;
    }
    await capture();
    this.#assertCurrent();
  }

  definitions() {
    this.#assertCurrent();
    return this.#authority.definitions();
  }

  /** Replay a durable receipt, or settle a callback a restart orphaned
   * (orphaned-tool-callback.ts). Never executes the tool again. */
  async recover(call: Parameters<PaperclipRunnerToolAuthority["recover"]>[0], admission?: SemanticInputAdmission) {
    this.#assertCurrent();
    const result = await recoverToolCallback({ runId: this.runId, call, admission,
      recover: () => this.#authority.recover(call) });
    this.#assertCurrent();
    return result;
  }

  async execute(call: Parameters<PaperclipRunnerToolAuthority["execute"]>[0]) {
    this.#assertCurrent();
    const execute = () => this.#repeatedFailures.run(call, () => this.#authority.execute(call)).catch(async (error: unknown) => {
      if (error instanceof ToolCallLoopError) {
        await this.#authority.scheduleToolCallLoopContinuation?.(error).catch((scheduleError: unknown) => {
          logger.warn({ err: scheduleError, runId: this.runId, tool: error.tool }, "tool-call loop continuation was not queued");
        });
      }
      throw error;
    });
    return dispatchToolCallback(this.runId, call.callId, async () => this.toolTrace
      ? await this.toolTrace.execute({ ...call, operation: this.#authority.telemetryOperation?.(call.tool) }, execute)
      : await execute());
  }
}

export const sessionToolAuthorityEpochs = new Map<string, SessionAuthorityEpoch>();
export const sessionHarnessBackupOwners = new WeakMap<SessionAuthorityEpoch, Awaited<ReturnType<typeof nativeHarnessBackupOwner>>>();
export const sessionAttachmentRegistrationContexts = new NativeRunnerAttachmentRegistry();
export const initializingSessionToolAuthorities = new Set<string>();
export const executingRunnerdSessionScopes = new Map<string, string>();
export const executingNativeOwnerScopes = new Map<string, symbol>();
export const executingNativeIngressAllocations = new Map<string, symbol>();
/** Session scope -> the run releasing it after its turn (warm release and
 * hand-back), which a follow-up's instruction claim may wait for. */
export const settlingNativeSessionScopes = new Map<string, string>();

export function releaseIdleSessionToolAuthority(scope: string): void {
  if (executingRunnerdSessionScopes.has(scope) || initializingSessionToolAuthorities.has(scope)
    || settlingNativeSessionScopes.has(scope) || warmNativeSessions.has(scope) || closingWarmNativeSessions.has(scope)) return;
  sessionAttachmentRegistrationContexts.clearScope(scope);
  const epoch = sessionToolAuthorityEpochs.get(scope);
  if (!epoch) return;
  sessionToolAuthorityEpochs.delete(scope);
  epoch.revoke();
}

export type SessionSemanticToolInputRecovery = NonNullable<
  NonNullable<Parameters<typeof createRunnerdCodexTransport>[0]>["recoverSemanticToolInput"]
>;

export function createSessionSemanticToolInputRecovery(input: {
  sessionScopeId: string;
  authorityEpoch: SessionAuthorityEpoch;
  remoteWarmRecoveryIdentity?: { readonly runId?: string; readonly normalizedSessionId?: string };
}): SessionSemanticToolInputRecovery {
  return async (call: any) => {
    const current = sessionToolAuthorityEpochs.get(input.sessionScopeId);
    if (!current || current.revoked) throw new Error("native_tool_authority_epoch_revoked");
    if (current.runId === call.correlation.runId) {
      return current.recover({ tool: call.operationId, callId: call.callId, arguments: call.input }, call.admission);
    }
    // During remoteWarmRecovery, recoverSession runs under the prior settled run's
    // PRP identity before attachRun rotates to this run's authority epoch. Never
    // execute a prior-run input under the new run's authority.
    //
    // Remote warm recovery admits only a prior run that succeeded, whose
    // finalization committed and whose controller is proven stopped, from a
    // checkpoint with no active turn. That run's provider already moved past
    // any input still unanswered here (for example a callback the provider
    // abandoned after its own timeout), so no live owner can journal a result.
    // Left pending, the input can never settle: every later close fails its
    // drain proof ("runner did not durably suspend before checkpoint") and
    // every later attach requires source reconciliation. Settle it once as
    // interrupted with an unknown outcome. A callback this process is still
    // executing keeps its owner and stays pending.
    if (
      current === input.authorityEpoch &&
      call.admission === "earlier_controller" &&
      typeof input.remoteWarmRecoveryIdentity?.runId === "string" &&
      typeof input.remoteWarmRecoveryIdentity?.normalizedSessionId === "string" &&
      call.correlation.runId === input.remoteWarmRecoveryIdentity.runId &&
      call.correlation.normalizedSessionId === input.remoteWarmRecoveryIdentity.normalizedSessionId
    ) {
      return toolCallbackRunningInThisProcess(call.correlation.runId, call.callId)
        ? null
        : interruptedToolCallbackOutcome();
    }
    throw new Error("native_tool_authority_epoch_revoked");
  };
}

export function sessionToolAuthorityCount(): number {
  return sessionToolAuthorityEpochs.size;
}

export function nativeSessionScopeDigestIsBusy(digest: string): boolean {
  const scopes = [
    ...executingRunnerdSessionScopes.keys(),
    ...initializingSessionToolAuthorities,
    ...warmNativeSessions.keys(),
    ...closingWarmNativeSessions.keys(),
  ];
  return scopes.some(
    (scope) => createHash("sha256").update(scope).digest("hex") === digest,
  );
}

export function nativeSessionKey(execution: NativeExecutionInput): string {
  return (
    execution.session.normalizedSessionId ??
    `session-${execution.binding.runId}`
  );
}

export function nativeSessionWorkspaceScope(execution: { binding: Pick<NativeExecutionInput["binding"], "runId" | "executionWorkspaceId">; workspace: NativeExecutionInput["workspace"] }) {
  if ("access" in execution.workspace) return { kind: "none" as const };
  // Projectless local runs use the heartbeat run id as a durable placeholder
  // rather than fabricating an execution_workspaces row. Do not let that
  // per-run placeholder break continuity for the same provider session; the
  // immutable workspace descriptor is the stable identity in that case.
  const transientWorkspace =
    execution.binding.executionWorkspaceId === execution.binding.runId;
  return transientWorkspace
    ? {
        kind: "transient" as const,
        cwd: execution.workspace.cwd,
        repoUrl: execution.workspace.repoUrl,
        repoRef: execution.workspace.repoRef,
        branchName: execution.workspace.branchName,
      }
    : {
        kind: "managed" as const,
        executionWorkspaceId: execution.binding.executionWorkspaceId,
      };
}

export function nativeProviderSessionScope(execution: NativeExecutionInput) {
  switch (execution.provider.kind) {
    case "muse":
    case "grok_bot":
    case "openai_dot": return { kind: execution.provider.kind, bindingId: execution.provider.binding.bindingId, generation: execution.provider.binding.bindingGeneration };
    case "claude_managed":
      return {
        kind: execution.provider.kind,
        profileId: execution.provider.managedProfile.profileId,
      };
    case "aws_agentcore":
      return {
        kind: execution.provider.kind,
        profileId: execution.provider.agentCoreProfile.profileId,
      };
    case "azure_foundry":
      return {
        kind: execution.provider.kind,
        profileId: execution.provider.azureFoundryProfile.profileId,
        protocol: execution.provider.azureFoundryProfile.protocol,
      };
    case "acpx":
      return {
        kind: execution.provider.kind,
        agent: execution.provider.agent,
        profile: execution.provider.profile,
      };
    case "codex":
    case "opencode":
      // These local providers have no separate persisted profile id. Company,
      // agent, and workspace bind their credential/session context; mutable
      // model and permission settings remain in nativeSessionConfigDigest so
      // they rotate an incompatible warm session within the same scope.
      return { kind: execution.provider.kind };
  }
}

export function nativeSessionScopeKey(execution: NativeExecutionInput): string {
  return canonicalJson({
    schema: "paperclip.native-session-scope.v2",
    companyId: execution.binding.companyId,
    agentId: execution.binding.agentId,
    workspace: nativeSessionWorkspaceScope(execution),
    provider: {
      driverKind: execution.session.driverKind,
      identity: nativeProviderSessionScope(execution),
    },
    normalizedSessionId: nativeSessionKey(execution),
  });
}

export function nativeGitHubLauncherKey(execution: NativeExecutionInput): string {
  return canonicalJson({
    schema: "paperclip.native-github-launcher.v1",
    session: nativeSessionScopeKey(execution),
    issueId: execution.binding.issueId,
  });
}

// A plan acceptance or explicit reset can rotate the provider/session identity
// while retaining the same task sandbox and its fixed ingress port.
export function nativeSessionOwnerScope(
  execution: NativeExecutionInput,
  environmentId: string | null,
): string {
  return canonicalJson({
    companyId: execution.binding.companyId,
    agentId: execution.binding.agentId,
    issueId: execution.binding.issueId,
    workspace: nativeSessionWorkspaceScope(execution),
    environmentId,
  });
}

export function warmRetirementBusyReasons(scope: string, entry: WarmNativeSession, ownReservationRunId?: string): NativeSupervisorBusyReason[] {
  return [
    ...(entry.busy ? ["busy" as const] : []),
    ...(entry.preparingRunId && entry.preparingRunId !== ownReservationRunId ? ["other_run_preparing" as const] : []),
    ...(executingRunnerdSessionScopes.has(scope) ? ["runner_executing" as const] : []),
  ];
}

export async function retireSupersededWarmNativeSessions(
  ownerScope: string,
  nextSessionScope: string,
  nextSessionId: string,
  runId: string,
  ingress?: { db: Db; claim: NativeWarmIngressClaim },
  target?: AdapterExecutionTarget | null,
  options?: {
    db?: Db;
    companyId?: string;
    timeController?: ReturnType<typeof createRunPreparationTiming>;
  },
): Promise<void> {
  const measure = <T>(phase: Parameters<ReturnType<typeof createRunPreparationTiming>>[0], work: () => Promise<T>) =>
    options?.timeController ? options.timeController(phase, work) : work();
  for (const [scope, entry] of warmNativeSessions) {
    if (scope === nextSessionScope) continue;
    const logicalOwner = entry.ownerScope === ownerScope;
    if (logicalOwner && forgetUnretiredOwnerOnOtherSandbox(scope, entry, target)) continue;
    const priorIngress = entry.ingressOwner;
    const physicalOwner = ingress && priorIngress && nativeWarmIngressAllocation(priorIngress.ingress) === nativeWarmIngressAllocation(ingress.claim.ingress);
    if (!logicalOwner && !physicalOwner) continue;
    // This run's own instruction-directory reservation on the prior owner of
    // the same task is not contention. A follow-up that cannot resume the
    // saved session reserves that directory, then must retire the old provider
    // while keeping the directory it adopted. Any other reservation is busy.
    const ownReservation = logicalOwner && entry.preparingRunId === runId;
    const owner = logicalOwner && physicalOwner ? "task_and_ingress" : logicalOwner ? "task" : "ingress";
    const busyReasons = warmRetirementBusyReasons(scope, entry, ownReservation ? runId : undefined);
    if (busyReasons.length) throw nativeSupervisorBusyError({ stage: "warm_retirement", owner, reasons: busyReasons });
    await measure("retire_superseded_warm", async () => {
      if (
        logicalOwner &&
        !entry.released &&
        options?.db &&
        options.companyId &&
        isDifferentSandboxTarget(entry, target) &&
        await priorRemoteSandboxLeasesEnded(options.db, {
          companyId: options.companyId,
          runId: entry.runId,
          currentProviderLeaseId: sandboxProviderLeaseId(target) ?? undefined,
        })
      ) {
        if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
        if (ownReservation) entry.preparingRunId = undefined;
        const cleanupReason = "warm native session sandbox lease ended";
        entry.closeOnReleaseReason = cleanupReason;
        entry.retirementUnproven = true;
        forgetWarmNativeSession(scope, entry);
        void detachEndedSandboxWarmInBackground(entry, cleanupReason, {
          ...(ownReservation ? { preserveInstructionsForRunId: runId } : {}),
          nextProviderLeaseId: sandboxProviderLeaseId(target),
        });
        return;
      }
      if (!logicalOwner) {
        await assertNativeWarmIngressRetirement(ingress!.db, ingress!.claim, priorIngress!);
        const recheckReasons: NativeSupervisorBusyReason[] = [
          ...(warmNativeSessions.get(scope) !== entry ? ["replaced_during_ingress_check" as const] : []),
          ...(entry.ingressOwner !== priorIngress ? ["ingress_owner_changed" as const] : []),
          ...warmRetirementBusyReasons(scope, entry),
        ];
        if (recheckReasons.length) {
          throw nativeSupervisorBusyError({ stage: "warm_ingress_recheck", owner, reasons: recheckReasons });
        }
      }
      if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
      entry.busy = true;
      entry.closeOnReleaseReason = logicalOwner ? "warm native session identity changed" : "warm native ingress requires another session";
      try {
        await retireWarmPredecessor(entry, entry.closeOnReleaseReason, {
          discardUnsettledSession: logicalOwner && entry.normalizedSessionId !== nextSessionId,
          ...(ownReservation ? { preserveInstructionsForRunId: runId } : {}),
          ...(logicalOwner ? { otherSandboxTarget: target } : {}),
          ...(target ? { sameSandboxRetirementTarget: target } : {}),
          ...(options?.timeController ? { timeController: options.timeController } : {}),
        });
        // A failed close keeps the reservation, so its release retries retirement.
        if (ownReservation) entry.preparingRunId = undefined;
        forgetWarmNativeSession(scope, entry);
        if (!logicalOwner) await assertNativeWarmIngressRetirement(ingress!.db, ingress!.claim, priorIngress!);
      } finally {
        // A failed close retains the owner and prevents launch. A later attempt
        // must retry retirement, never adopt this partially closed transport.
        entry.busy = false;
      }
    });
  }
}

export function legacyCompanyNativeSessionScopeKey(
  execution: NativeExecutionInput,
): string {
  return JSON.stringify([
    execution.binding.companyId,
    nativeSessionKey(execution),
  ]);
}

export function runnerdStateBase(): string {
  return (
    process.env.PAPERCLIP_RUNNER_STATE_DIR ??
    resolve(
      resolvePaperclipInstanceRoot(),
      "runtime",
      "paperclip-runner",
      "durable-sessions",
    )
  );
}

/**
 * A runner launch requested without a recorded process identity leaves no PID
 * to verify. On this host it is proven absent when no process carries the
 * run's runner arguments and no saved runner state belongs to the run, or,
 * when the caller passes `launchRequestedAt` because every earlier runner of
 * the run was proven stopped, when that state's command journal and lineage
 * files all predate the launch request: a provider starts only from a command
 * the runner journals first.
 */
export async function unidentifiedLocalRunnerProvenAbsent(input: {
  runId: string; execution: unknown; launchRequestedAt?: number | null;
}): Promise<boolean> {
  let execution: NativeExecutionInput;
  try {
    execution = parseNativeExecutionInput(input.execution);
  } catch {
    return false;
  }
  if (execution.binding.runId !== input.runId) return false;
  if (!(await noLocalRunnerProcessForRun(input.runId))) return false;
  const root = scopedRunnerdStateRoot(execution);
  const candidates = [root];
  const quarantine = resolve(runnerdStateBase(), "quarantine");
  try {
    if (existsSync(quarantine)) {
      for (const name of readdirSync(quarantine)) {
        if (name.startsWith(`${basename(root)}.`)) candidates.push(resolve(quarantine, name));
      }
    }
  } catch {
    return false;
  }
  for (const candidate of candidates) {
    if (!existsSync(resolve(candidate, "control-plane", "control-plane-state.json"))) continue;
    try {
      if (record(readRunnerdControlPlaneState(candidate).identity).runId === input.runId &&
          !runnerStateUnchangedSince(candidate, input.launchRequestedAt)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export const COARSE_FILE_TIMESTAMP_MARGIN_MS = 2_000;

export function runnerStateUnchangedSince(root: string, requestedAt: number | null | undefined): boolean {
  if (typeof requestedAt !== "number" || !Number.isFinite(requestedAt)) return false;
  const stateFile = resolve(root, "runner", "runner-state.json");
  const lineage = resolve(root, "runner", "process-lineage");
  const paths = [stateFile, ...existsSync(lineage) ? readdirSync(lineage).map(name => resolve(lineage, name)) : []];
  return paths.every(path => {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (path === stateFile && !stats) return true;
    if (!stats?.isFile()) return false;
    const coarseTimestamp = stats.mtimeMs % 1000 === 0;
    return stats.mtimeMs + (coarseTimestamp ? COARSE_FILE_TIMESTAMP_MARGIN_MS : 0) < requestedAt;
  });
}

/** `paperclip-runnerd` is always launched with `--run-id <runId>`. A failed or
 * slow process listing proves nothing, so it keeps the caller blocked. */
export async function noLocalRunnerProcessForRun(runId: string): Promise<boolean> {
  const listing = await new Promise<string | null>(resolve => {
    execFile("ps", ["-axww", "-o", "command="], { encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout));
  });
  return listing !== null && !listing.split("\n").some(line => line.includes(`--run-id ${runId}`));
}

export function scopedRunnerdStateRoot(execution: NativeExecutionInput): string {
  // The pending Antigravity candidate owns a fresh per-turn daemon. Its native
  // conversation is stored separately and may load under each new run's grant.
  // A qualified release keeps the ordinary per-session scope.
  const scope = antigravityUsesRunScopedState(execution)
    ? JSON.stringify([nativeSessionScopeKey(execution), execution.binding.runId])
    : nativeSessionScopeKey(execution);
  return resolve(
    runnerdStateBase(),
    createHash("sha256").update(scope).digest("hex"),
  );
}

export function scrubRunnerdQuarantineLaunchState(root: string): void {
  const codexHome = resolve(root, "codex-home");
  const codexHomeStats = lstatSync(codexHome, { throwIfNoEntry: false });
  if (!codexHomeStats) return;
  if (!codexHomeStats.isDirectory() || codexHomeStats.isSymbolicLink()) {
    throw new Error("runner_state_directory_unsafe");
  }
  for (const name of CODEX_HOME_NON_PERSISTENT_ENTRIES) {
    const entry = resolve(codexHome, name);
    const stats = lstatSync(entry, { throwIfNoEntry: false });
    if (!stats) continue;
    // Remove symlinks themselves, never their targets. Real temporary
    // directories are safe to remove recursively inside the verified home.
    rmSync(entry, {
      recursive: stats.isDirectory() && !stats.isSymbolicLink(),
      force: true,
    });
  }
}

export function retireFailedBeforeTurnSessionRoot(execution: NativeExecutionInput): void {
  const root = scopedRunnerdStateRoot(execution);
  if (existsSync(root)) quarantineRunnerdStateRoot(root, "identity_indeterminate");
}

export function quarantineRunnerdStateRoot(
  root: string,
  reason: "identity_indeterminate" | "identity_mismatch",
): string {
  const stateBase = resolve(runnerdStateBase());
  const resolvedRoot = resolve(root);
  const stateKey = basename(resolvedRoot);
  // Callers pass only roots derived by this module. Keep that boundary explicit
  // so a future call site cannot turn quarantine into an arbitrary filesystem
  // move, and never follow or move a symlink in place of the state directory.
  if (
    dirname(resolvedRoot) !== stateBase ||
    !/^[a-f0-9]{64}$/.test(stateKey) ||
    !isSafeNativeStateDirectory(resolvedRoot)
  ) {
    throw new Error("runner_state_directory_unsafe");
  }
  // Quarantine retains durable session history for diagnosis and recovery, but
  // launch credentials and transient files are re-materializable and must not
  // survive after this state loses authority.
  scrubRunnerdQuarantineLaunchState(resolvedRoot);
  const quarantineRoot = resolve(stateBase, "quarantine");
  mkdirSync(quarantineRoot, { recursive: true, mode: 0o700 });
  if (!isSafeNativeStateDirectory(quarantineRoot)) {
    throw new Error("runner_state_directory_unsafe");
  }
  const quarantinedAt = Date.now();
  const destination = resolve(
    quarantineRoot,
    `${stateKey}.${reason}.${quarantinedAt}.${process.pid}.${randomUUID()}`,
  );
  renameSync(resolvedRoot, destination);
  noteNativeRunnerEvidence(quarantinedAt);
  return destination;
}

export function legacyCompanyRunnerdStateRoot(
  execution: NativeExecutionInput,
): string {
  return resolve(
    runnerdStateBase(),
    createHash("sha256")
      .update(legacyCompanyNativeSessionScopeKey(execution))
      .digest("hex"),
  );
}

export function legacyRunnerdStateRoot(execution: NativeExecutionInput): string {
  return resolve(
    runnerdStateBase(),
    createHash("sha256").update(nativeSessionKey(execution)).digest("hex"),
  );
}

export function migrateLegacyRunnerdStateRoot(input: {
  legacy: string;
  scoped: string;
  execution: NativeExecutionInput;
  verifiedPriorRunId?: string;
}): string | null {
  if (!existsSync(input.legacy)) return null;
  if (!isSafeNativeStateDirectory(input.legacy)) {
    throw new Error("runner_state_directory_unsafe");
  }
  const legacyIdentity = readRunnerdDurableIdentity(input.legacy);
  const exactRun = durableIdentityMatchesExecution(
    legacyIdentity,
    input.execution,
  );
  const verifiedSettledPriorRun = Boolean(
    input.verifiedPriorRunId &&
    legacyIdentity?.runId === input.verifiedPriorRunId &&
    durableIdentityMatchesSession(legacyIdentity, input.execution),
  );
  if (!exactRun && !verifiedSettledPriorRun) {
    // A legacy path does not encode the full session scope. A mismatch may be
    // valid live state owned by another agent/workspace, so refusing the claim
    // is safe but moving that ambiguous directory is not.
    throw new Error("runner_state_identity_mismatch: legacy_owner_unverified");
  }
  if (
    exactRun &&
    legacyIdentity &&
    ["absent", "indeterminate"].includes(
      runnerdAuthorityLifecycle(
        input.legacy,
        legacyIdentity as RunnerdDurableIdentity,
      ),
    )
  ) {
    quarantineRunnerdStateRoot(input.legacy, "identity_indeterminate");
    throw new Error("runner_state_identity_mismatch: legacy_authority_indeterminate");
  }
  try {
    renameSync(input.legacy, input.scoped);
  } catch (error) {
    // Another in-process recovery may have won the atomic rename. The scoped
    // directory is authoritative once it exists; otherwise preserve the
    // original migration failure rather than silently starting empty state.
    if (!isSafeNativeStateDirectory(input.scoped)) throw error;
    const scopedIdentity = readRunnerdDurableIdentity(input.scoped);
    const exactScopedRun = durableIdentityMatchesExecution(
      scopedIdentity,
      input.execution,
    );
    const sameVerifiedPriorRun = Boolean(
      input.verifiedPriorRunId &&
      scopedIdentity &&
      scopedIdentity.runId === input.verifiedPriorRunId &&
      scopedIdentity.runnerInstanceId === legacyIdentity?.runnerInstanceId &&
      scopedIdentity.environmentLeaseId ===
        legacyIdentity?.environmentLeaseId &&
      durableIdentityMatchesSession(scopedIdentity, input.execution),
    );
    if (!exactScopedRun && !sameVerifiedPriorRun) {
      throw new Error("runner_state_identity_mismatch: migration_destination_owner_changed");
    }
  }
  return input.scoped;
}

export function savePluginRunnerCheckpoint(root: string, state: Record<string, unknown>, identity: Record<string, unknown>) {
  const fields = ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"];
  if (state.schema !== RUNNERD_STATE_SCHEMA || !RUNNERD_STATE_LIFECYCLES.has(String(state.lifecycle))
    || fields.some(key => typeof identity[key] !== "string" || state[key] !== identity[key])) {
    throw new Error("Plugin Runner checkpoint identity mismatch");
  }
  const path = resolve(root, "plugin-runner-state.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  // Keep only the verified lifecycle identity. Provider state stays on the execution host.
  writeFileSync(temporary, JSON.stringify({ schema: state.schema, lifecycle: state.lifecycle,
    ...Object.fromEntries(fields.map(key => [key, state[key]])) }), { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

export async function logPostTerminalEvents(root: string, onLog: ((stream: "stdout" | "stderr", chunk: string) => Promise<void> | void) | undefined) {
  let summary: string | null = null;
  try {
    summary = summarizePostTerminalEvents(record(JSON.parse(readBoundedNativeFile(
      resolve(root, "control-plane", "control-plane-state.json"), NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
      "runner_durable_identity_too_large").toString("utf8"))));
  } catch { /* Recovery reports an unreadable journal itself. */ }
  if (summary) await onLog?.("stdout", `[paperclip-runner] The previous run recorded these events after it finished: ${summary}.\n`);
}

export function readPluginRunnerReceiptRunId(root: string): unknown {
  try {
    return record(JSON.parse(readBoundedNativeFile(resolve(root, "plugin-runner-state.json"),
      NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8"))).runId;
  } catch { return null; }
}

export function pluginRunnerdAuthorityLifecycle(
  root: string,
  identity: RunnerdDurableIdentity,
): "absent" | "suspended" | "not_suspended" | "indeterminate" {
  try {
    const state = record(JSON.parse(readBoundedNativeFile(resolve(root, "plugin-runner-state.json"),
      NATIVE_RUNNER_STATE_MAX_BYTES, "runner_state_too_large").toString("utf8")));
    if (state.schema !== RUNNERD_STATE_SCHEMA || !RUNNERD_STATE_LIFECYCLES.has(String(state.lifecycle))
      || !Object.entries(identity).every(([key, value]) => state[key] === value)) return "indeterminate";
    return state.lifecycle === "suspended" ? "suspended" : "not_suspended";
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "indeterminate"; }
}

export function runnerdAuthorityLifecycle(
  root: string,
  identity: RunnerdDurableIdentity,
): "absent" | "suspended" | "not_suspended" | "indeterminate" {
  const runnerRoot = resolve(root, "runner");
  if (!existsSync(runnerRoot)) return pluginRunnerdAuthorityLifecycle(root, identity);
  if (!isSafeNativeStateDirectory(runnerRoot)) return "indeterminate";
  const statePath = resolve(runnerRoot, "runner-state.json");
  if (!existsSync(statePath)) {
    try {
      // Older remote transports created this controller-side placeholder even
      // though runner state was owned by the sandbox. It carries no authority,
      // so a verified plugin receipt or failover backup may be consulted. Any non-empty direct
      // directory remains indeterminate and therefore blocks fallback.
      return readdirSync(runnerRoot).length === 0 ? pluginRunnerdAuthorityLifecycle(root, identity) : "indeterminate";
    } catch {
      return "indeterminate";
    }
  }
  try {
    const state = record(
      JSON.parse(
        readBoundedNativeFile(
          statePath,
          NATIVE_RUNNER_STATE_MAX_BYTES,
          "runner_state_too_large",
        ).toString("utf8"),
      ),
    );
    if (
      state.schema !== RUNNERD_STATE_SCHEMA ||
      typeof state.lifecycle !== "string" ||
      !RUNNERD_STATE_LIFECYCLES.has(state.lifecycle)
    ) {
      return "indeterminate";
    }
    if (
      state.runnerInstanceId === identity.runnerInstanceId &&
      state.environmentLeaseId === identity.environmentLeaseId &&
      state.runId === identity.runId &&
      state.normalizedSessionId === identity.normalizedSessionId
    ) {
      if (state.lifecycle === "suspended") return "suspended";
      return "not_suspended";
    }
    return "indeterminate";
  } catch {
    return "indeterminate";
  }
}

export function runnerdAuthorityLifecycleWithVerifiedBackup(input: {
  root: string;
  identity: RunnerdDurableIdentity;
  execution: NativeExecutionInput;
  allowVerifiedBackup: boolean;
}): "suspended" | "not_suspended" | "indeterminate" {
  const direct = runnerdAuthorityLifecycle(input.root, input.identity);
  if (direct !== "absent") return direct;
  if (!input.allowVerifiedBackup) return "indeterminate";
  const backup = verifyNativeHarnessBackup({
    root: input.root,
    execution: input.execution,
    runnerInstanceId: input.identity.runnerInstanceId,
  });
  if (!backup) return "indeterminate";
  const backupLifecycle = runnerdAuthorityLifecycle(
    backup.root,
    input.identity,
  );
  return backupLifecycle === "absent" ? "indeterminate" : backupLifecycle;
}

export type PriorRunnerdStateVerification =
  | "verified"
  | "retained_warm_runner"
  | "active"
  | "authority_indeterminate"
  | "scope_mismatch"
  | "terminal_state_indeterminate"
  | "unavailable";

export const CLEANUP_CANONICAL_FILES = [
  "control-plane/control-plane-state.json",
  "runner/runner-state.json",
  "runner/codex-provider-state.json",
] as const;
export const CLEANUP_ACTIVATION_FILE = "cleanup-activation.json";

export function cleanupStateSnapshot(root: string, providerFile = "codex-provider-state.json") {
  if (
    ![root, resolve(root, "runner"), resolve(root, "control-plane")].every(
      isSafeNativeStateDirectory,
    )
  ) {
    throw new Error("native_cleanup_maintenance_unproven");
  }
  const files = [...CLEANUP_CANONICAL_FILES.slice(0, 2), `runner/${providerFile}`];
  const bytes = files.map((file) =>
    readBoundedNativeFile(
      resolve(root, file),
      file === "control-plane/control-plane-state.json"
        ? NATIVE_CONTROL_PLANE_STATE_MAX_BYTES
        : NATIVE_RUNNER_STATE_MAX_BYTES,
      "native_cleanup_maintenance_unproven",
    ),
  );
  const [control, runner, provider] = bytes.map((value) =>
    record(JSON.parse(value.toString("utf8"))),
  );
  const fileSha256 = bytes.map((value) =>
    createHash("sha256").update(value).digest("hex"),
  ) as [string, string, string];
  return {
    control: control!,
    runner: runner!,
    provider: provider!,
    fileSha256,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(fileSha256))
      .digest("hex"),
  };
}

export function cleanupProcessAbsent(pid: unknown): pid is number {
  if (
    process.platform === "win32" ||
    !Number.isSafeInteger(pid) ||
    Number(pid) <= 0
  )
    return false;
  return [Number(pid), -Number(pid)].every((target) => {
    try {
      process.kill(target, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  });
}

export function cleanupCanonicalVacancy(root: string) {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!isSafeNativeStateDirectory(root) || readdirSync(root).length !== 0) {
    throw new Error("native_cleanup_maintenance_unproven");
  }
  return {
    device: stat.dev,
    inode: stat.ino,
    mode: stat.mode,
    modifiedAt: stat.mtimeMs,
  };
}

export function cleanupArchiveRootIdentity(root: string) {
  if (!isSafeNativeStateDirectory(root))
    throw new Error("native_cleanup_maintenance_unproven");
  const stat = lstatSync(root);
  return { device: stat.dev, inode: stat.ino, mode: stat.mode };
}

/** Raw runner events and normalized driver events are distinct streams. Bind
 * the retained raw journal to the server-accepted result, not a guessed shared
 * event identifier. This is read-only and never interprets a tool as a request. */
export function retainedNativeCleanupJournalMatches(input: {
  run: Pick<
    typeof heartbeatRuns.$inferSelect,
    | "id"
    | "companyId"
    | "agentId"
    | "nativeIssueId"
    | "nativeSessionId"
    | "runnerInstanceId"
    | "completionContractId"
    | "completionContractSha256"
  >;
  execution: NativeExecutionInput;
  accepted: Pick<
    typeof nativeRunResults.$inferSelect,
    | "schemaStatus"
    | "resultJson"
    | "turnId"
    | "canonicalSha256"
    | "serverFingerprint"
  >;
  control: Record<string, unknown>;
  providerSessionId: string;
  providerAccountSessionId?: string | null;
  persistedEvents: Array<
    Pick<
      typeof heartbeatRunEvents.$inferSelect,
      | "eventType"
      | "payload"
      | "sourceInstanceId"
      | "sourceEventId"
      | "sourceSeq"
      | "sourcePayloadSha256"
    >
  >;
}): boolean {
  const { run, accepted, control } = input;
  const envelope = record(accepted.resultJson);
  const terminal = record(envelope.terminal);
  if (
    accepted.schemaStatus !== "accepted" ||
    !accepted.turnId ||
    terminal.turnTerminalState !== "completed" ||
    terminal.runTerminalState !== "succeeded" ||
    !Array.isArray(control.committedEvents) ||
    !Array.isArray(control.commands)
  )
    return false;
  const canonical = {
    result: envelope.result,
    terminal: envelope.terminal,
    turnId: accepted.turnId,
  };
  const fingerprint = nativeSha256({
    runId: run.id,
    completionContractSha256: run.completionContractSha256,
    canonicalSha256: accepted.canonicalSha256,
  });
  const validPersisted = input.persistedEvents.filter((row) => {
    const parsed = validatePrpEvent(record(row.payload).prpEvent);
    return (
      parsed.ok &&
      parsed.event.runId === run.id &&
      parsed.event.normalizedSessionId === run.nativeSessionId &&
      parsed.event.sourceInstanceId === row.sourceInstanceId &&
      parsed.event.sourceEventId === row.sourceEventId &&
      parsed.event.sourceSeq === row.sourceSeq &&
      row.sourcePayloadSha256 === nativeSha256(parsed.event)
    );
  });
  const identities = validPersisted.filter(
    (row) =>
      ["session.started", "session.resumed"].includes(row.eventType) &&
      row.sourceInstanceId === run.runnerInstanceId,
  );
  if (identities.length !== 1) return false;
  const identityEvent = record(record(identities[0]!.payload).prpEvent);
  const identityPayload = record(identityEvent.payload);
  if (
    identityPayload.providerSessionId !==
      (input.providerAccountSessionId ?? input.providerSessionId) ||
    identityPayload.driverSessionId !== input.providerSessionId ||
    identityEvent.sourceKind !== "runner" ||
    identityEvent.eventType !== identities[0]!.eventType ||
    identityEvent.sourceEventId !==
      `${run.runnerInstanceId}:${run.id}:${identityEvent.sourceSeq}`
  )
    return false;
  const boundDigest = validPersisted.some((row) => {
    const event = record(record(row.payload).prpEvent);
    return (
      event.sourceKind === "control_plane" &&
      nativeSha256({
        binding: {
          companyId: run.companyId,
          issueId: run.nativeIssueId,
          agentId: run.agentId,
          runId: run.id,
          sessionId: run.nativeSessionId,
          sourceInstanceId: run.runnerInstanceId,
          controlPlaneSourceInstanceId: row.sourceInstanceId,
          completionContractId: run.completionContractId,
          completionContractSha256: run.completionContractSha256,
        },
        ...canonical,
      }) === accepted.canonicalSha256
    );
  });
  if (!(
    (accepted.canonicalSha256 === `sha256:${nativeSha256(canonical)}` &&
      accepted.serverFingerprint === `sha256:${fingerprint}`) ||
    (accepted.serverFingerprint === fingerprint && boundDigest)
  ))
    return false;
  const events = control.committedEvents.map((entry) =>
    record(record(record(entry).envelope).payload),
  );
  const durableIdentity = record(control.identity);
  const boundRaw = (event: Record<string, unknown>) =>
    validatePrpEvent(event).ok &&
    event.runId === run.id &&
    event.sourceInstanceId === run.runnerInstanceId &&
    event.sourceKind === "runner" &&
    event.normalizedSessionId === run.nativeSessionId &&
    event.turnId === durableIdentity.turnId &&
    event.itemId === durableIdentity.itemId;
  const commands = control.commands.map(record);
  const contract = input.execution.completionContract.contract;
  if (
    !commands.some(
      (command) =>
        ["run.prepare", "run.attach"].includes(String(command.type)) &&
        command.status === "completed" &&
        canonicalJson(record(command.payload).completionContract) ===
          canonicalJson({
            revision: contract.revision,
            criterionIds: contract.criteria.map((criterion: any) => criterion.id),
          }),
    )
  )
    return false;
  if (
    !commands.some(
      (command) =>
        command.type === "turn.start" &&
        command.status === "completed" &&
        record(record(command.result).result).providerTurnId ===
          accepted.turnId,
    )
  )
    return false;
  if (
    !events.some(
      (event) =>
        event.eventType === "turn.accepted" &&
        boundRaw(event) &&
        record(event.payload).providerTurnId === accepted.turnId &&
        record(event.payload).providerSessionId === input.providerSessionId,
    )
  )
    return false;
  const submissions = events.filter(
    (event) =>
      event.eventType === "semantic_tool.input" &&
      record(event.payload).semantic_tool &&
      record(record(event.payload).semantic_tool).operationId ===
        "paperclip_finish",
  );
  if (submissions.length !== 1) return false;
  const event = submissions[0]!;
  const semantic = record(record(event.payload).semantic_tool);
  const correlation = record(semantic.correlation);
  const result = validatePrpStructuredRunResult(semantic.input);
  if (
    !boundRaw(event) ||
    !result.ok ||
    canonicalJson(result.result) !== canonicalJson(envelope.result) ||
    semantic.schema !== "paperclip.prp.semantic_tool.v1" ||
    semantic.schemaVersion !== 1 ||
    semantic.phase !== "input" ||
    typeof semantic.callId !== "string" ||
    !semantic.callId ||
    record(semantic.content).digest !==
      `sha256:${nativeSha256(semantic.input)}` ||
    event.runId !== run.id ||
    event.sourceInstanceId !== run.runnerInstanceId ||
    event.normalizedSessionId !== run.nativeSessionId ||
    correlation.runId !== run.id ||
    correlation.normalizedSessionId !== run.nativeSessionId ||
    correlation.turnId !== event.turnId ||
    correlation.itemId !== event.itemId
  )
    return false;
  return (
    events.some((candidate) => {
      const outcome = record(record(candidate.payload).semantic_tool);
      return (
        candidate.eventType === "semantic_tool.result" &&
        boundRaw(candidate) &&
        candidate.runId === run.id &&
        candidate.sourceInstanceId === run.runnerInstanceId &&
        candidate.normalizedSessionId === run.nativeSessionId &&
        outcome.schema === semantic.schema &&
        outcome.schemaVersion === 1 &&
        outcome.phase === "result" &&
        outcome.operationId === semantic.operationId &&
        outcome.callId === semantic.callId &&
        outcome.outcome === "succeeded" &&
        outcome.code === "semantic_tool_succeeded" &&
        outcome.operationReceiptId === `operation_${semantic.callId}` &&
        canonicalJson(outcome.correlation) ===
          canonicalJson(semantic.correlation)
      );
    }) &&
    commands.some((command) => {
      const payload = record(command.payload);
      return (
        command.type === "semantic_tool.result" &&
        command.status === "completed" &&
        payload.callId === semantic.callId &&
        payload.operationId === semantic.operationId &&
        payload.isError === false &&
        payload.sourceEventId === event.sourceEventId &&
        payload.sourceEventType === event.eventType &&
        // Current receipts retain a digest; older journals retain the input.
        // If both exist, both must bind to the accepted semantic input.
        (payload.inputDigest === undefined
          ? canonicalJson(payload.input) === canonicalJson(semantic.input)
          : payload.inputDigest === nativeSha256(semantic.input) &&
            (payload.input === undefined ||
              canonicalJson(payload.input) === canonicalJson(semantic.input))) &&
        canonicalJson(payload.correlation) ===
          canonicalJson(semantic.correlation) &&
        record(record(command.result).result).callId === semantic.callId
      );
    })
  );
}

/** Durable, content-free evidence for an authenticated maintenance event.
 * Never feed raw cleanup output into the normal driver/progress namespace. */
export async function appendRetainedNativeCleanupEvent(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    runId: string;
    nativeSessionId: string;
    runnerInstanceId: string;
    requestId: string;
    event: PrpEvent;
  },
): Promise<void> {
  const parsed = validatePrpEvent(input.event);
  if (
    !parsed.ok ||
    parsed.event.runId !== input.runId ||
    parsed.event.normalizedSessionId !== input.nativeSessionId ||
    parsed.event.sourceInstanceId !== input.runnerInstanceId ||
    parsed.event.sourceKind !== "runner" ||
    !input.requestId
  ) {
    throw new Error("native_cleanup_maintenance_unproven");
  }
  const event = parsed.event;
  const receipt = {
    schema: "paperclip.native_cleanup_event.v1",
    requestId: input.requestId,
    rawSourceInstanceId: event.sourceInstanceId,
    rawSourceEventId: event.sourceEventId,
    rawSourceSeq: event.sourceSeq,
    rawEventType: event.eventType,
    rawCanonicalSha256: nativeSha256(event),
  };
  await appendHeartbeatRunEvent(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    eventType: "native.cleanup.event",
    stream: "system",
    level: "info",
    payload: { nativeCleanupEvent: receipt },
    nativeSource: {
      sourceInstanceId: `${input.runnerInstanceId}:cleanup:${input.requestId}`,
      sourceEventId: `cleanup:${input.requestId}:${event.sourceEventId}`,
      sourceSeq: event.sourceSeq,
      protocolSchemaVersion: 1,
      canonicalPayload: receipt,
    },
  });
}

export function cleanupProviderHomeSnapshot(home: string, content: boolean) {
  const entries: Array<{
    path: string;
    directory: boolean;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    sha256?: string;
  }> = [];
  let bytes = 0;
  const visit = (relative: string, depth: number) => {
    if (depth > 32 || entries.length >= MAX_REMOTE_CHECKPOINT_ENTRIES)
      throw new Error("native_cleanup_maintenance_unproven");
    const path = resolve(home, relative);
    const metadata = lstatSync(path);
    if (
      metadata.isSymbolicLink() ||
      (!metadata.isFile() && !metadata.isDirectory())
    )
      throw new Error("native_cleanup_maintenance_unproven");
    const entry = {
      path: relative,
      directory: metadata.isDirectory(),
      dev: metadata.dev,
      ino: metadata.ino,
      size: metadata.isDirectory() ? 0 : metadata.size,
      mtimeMs: metadata.mtimeMs,
      ctimeMs: metadata.ctimeMs,
    };
    entries.push(entry);
    if (entry.directory) {
      const directory = opendirSync(path);
      const children: string[] = [];
      try {
        for (
          let child = directory.readSync();
          child !== null;
          child = directory.readSync()
        ) {
          if (
            !relative &&
            (CODEX_HOME_NON_PERSISTENT_ENTRIES as readonly string[]).includes(
              child.name,
            )
          )
            continue;
          if (children.length + entries.length >= MAX_REMOTE_CHECKPOINT_ENTRIES)
            throw new Error("native_cleanup_maintenance_unproven");
          children.push(child.name);
        }
      } finally {
        directory.closeSync();
      }
      for (const name of children.sort())
        visit(relative ? `${relative}/${name}` : name, depth + 1);
    } else {
      bytes += metadata.size;
      if (bytes > MAX_REMOTE_CHECKPOINT_EXPANDED_BYTES)
        throw new Error("native_cleanup_maintenance_unproven");
      if (content) {
        const value = readBoundedNativeFile(
          path,
          metadata.size,
          "native_cleanup_maintenance_unproven",
        );
        (entry as (typeof entries)[number]).sha256 = createHash("sha256")
          .update(value)
          .digest("hex");
      }
    }
    const after = lstatSync(path);
    if (
      after.dev !== metadata.dev ||
      after.ino !== metadata.ino ||
      after.mtimeMs !== metadata.mtimeMs ||
      after.ctimeMs !== metadata.ctimeMs ||
      after.size !== metadata.size
    )
      throw new Error("native_cleanup_maintenance_unproven");
  };
  visit("", 0);
  return {
    entries,
    bytes,
    metadataFingerprint: nativeSha256(
      entries.map(({ sha256: _sha, ...entry }) => entry),
    ),
    fingerprint: content
      ? nativeSha256(
          entries.map(({ path, directory, size, sha256 }) => ({
            path,
            directory,
            size,
            ...(sha256 ? { sha256 } : {}),
          })),
        )
      : null,
  };
}

export function copyCleanupProviderHome(
  source: string,
  destination: string,
  snapshot: ReturnType<typeof cleanupProviderHomeSnapshot>,
) {
  for (const entry of snapshot.entries) {
    const target = resolve(destination, entry.path);
    if (entry.directory) mkdirSync(target, { mode: 0o700 });
    else {
      const value = readBoundedNativeFile(
        resolve(source, entry.path),
        entry.size,
        "native_cleanup_maintenance_unproven",
      );
      if (createHash("sha256").update(value).digest("hex") !== entry.sha256)
        throw new Error("native_cleanup_maintenance_unproven");
      writeFileSync(target, value, { flag: "wx", mode: 0o600 });
    }
  }
  if (
    cleanupProviderHomeSnapshot(source, false).metadataFingerprint !==
      snapshot.metadataFingerprint ||
    cleanupProviderHomeSnapshot(destination, true).fingerprint !==
      snapshot.fingerprint
  )
    throw new Error("native_cleanup_maintenance_unproven");
}

export function rebaseRetainedNativeCleanupProviderHome(
  home: string,
  canonicalHome: string,
  threadId: string,
  destination: "staging" | "canonical",
) {
  if (resolve(home) === resolve(canonicalHome))
    throw new Error("native_cleanup_maintenance_unproven");
  const snapshot = cleanupProviderHomeSnapshot(home, true);
  const rollouts = snapshot.entries.filter(
    (entry) =>
      !entry.directory &&
      entry.path.startsWith("sessions/") &&
      entry.path.endsWith(`-${threadId}.jsonl`),
  );
  if (rollouts.length !== 1)
    throw new Error("native_cleanup_maintenance_unproven");
  const rollout = rollouts[0]!;
  const bytes = readBoundedNativeFile(
    resolve(home, rollout.path),
    rollout.size,
    "native_cleanup_maintenance_unproven",
  );
  const newline = bytes.indexOf(10);
  if (newline < 0 || newline > 64 * 1024)
    throw new Error("native_cleanup_maintenance_unproven");
  const first = record(JSON.parse(bytes.subarray(0, newline).toString("utf8")));
  if (first.type !== "session_meta" || record(first.payload).id !== threadId)
    throw new Error("native_cleanup_maintenance_unproven");
  // Only open the NEW private copy. Codex 0.153.4 deliberately does not fall
  // back to a filesystem scan for paginated threads: SQLite selects the exact
  // immutable rollout, which can differ after thread/revert. Relocate only
  // that already-proven path, never choose another rollout or change its mode.
  const sqlite = resolve(home, "state_5.sqlite");
  if (
    snapshot.entries.some(
      (entry) =>
        /^state_\d+\.sqlite$/.test(entry.path) &&
        entry.path !== "state_5.sqlite",
    )
  )
    throw new Error("native_cleanup_maintenance_unproven");
  if (!existsSync(sqlite)) return;
  const database = new DatabaseSync(sqlite);
  try {
    database.exec("BEGIN IMMEDIATE");
    // The pinned schema has insert and timestamp-only triggers. None fire
    // for this column-only update; unknown/general update triggers deny it.
    if (
      database
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name COLLATE NOCASE = 'threads'",
        )
        .all()
        .some(
          (trigger) =>
            typeof trigger.sql !== "string" ||
            !/^CREATE\s+TRIGGER\s+[a-z_][a-z0-9_]*\s+AFTER\s+(?:INSERT|UPDATE\s+OF\s+(?:created_at|updated_at))\s+ON\s+threads\s/i.test(
              trigger.sql,
            ),
        )
    )
      throw new Error("native_cleanup_maintenance_unproven");
    // Foreign-key actions can also mutate other tables without an explicit
    // trigger. Unknown cascading topology is not an exact path relocation.
    if (
      database
        .prepare(
          `SELECT 1 FROM sqlite_schema AS s
           JOIN pragma_foreign_key_list(s.name) AS f
           WHERE s.type = 'table' AND f."table" COLLATE NOCASE = 'threads'
             AND f.on_update NOT IN ('NO ACTION', 'RESTRICT') LIMIT 1`,
        )
        .get()
    )
      throw new Error("native_cleanup_maintenance_unproven");
    const row = database
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId);
    if (
      !row ||
      typeof row.rollout_path !== "string" ||
      ![
        resolve(home, rollout.path),
        resolve(canonicalHome, rollout.path),
      ].includes(row.rollout_path) ||
      !["legacy", "paginated"].includes(String(row.history_mode)) ||
      (record(first.payload).history_mode ?? "legacy") !== row.history_mode
    )
      throw new Error("native_cleanup_maintenance_unproven");
    const target = resolve(
      destination === "staging" ? home : canonicalHome,
      rollout.path,
    );
    if (row.rollout_path !== target) {
      const changed = database
        .prepare(
          "UPDATE threads SET rollout_path = ? WHERE id = ? AND rollout_path = ? AND history_mode = ?",
        )
        .run(target, threadId, row.rollout_path, row.history_mode);
      if (changed.changes !== 1)
        throw new Error("native_cleanup_maintenance_unproven");
    }
    const after = database
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId);
    if (nativeSha256(after) !== nativeSha256({ ...row, rollout_path: target }))
      throw new Error("native_cleanup_maintenance_unproven");
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close();
  }
}
