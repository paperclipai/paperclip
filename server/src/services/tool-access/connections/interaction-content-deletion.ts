import { createHmac, randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  agentRuntimeState,
  agentTaskSessions,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import { requiredQualityReview } from "../../required-quality-review.js";
import { DELETED_TEXT, withoutFreeText } from "./content-cleaning.js";
import { RUN_CONTENT_DELETED_MARKER } from "./run-session-reset.js";
import { settledRunSql } from "./tool-invocation-liveness.js";

const CONTINUATION_BATCH_SIZE = 200;

export const TAINTED_CONTINUATION_CONNECTION_IDS_KEY = "_paperclipTaintedByConnectionIds";
export const TAINTED_CONTINUATION_ISSUE_DELETION_IDS_KEY = "_paperclipTaintedByIssueDeletionIds";

export function taintedContinuationForConnectionSql(connectionId: string): SQL {
  return sql`coalesce(${heartbeatRuns.contextSnapshot}->${TAINTED_CONTINUATION_CONNECTION_IDS_KEY}, '[]'::jsonb) @> jsonb_build_array(${connectionId}::text)`;
}

export function taintedContinuationForIssueSql(issueId: string | null): SQL {
  if (!issueId) return sql`false`;
  return sql`coalesce(${heartbeatRuns.contextSnapshot}->${TAINTED_CONTINUATION_ISSUE_DELETION_IDS_KEY}, '[]'::jsonb) @> jsonb_build_array(${issueId}::text)`;
}

export function runInteractionsRemainSql(runId: SQL, companyId: SQL): SQL {
  return sql`exists (select 1 from ${issueThreadInteractions} interaction
    where interaction.company_id = ${companyId}
      and interaction.kind <> 'connection_intent'
      and (
        (interaction.source_run_id = ${runId}
          and (interaction.title is not null
            or interaction.summary is not null
            or not coalesce(interaction.payload ? ${RUN_CONTENT_DELETED_MARKER}, false)
            or (interaction.result is not null and not coalesce(interaction.result ? ${RUN_CONTENT_DELETED_MARKER}, false))))
        or (interaction.resolved_by_run_id = ${runId}
          and interaction.result is not null
          and not coalesce(interaction.result ? ${RUN_CONTENT_DELETED_MARKER}, false))
        or (interaction.kind = 'request_item_verdicts'
          and interaction.result is not null
          and jsonb_typeof(interaction.result->'items') = 'array'
          and exists (
            select 1 from jsonb_array_elements(interaction.result->'items') verdict_item
            where verdict_item->>'resolvedByRunId' = (${runId})::text
              and verdict_item->>'reason' is not null
          ))
      ))`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID_PATTERN}$`, "i");
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SERVER_OWNED_CUSTOM_TARGET_KEY_PATTERNS = [
  /^native_completion_review$/,
  new RegExp(`^responsibility(?:-area)?-delete:${UUID_PATTERN}$`, "i"),
  new RegExp(`^tool-action:${UUID_PATTERN}$`, "i"),
  /^connection-authorization:[0-9a-f]{64}$/i,
];

function isServerOwnedCustomTargetKey(key: string): boolean {
  return SERVER_OWNED_CUSTOM_TARGET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function isServerOwnedCustomTargetRevision(key: unknown, revisionId: string): boolean {
  if (key === "native_completion_review") return UUID_RE.test(revisionId);
  if (typeof key === "string" && /^tool-action:/i.test(key)) return SHA256_HEX_RE.test(revisionId);
  return false;
}

function redactedRef(prefix: string, raw: string, refKey: Buffer): string {
  const digest = createHmac("sha256", refKey).update(`${prefix}:${raw}`, "utf8").digest("hex").slice(0, 12);
  return `${prefix}-${digest}`;
}

function scrubQualityReviewBinding(
  value: unknown,
  allowedQualityReviewKeys?: ReadonlySet<string>,
  refKey: Buffer = randomBytes(16),
): unknown {
  if (!isPlainRecord(value)) return value;
  const preserveKey =
    typeof value.key === "string"
    && (allowedQualityReviewKeys === undefined || allowedQualityReviewKeys.has(value.key));
  return {
    ...(typeof value.key === "string"
      ? { key: preserveKey ? value.key : redactedRef("qr", value.key, refKey) }
      : {}),
    ...(typeof value.requirementHash === "string" ? { requirementHash: value.requirementHash } : {}),
  };
}

function scrubInteractionTarget(
  target: unknown,
  options: { redactRefs?: boolean; refKey?: Buffer } = {},
): unknown {
  if (!isPlainRecord(target)) return target;
  const redactRefs = options.redactRefs ?? true;
  const refKey = options.refKey ?? randomBytes(16);
  return {
    ...target,
    ...(target.type === "custom" && typeof target.key === "string"
      ? {
          key:
            !redactRefs || isServerOwnedCustomTargetKey(target.key)
              ? target.key
              : redactedRef("target", target.key, refKey),
        }
      : {}),
    ...(target.type === "custom" && typeof target.revisionId === "string"
      ? {
          revisionId:
            !redactRefs || isServerOwnedCustomTargetRevision(target.key, target.revisionId)
              ? target.revisionId
              : redactedRef("rev", target.revisionId, refKey),
        }
      : {}),
    ...(target.label != null ? { label: DELETED_TEXT } : {}),
    ...(target.href != null ? { href: null } : {}),
  };
}

function scrubRequiredQualityReview(value: unknown, refKey: Buffer): unknown {
  if (!isPlainRecord(value) || !Array.isArray(value.deliverables)) return value;
  return {
    version: value.version,
    deliverables: value.deliverables.map((deliverable) =>
      isPlainRecord(deliverable)
        ? {
            key: typeof deliverable.key === "string" ? redactedRef("item", deliverable.key, refKey) : deliverable.key,
            label: DELETED_TEXT,
          }
        : deliverable,
    ),
  };
}

export function scrubInteractionPayload(
  kind: string,
  payload: Record<string, unknown>,
  deletedAt: string,
  options: { allowedQualityReviewKeys?: ReadonlySet<string>; refKey?: Buffer } = {},
): Record<string, unknown> {
  const refKey = options.refKey ?? randomBytes(16);
  switch (kind) {
    case "request_decision_view":
      return {
        ...payload,
        prompt: DELETED_TEXT,
        html: `<p>${DELETED_TEXT}</p>`,
        data: null,
        media: null,
        submitLabel: null,
        cancelLabel: null,
        ...(payload.target !== undefined ? { target: scrubInteractionTarget(payload.target, { refKey }) } : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "ask_user_questions": {
      const next: Record<string, unknown> = {
        ...payload,
        title: null,
        submitLabel: null,
        ...(payload.runtimeRequestId !== undefined ? { runtimeRequestId: null } : {}),
        questions: Array.isArray(payload.questions)
          ? payload.questions.map((question) =>
              isPlainRecord(question)
                ? {
                    ...question,
                    ...(typeof question.id === "string" ? { id: redactedRef("q", question.id, refKey) } : {}),
                    prompt: DELETED_TEXT,
                    ...(question.helpText !== undefined ? { helpText: null } : {}),
                    options: Array.isArray(question.options)
                      ? question.options.map((option) =>
                          isPlainRecord(option)
                            ? {
                                ...option,
                                ...(typeof option.id === "string" ? { id: redactedRef("opt", option.id, refKey) } : {}),
                                label: DELETED_TEXT,
                                ...(option.description !== undefined ? { description: null } : {}),
                              }
                            : option,
                        )
                      : question.options,
                  }
                : question,
            )
          : payload.questions,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
      if (isPlainRecord(payload.questionSet)) {
        const nextQuestionSet: Record<string, unknown> = { ...payload.questionSet };
        if (nextQuestionSet.title !== undefined) nextQuestionSet.title = DELETED_TEXT;
        if (nextQuestionSet.description !== undefined) nextQuestionSet.description = DELETED_TEXT;
        delete nextQuestionSet.submitLabel;
        if (Array.isArray(payload.questionSet.questions)) {
          nextQuestionSet.questions = payload.questionSet.questions.map((question) => {
            if (!isPlainRecord(question)) return question;
            const nextQuestion: Record<string, unknown> = {
              ...question,
              ...(typeof question.id === "string" ? { id: redactedRef("q", question.id, refKey) } : {}),
              prompt: DELETED_TEXT,
            };
            delete nextQuestion.header;
            delete nextQuestion.helpText;
            delete nextQuestion.initialText;
            if (Array.isArray(question.options)) {
              nextQuestion.options = question.options.map((option) => {
                if (!isPlainRecord(option)) return option;
                const nextOption: Record<string, unknown> = {
                  ...option,
                  ...(typeof option.id === "string" ? { id: redactedRef("opt", option.id, refKey) } : {}),
                  label: DELETED_TEXT,
                };
                delete nextOption.description;
                return nextOption;
              });
            }
            if (isPlainRecord(question.customAnswer)) {
              nextQuestion.customAnswer = { enabled: Boolean(question.customAnswer.enabled) };
            }
            if (isPlainRecord(question.textValidation)) {
              const nextValidation: Record<string, unknown> = { ...question.textValidation };
              delete nextValidation.pattern;
              nextQuestion.textValidation = nextValidation;
            }
            return nextQuestion;
          });
        }
        next.questionSet = nextQuestionSet;
      }
      return next;
    }
    case "request_item_verdicts":
      return {
        ...payload,
        prompt: DELETED_TEXT,
        detailsMarkdown: null,
        reasonLabel: null,
        ...(payload.target !== undefined ? { target: scrubInteractionTarget(payload.target, { refKey }) } : {}),
        items: Array.isArray(payload.items)
          ? payload.items.map((item) =>
              isPlainRecord(item)
                ? {
                    ...item,
                    ...(typeof item.id === "string" ? { id: redactedRef("item", item.id, refKey) } : {}),
                    ...(item.qualityReview !== undefined
                      ? {
                          qualityReview: scrubQualityReviewBinding(
                            item.qualityReview,
                            options.allowedQualityReviewKeys,
                            refKey,
                          ),
                        }
                      : {}),
                    label: DELETED_TEXT,
                    description: null,
                    previewMarkdown: null,
                    ...(item.href != null ? { href: null } : {}),
                    ...(item.target !== undefined ? { target: scrubInteractionTarget(item.target, { refKey }) } : {}),
                  }
                : item,
            )
          : payload.items,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "suggest_tasks":
      return {
        ...payload,
        tasks: Array.isArray(payload.tasks)
          ? payload.tasks.map((task) =>
              isPlainRecord(task)
                ? {
                    ...task,
                    ...(typeof task.clientKey === "string"
                      ? { clientKey: redactedRef("task", task.clientKey, refKey) }
                      : {}),
                    ...(typeof task.parentClientKey === "string"
                      ? { parentClientKey: redactedRef("task", task.parentClientKey, refKey) }
                      : {}),
                    title: DELETED_TEXT,
                    ...(task.description !== undefined ? { description: null } : {}),
                    ...(task.initialPlan !== undefined ? { initialPlan: null } : {}),
                    ...(task.requiredQualityReview !== undefined
                      ? { requiredQualityReview: scrubRequiredQualityReview(task.requiredQualityReview, refKey) }
                      : {}),
                    ...(task.billingCode !== undefined ? { billingCode: null } : {}),
                    ...(task.labels !== undefined ? { labels: [] } : {}),
                  }
                : task,
            )
          : payload.tasks,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "request_confirmation":
    case "request_checkbox_confirmation": {
      let nextToolAction = payload.toolAction;
      if (isPlainRecord(payload.toolAction)) {
        const scrubbedToolAction: Record<string, unknown> = {
          ...payload.toolAction,
          previewMarkdown: typeof payload.toolAction.previewMarkdown === "string" ? DELETED_TEXT : null,
          argumentsSummaryJson: typeof payload.toolAction.argumentsSummaryJson === "string" ? "" : null,
        };
        delete scrubbedToolAction.rememberActionScope;
        nextToolAction = scrubbedToolAction;
      }
      return {
        ...payload,
        ...(payload.qualityReview !== undefined
          ? {
              qualityReview: scrubQualityReviewBinding(
                payload.qualityReview,
                options.allowedQualityReviewKeys,
                refKey,
              ),
            }
          : {}),
        prompt: DELETED_TEXT,
        detailsMarkdown: null,
        acceptLabel: null,
        rejectLabel: null,
        rejectReasonLabel: null,
        declineReasonPlaceholder: null,
        ...(payload.target !== undefined ? { target: scrubInteractionTarget(payload.target, { refKey }) } : {}),
        ...(Array.isArray(payload.options)
          ? {
              options: payload.options.map((option) =>
                isPlainRecord(option)
                  ? {
                      ...option,
                      ...(typeof option.id === "string" ? { id: redactedRef("opt", option.id, refKey) } : {}),
                      label: DELETED_TEXT,
                      description: null,
                    }
                  : option,
              ),
            }
          : {}),
        ...(Array.isArray(payload.defaultSelectedOptionIds)
          ? {
              defaultSelectedOptionIds: payload.defaultSelectedOptionIds.map((optionId) =>
                typeof optionId === "string" ? redactedRef("opt", optionId, refKey) : optionId,
              ),
            }
          : {}),
        ...(isPlainRecord(nextToolAction) ? { toolAction: nextToolAction } : {}),
        ...(isPlainRecord(payload.secretProposal)
          ? {
              secretProposal: {
                ...payload.secretProposal,
                sourceSecretLabel: DELETED_TEXT,
                ...(payload.secretProposal.proposedKey != null ? { proposedKey: "redacted" } : {}),
                ...(payload.secretProposal.proposedDescription != null ? { proposedDescription: DELETED_TEXT } : {}),
                ...(payload.secretProposal.configPath != null ? { configPath: "redacted" } : {}),
                ...(payload.secretProposal.targetAgentName != null ? { targetAgentName: DELETED_TEXT } : {}),
                ...(payload.secretProposal.proposedByAgentName != null ? { proposedByAgentName: DELETED_TEXT } : {}),
                justification: DELETED_TEXT,
              },
            }
          : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    }
    case "suggest_routine":
      return {
        ...payload,
        title: DELETED_TEXT,
        instructions: DELETED_TEXT,
        message: null,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "recommend_routine_template":
      return {
        ...payload,
        reason: DELETED_TEXT,
        recommendedTitle: DELETED_TEXT,
        instructions: DELETED_TEXT,
        instructionTemplate: null,
        sampleOutput: null,
        assigneeAgentName: payload.assigneeAgentName ? DELETED_TEXT : null,
        projectName: payload.projectName ? DELETED_TEXT : null,
        setupFields: Array.isArray(payload.setupFields)
          ? payload.setupFields.map((field) => {
              if (!isPlainRecord(field)) return field;
              const { autoFillValue: _omit, ...rest } = field;
              return rest;
            })
          : payload.setupFields,
        setupValues: {},
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "propose_automation": {
      let nextTrigger = payload.trigger;
      if (isPlainRecord(payload.trigger)) {
        if (payload.trigger.kind === "webhook") {
          nextTrigger = { ...payload.trigger, caller: DELETED_TEXT };
        } else if (payload.trigger.kind === "standing_check") {
          nextTrigger = { ...payload.trigger, lookFor: DELETED_TEXT, whenFound: DELETED_TEXT };
        }
      }
      return {
        ...payload,
        sourceIdentifier: null,
        sourceTitle: DELETED_TEXT,
        title: DELETED_TEXT,
        instructions: DELETED_TEXT,
        message: null,
        trigger: nextTrigger,
        startLabel: DELETED_TEXT,
        agentName: DELETED_TEXT,
        filedUnder: Array.isArray(payload.filedUnder)
          ? payload.filedUnder.map((entry) =>
              isPlainRecord(entry) ? { ...entry, title: DELETED_TEXT } : entry,
            )
          : payload.filedUnder,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    }
    case "propose_responsibility_bar":
      return {
        ...payload,
        responsibilityTitle: DELETED_TEXT,
        bar: isPlainRecord(payload.bar)
          ? {
              ...payload.bar,
              standard: DELETED_TEXT,
              metricName: DELETED_TEXT,
              metricUnit: null,
            }
          : payload.bar,
        currentEvidence: null,
        message: null,
        templateLabel: DELETED_TEXT,
        targetLabel: DELETED_TEXT,
        readingLabel: null,
        statusRule: DELETED_TEXT,
        preview: isPlainRecord(payload.preview)
          ? { ...payload.preview, statusSentence: DELETED_TEXT }
          : null,
        ...(payload.metrics !== undefined ? { metrics: null } : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "propose_dashboard_changes":
      return {
        ...payload,
        message: null,
        changes: Array.isArray(payload.changes)
          ? payload.changes.map((change) =>
              isPlainRecord(change)
                ? {
                    ...change,
                    reason: null,
                    groupRef:
                      typeof change.groupRef === "string" && change.groupRef.length > 0
                        ? redactedRef("area", change.groupRef, refKey)
                        : null,
                    groupName: DELETED_TEXT,
                    ...(change.name != null ? { name: DELETED_TEXT } : {}),
                    ...(change.fromName != null ? { fromName: DELETED_TEXT } : {}),
                    ...(change.sentence != null ? { sentence: DELETED_TEXT } : {}),
                    ...(change.fromSentence != null ? { fromSentence: DELETED_TEXT } : {}),
                    ...(change.fromAreaName != null ? { fromAreaName: DELETED_TEXT } : {}),
                    lettingGo: Array.isArray(change.lettingGo)
                      ? change.lettingGo.map((entry) =>
                          isPlainRecord(entry) ? { ...entry, sentence: DELETED_TEXT } : entry,
                        )
                      : change.lettingGo,
                  }
                : change,
            )
          : payload.changes,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    default:
      return {
        ...(withoutFreeText(payload) as Record<string, unknown>),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
  }
}

export function scrubInteractionResult(
  kind: string,
  result: unknown,
  deletedAt: string,
  options: {
    redactRefs?: boolean;
    refKey?: Buffer;
    scrubWholeResult?: boolean;
    scrubAllItemVerdictReasons?: boolean;
    taintedVerdictRunIds?: ReadonlySet<string>;
  } = {},
): Record<string, unknown> | null {
  if (!isPlainRecord(result)) return null;
  const redactRefs = options.redactRefs ?? true;
  const refKey = options.refKey ?? randomBytes(16);
  const maybeRedactRef = (prefix: string, raw: string) =>
    redactRefs ? redactedRef(prefix, raw, refKey) : raw;
  switch (kind) {
    case "request_decision_view": {
      const next: Record<string, unknown> = {
        ...result,
        summary: null,
        reason: null,
        ...(result.staleTarget !== undefined
          ? { staleTarget: scrubInteractionTarget(result.staleTarget, { redactRefs, refKey }) }
          : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
      delete next.value;
      return next;
    }
    case "ask_user_questions": {
      const next: Record<string, unknown> = {
        ...result,
        ...(result.reason !== undefined ? { reason: null } : {}),
        ...(result.cancellationReason !== undefined ? { cancellationReason: null } : {}),
        ...(result.summaryMarkdown !== undefined ? { summaryMarkdown: null } : {}),
        answers: Array.isArray(result.answers)
          ? result.answers.map((answer) =>
              isPlainRecord(answer)
                ? {
                    ...answer,
                    ...(typeof answer.questionId === "string"
                      ? { questionId: maybeRedactRef("q", answer.questionId) }
                      : {}),
                    ...(Array.isArray(answer.optionIds)
                      ? {
                          optionIds: answer.optionIds.map((optionId) =>
                            typeof optionId === "string" ? maybeRedactRef("opt", optionId) : optionId,
                          ),
                        }
                      : {}),
                    ...(answer.otherText !== undefined ? { otherText: null } : {}),
                  }
                : answer,
            )
          : result.answers,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
      delete next.workLookup;
      return next;
    }
    case "request_item_verdicts": {
      const scrubWholeResult = options.scrubWholeResult ?? true;
      const scrubAllItemVerdictReasons = options.scrubAllItemVerdictReasons ?? scrubWholeResult;
      return {
        ...result,
        ...(scrubWholeResult ? { reason: null } : {}),
        ...(scrubWholeResult && result.staleTarget !== undefined
          ? { staleTarget: scrubInteractionTarget(result.staleTarget, { redactRefs, refKey }) }
          : {}),
        items: Array.isArray(result.items)
          ? result.items.map((item) => {
              if (!isPlainRecord(item)) return item;
              const itemHasDistinctActor =
                typeof item.resolvedByRunId === "string" || typeof item.resolvedByUserId === "string";
              const itemTainted =
                scrubAllItemVerdictReasons
                || (typeof item.resolvedByRunId === "string"
                  && Boolean(options.taintedVerdictRunIds?.has(item.resolvedByRunId)))
                || (scrubWholeResult && !itemHasDistinctActor);
              return {
                ...item,
                ...(typeof item.id === "string" ? { id: maybeRedactRef("item", item.id) } : {}),
                ...(itemTainted ? { reason: null } : {}),
              };
            })
          : result.items,
        ...(scrubWholeResult ? { [RUN_CONTENT_DELETED_MARKER]: deletedAt } : {}),
      };
    }
    case "suggest_tasks":
      return {
        ...result,
        ...(result.reason !== undefined ? { reason: null } : {}),
        ...(result.rejectionReason !== undefined ? { rejectionReason: null } : {}),
        ...(Array.isArray(result.createdTasks)
          ? {
              createdTasks: result.createdTasks.map((task) =>
                isPlainRecord(task)
                  ? {
                      ...task,
                      ...(typeof task.clientKey === "string"
                        ? { clientKey: maybeRedactRef("task", task.clientKey) }
                        : {}),
                      ...(redactRefs && task.title != null ? { title: DELETED_TEXT } : {}),
                    }
                  : task,
              ),
            }
          : {}),
        ...(Array.isArray(result.skippedClientKeys)
          ? {
              skippedClientKeys: result.skippedClientKeys.map((clientKey) =>
                typeof clientKey === "string" ? maybeRedactRef("task", clientKey) : clientKey,
              ),
            }
          : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "request_confirmation":
    case "request_checkbox_confirmation":
      return {
        ...result,
        reason: null,
        ...(result.staleTarget !== undefined
          ? { staleTarget: scrubInteractionTarget(result.staleTarget, { redactRefs, refKey }) }
          : {}),
        ...(Array.isArray(result.selectedOptionIds)
          ? {
              selectedOptionIds: result.selectedOptionIds.map((optionId) =>
                typeof optionId === "string" ? maybeRedactRef("opt", optionId) : optionId,
              ),
            }
          : {}),
        ...(isPlainRecord(result.toolAction)
          ? {
              toolAction: {
                ...result.toolAction,
                resultSummary: null,
                errorMessage: null,
                resultHref: null,
              },
            }
          : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "suggest_routine":
    case "recommend_routine_template":
    case "propose_automation":
      return {
        ...result,
        ...(result.reason !== undefined ? { reason: null } : {}),
        ...(result.routineTitle != null ? { routineTitle: DELETED_TEXT } : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "propose_responsibility_bar":
      return {
        ...result,
        ...(result.reason !== undefined ? { reason: null } : {}),
        ...(result.droppedMetrics !== undefined ? { droppedMetrics: null } : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    case "propose_dashboard_changes":
      return {
        ...result,
        ...(result.reason !== undefined ? { reason: null } : {}),
        ...(result.summary !== undefined ? { summary: null } : {}),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
    default:
      return {
        ...(withoutFreeText(result) as Record<string, unknown>),
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
  }
}

function readRunSessionIds(resultJson: unknown): string[] {
  if (!isPlainRecord(resultJson)) return [];
  return [resultJson.sessionId, resultJson.session_id].flatMap((value) =>
    typeof value === "string" && value ? [value] : [],
  );
}

async function markTaintedContinuationRuns(
  tx: Db,
  scope: { companyId: string; connectionId: string | null; issueId: string | null },
  continuationRunIds: string[],
): Promise<string[]> {
  if (continuationRunIds.length === 0) return [];
  const markerKey = scope.connectionId
    ? TAINTED_CONTINUATION_CONNECTION_IDS_KEY
    : TAINTED_CONTINUATION_ISSUE_DELETION_IDS_KEY;
  const markerValue = scope.connectionId ?? scope.issueId;
  if (!markerValue) return [];
  const rows = await tx
    .select({
      id: heartbeatRuns.id,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      alreadyCleaned: sql<boolean>`coalesce(${heartbeatRuns.resultJson} ? ${RUN_CONTENT_DELETED_MARKER}, false)`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, scope.companyId),
      inArray(heartbeatRuns.id, continuationRunIds),
    ))
    .for("update");
  const newlyMarkedIds: string[] = [];
  for (const row of rows) {
    if (row.alreadyCleaned) continue;
    const snapshot = isPlainRecord(row.contextSnapshot) ? { ...row.contextSnapshot } : {};
    const existing = Array.isArray(snapshot[markerKey])
      ? snapshot[markerKey].filter((entry): entry is string => typeof entry === "string")
      : [];
    if (existing.includes(markerValue)) continue;
    snapshot[markerKey] = [...existing, markerValue];
    await tx
      .update(heartbeatRuns)
      .set({ contextSnapshot: snapshot })
      .where(and(eq(heartbeatRuns.id, row.id), eq(heartbeatRuns.companyId, scope.companyId)));
    newlyMarkedIds.push(row.id);
  }
  return newlyMarkedIds;
}

async function scrubInteractionsForRunBatch(
  tx: Db,
  companyId: string,
  targetRunIds: string[],
  run: { changed: boolean },
  deletedAt: string,
) {
  if (targetRunIds.length === 0) return;
  const targetSet = new Set(targetRunIds);
  const runIdsArray = sql`array[${sql.join(targetRunIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  const interactions = await tx
    .select({
      id: issueThreadInteractions.id,
      issueId: issueThreadInteractions.issueId,
      kind: issueThreadInteractions.kind,
      sourceRunId: issueThreadInteractions.sourceRunId,
      resolvedByRunId: issueThreadInteractions.resolvedByRunId,
      title: issueThreadInteractions.title,
      summary: issueThreadInteractions.summary,
      payload: issueThreadInteractions.payload,
      result: issueThreadInteractions.result,
    })
    .from(issueThreadInteractions)
    .where(and(
      eq(issueThreadInteractions.companyId, companyId),
      sql`${issueThreadInteractions.kind} <> 'connection_intent'`,
      or(
        inArray(issueThreadInteractions.sourceRunId, targetRunIds),
        inArray(issueThreadInteractions.resolvedByRunId, targetRunIds),
        and(
          eq(issueThreadInteractions.kind, "request_item_verdicts"),
          sql`${issueThreadInteractions.result} is not null
            and jsonb_typeof(${issueThreadInteractions.result}->'items') = 'array'
            and exists (
              select 1 from jsonb_array_elements(${issueThreadInteractions.result}->'items') verdict_item
              where verdict_item->>'resolvedByRunId' = any(${runIdsArray})
            )`,
        ),
      ),
    ))
    .for("update");

  const qualityIssueIds = [
    ...new Set(
      interactions
        .filter((row) => row.kind === "request_confirmation" || row.kind === "request_item_verdicts")
        .map((row) => row.issueId),
    ),
  ];
  const qualityKeysByIssueId = new Map<string, Set<string>>();
  if (qualityIssueIds.length > 0) {
    const issueRows = await tx
      .select({ id: issues.id, executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, qualityIssueIds)));
    for (const issueRow of issueRows) {
      let keys = new Set<string>();
      try {
        const requirement = requiredQualityReview(issueRow.executionPolicy);
        if (requirement) {
          keys = new Set(requirement.deliverables.map((deliverable) => deliverable.key));
        }
      } catch {
        keys = new Set<string>();
      }
      qualityKeysByIssueId.set(issueRow.id, keys);
    }
  }

  for (const interaction of interactions) {
    const sourceTainted = Boolean(interaction.sourceRunId && targetSet.has(interaction.sourceRunId));
    const resolverTainted = Boolean(interaction.resolvedByRunId && targetSet.has(interaction.resolvedByRunId));
    const taintedVerdictItemHasReason =
      interaction.kind === "request_item_verdicts"
      && isPlainRecord(interaction.result)
      && Array.isArray(interaction.result.items)
      && interaction.result.items.some(
        (item) =>
          isPlainRecord(item)
          && typeof item.resolvedByRunId === "string"
          && targetSet.has(item.resolvedByRunId)
          && item.reason != null,
      );
    const payloadAlreadyDeleted =
      isPlainRecord(interaction.payload) && typeof interaction.payload[RUN_CONTENT_DELETED_MARKER] === "string";
    const resultAlreadyDeleted =
      interaction.result === null
      || (isPlainRecord(interaction.result) && typeof interaction.result[RUN_CONTENT_DELETED_MARKER] === "string");
    const needsSourceScrub =
      sourceTainted
      && (interaction.title !== null
        || interaction.summary !== null
        || !payloadAlreadyDeleted
        || !resultAlreadyDeleted);
    const needsResolverScrub =
      (resolverTainted && !resultAlreadyDeleted) || taintedVerdictItemHasReason;
    if (!needsSourceScrub && !needsResolverScrub) continue;

    const allowedQualityReviewKeys = qualityKeysByIssueId.get(interaction.issueId) ?? new Set<string>();
    const redactRefs = sourceTainted && !payloadAlreadyDeleted;
    const refKey = randomBytes(16);
    const shouldScrubResult =
      interaction.result !== null && (needsSourceScrub || needsResolverScrub);

    await tx
      .update(issueThreadInteractions)
      .set({
        ...(sourceTainted ? { title: null, summary: null } : {}),
        ...(sourceTainted && !payloadAlreadyDeleted && isPlainRecord(interaction.payload)
          ? {
              payload: scrubInteractionPayload(
                interaction.kind,
                interaction.payload,
                deletedAt,
                { allowedQualityReviewKeys, refKey },
              ) as unknown as typeof issueThreadInteractions.$inferInsert["payload"],
            }
          : {}),
        ...(shouldScrubResult
          ? {
              result: scrubInteractionResult(
                interaction.kind,
                interaction.result,
                deletedAt,
                {
                  redactRefs,
                  refKey,
                  scrubWholeResult: sourceTainted || resolverTainted,
                  scrubAllItemVerdictReasons: sourceTainted,
                  taintedVerdictRunIds: targetSet,
                },
              ) as unknown as typeof issueThreadInteractions.$inferInsert["result"],
            }
          : {}),
      })
      .where(and(
        eq(issueThreadInteractions.id, interaction.id),
        eq(issueThreadInteractions.companyId, companyId),
      ));
    run.changed = true;
  }
}

export async function forgetRunInteractions(
  tx: Db,
  scope: { companyId: string; connectionId: string | null; issueId: string | null },
  run: { id: string; changed: boolean },
  row: {
    agentId: string;
    createdAt: Date;
    sessionIdBefore: string | null;
    sessionIdAfter: string | null;
    resultJson: unknown;
  },
  deletedAt: string,
): Promise<{ unsettledContinuationCount: number; newlyMarkedSettledRunIds: string[] }> {
  await scrubInteractionsForRunBatch(tx, scope.companyId, [run.id], run, deletedAt);

  const taskSessions = await tx
    .select({
      displayId: agentTaskSessions.sessionDisplayId,
      paramSessionId: sql<string | null>`${agentTaskSessions.sessionParamsJson}->>'sessionId'`,
    })
    .from(agentTaskSessions)
    .where(and(
      eq(agentTaskSessions.companyId, scope.companyId),
      eq(agentTaskSessions.agentId, row.agentId),
      eq(agentTaskSessions.lastRunId, run.id),
    ));
  const runtimeSessions = await tx
    .select({ sessionId: agentRuntimeState.sessionId })
    .from(agentRuntimeState)
    .where(and(
      eq(agentRuntimeState.companyId, scope.companyId),
      eq(agentRuntimeState.agentId, row.agentId),
      eq(agentRuntimeState.lastRunId, run.id),
    ));

  const sessionIds = [
    ...new Set(
      [
        row.sessionIdBefore,
        row.sessionIdAfter,
        ...readRunSessionIds(row.resultJson),
        ...taskSessions.flatMap((entry) => [entry.displayId, entry.paramSessionId]),
        ...runtimeSessions.map((entry) => entry.sessionId),
      ].flatMap((id) => (typeof id === "string" && id ? [id] : [])),
    ),
  ];
  if (sessionIds.length === 0) {
    return { unsettledContinuationCount: 0, newlyMarkedSettledRunIds: [] };
  }

  const ids = sql`array[${sql.join(sessionIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
  let cursor: string | null = null;
  let unsettledContinuationCount = 0;
  const newlyMarkedSettledRunIds: string[] = [];

  for (;;) {
    const page = await tx
      .select({
        id: heartbeatRuns.id,
        settled: sql<boolean>`${settledRunSql(sql`${heartbeatRuns.id}`)}`,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, scope.companyId),
        eq(heartbeatRuns.agentId, row.agentId),
        sql`${heartbeatRuns.createdAt} >= ${row.createdAt.toISOString()}::timestamptz`,
        cursor ? gt(heartbeatRuns.id, cursor) : undefined,
        sql`(${heartbeatRuns.sessionIdBefore} = any(${ids}) or ${heartbeatRuns.sessionIdAfter} = any(${ids})
          or ${heartbeatRuns.resultJson}->>'sessionId' = any(${ids}) or ${heartbeatRuns.resultJson}->>'session_id' = any(${ids}))`,
      ))
      .orderBy(asc(heartbeatRuns.id))
      .limit(CONTINUATION_BATCH_SIZE);
    if (page.length === 0) break;

    const settledIds = page.filter((entry) => entry.settled && entry.id !== run.id).map((entry) => entry.id);
    const unsettledIds = page.filter((entry) => !entry.settled && entry.id !== run.id).map((entry) => entry.id);

    if (settledIds.length > 0) {
      await scrubInteractionsForRunBatch(tx, scope.companyId, settledIds, run, deletedAt);
      const markedSettled = await markTaintedContinuationRuns(tx, scope, settledIds);
      newlyMarkedSettledRunIds.push(...markedSettled);
    }
    if (unsettledIds.length > 0) {
      await markTaintedContinuationRuns(tx, scope, unsettledIds);
      unsettledContinuationCount += unsettledIds.length;
    }

    cursor = page[page.length - 1]!.id;
    if (page.length < CONTINUATION_BATCH_SIZE) break;
  }

  return { unsettledContinuationCount, newlyMarkedSettledRunIds };
}
