import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import { agentRuntimeState, agentTaskSessions, heartbeatRuns, issueThreadInteractions, type Db } from "@paperclipai/db";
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
      ))`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function redactedRef(prefix: string, raw: string): string {
  const alreadyRedacted = new RegExp(`^${prefix}-[0-9a-f]{12}$`);
  if (alreadyRedacted.test(raw)) return raw;
  const digest = createHash("sha256").update(`${prefix}:${raw}`, "utf8").digest("hex").slice(0, 12);
  return `${prefix}-${digest}`;
}

function scrubQualityReviewBinding(value: unknown): unknown {
  if (!isPlainRecord(value)) return value;
  return {
    ...(typeof value.key === "string" ? { key: redactedRef("qr", value.key) } : {}),
    ...(typeof value.requirementHash === "string" ? { requirementHash: value.requirementHash } : {}),
  };
}

function scrubInteractionTarget(target: unknown): unknown {
  if (!isPlainRecord(target)) return target;
  return {
    ...target,
    ...(target.type === "custom" && typeof target.key === "string"
      ? { key: redactedRef("target", target.key) }
      : {}),
    ...(target.type === "custom" && typeof target.revisionId === "string"
      ? { revisionId: redactedRef("rev", target.revisionId) }
      : {}),
    ...(target.label != null ? { label: DELETED_TEXT } : {}),
    ...(typeof target.href === "string" && /^https?:\/\//i.test(target.href) ? { href: null } : {}),
  };
}

function scrubRequiredQualityReview(value: unknown): unknown {
  if (!isPlainRecord(value) || !Array.isArray(value.deliverables)) return value;
  return {
    version: value.version,
    deliverables: value.deliverables.map((deliverable) =>
      isPlainRecord(deliverable)
        ? {
            key: typeof deliverable.key === "string" ? redactedRef("item", deliverable.key) : deliverable.key,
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
): Record<string, unknown> {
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
        ...(payload.target !== undefined ? { target: scrubInteractionTarget(payload.target) } : {}),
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
                    ...(typeof question.id === "string" ? { id: redactedRef("q", question.id) } : {}),
                    prompt: DELETED_TEXT,
                    ...(question.helpText !== undefined ? { helpText: null } : {}),
                    options: Array.isArray(question.options)
                      ? question.options.map((option) =>
                          isPlainRecord(option)
                            ? {
                                ...option,
                                ...(typeof option.id === "string" ? { id: redactedRef("opt", option.id) } : {}),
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
              ...(typeof question.id === "string" ? { id: redactedRef("q", question.id) } : {}),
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
                  ...(typeof option.id === "string" ? { id: redactedRef("opt", option.id) } : {}),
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
        ...(payload.target !== undefined ? { target: scrubInteractionTarget(payload.target) } : {}),
        items: Array.isArray(payload.items)
          ? payload.items.map((item) =>
              isPlainRecord(item)
                ? {
                    ...item,
                    ...(typeof item.id === "string" ? { id: redactedRef("item", item.id) } : {}),
                    ...(item.qualityReview !== undefined
                      ? { qualityReview: scrubQualityReviewBinding(item.qualityReview) }
                      : {}),
                    label: DELETED_TEXT,
                    description: null,
                    previewMarkdown: null,
                    ...(typeof item.href === "string" && /^https?:\/\//i.test(item.href) ? { href: null } : {}),
                    ...(item.target !== undefined ? { target: scrubInteractionTarget(item.target) } : {}),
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
                      ? { clientKey: redactedRef("task", task.clientKey) }
                      : {}),
                    ...(typeof task.parentClientKey === "string"
                      ? { parentClientKey: redactedRef("task", task.parentClientKey) }
                      : {}),
                    title: DELETED_TEXT,
                    ...(task.description !== undefined ? { description: null } : {}),
                    ...(task.initialPlan !== undefined ? { initialPlan: null } : {}),
                    ...(task.requiredQualityReview !== undefined
                      ? { requiredQualityReview: scrubRequiredQualityReview(task.requiredQualityReview) }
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
          ? { qualityReview: scrubQualityReviewBinding(payload.qualityReview) }
          : {}),
        prompt: DELETED_TEXT,
        detailsMarkdown: null,
        acceptLabel: null,
        rejectLabel: null,
        rejectReasonLabel: null,
        declineReasonPlaceholder: null,
        ...(payload.target !== undefined ? { target: scrubInteractionTarget(payload.target) } : {}),
        ...(Array.isArray(payload.options)
          ? {
              options: payload.options.map((option) =>
                isPlainRecord(option)
                  ? {
                      ...option,
                      ...(typeof option.id === "string" ? { id: redactedRef("opt", option.id) } : {}),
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
                typeof optionId === "string" ? redactedRef("opt", optionId) : optionId,
              ),
            }
          : {}),
        ...(isPlainRecord(nextToolAction) ? { toolAction: nextToolAction } : {}),
        ...(isPlainRecord(payload.secretProposal)
          ? {
              secretProposal: {
                ...payload.secretProposal,
                sourceSecretLabel: DELETED_TEXT,
                configPath: "redacted",
                targetAgentName: DELETED_TEXT,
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
                        ? redactedRef("area", change.groupRef)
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
): Record<string, unknown> | null {
  if (!isPlainRecord(result)) return null;
  switch (kind) {
    case "request_decision_view": {
      const next: Record<string, unknown> = {
        ...result,
        summary: null,
        reason: null,
        ...(result.staleTarget !== undefined ? { staleTarget: scrubInteractionTarget(result.staleTarget) } : {}),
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
                      ? { questionId: redactedRef("q", answer.questionId) }
                      : {}),
                    ...(Array.isArray(answer.optionIds)
                      ? {
                          optionIds: answer.optionIds.map((optionId) =>
                            typeof optionId === "string" ? redactedRef("opt", optionId) : optionId,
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
    case "request_item_verdicts":
      return {
        ...result,
        reason: null,
        ...(result.staleTarget !== undefined ? { staleTarget: scrubInteractionTarget(result.staleTarget) } : {}),
        items: Array.isArray(result.items)
          ? result.items.map((item) =>
              isPlainRecord(item)
                ? {
                    ...item,
                    ...(typeof item.id === "string" ? { id: redactedRef("item", item.id) } : {}),
                    reason: null,
                  }
                : item,
            )
          : result.items,
        [RUN_CONTENT_DELETED_MARKER]: deletedAt,
      };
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
                        ? { clientKey: redactedRef("task", task.clientKey) }
                        : {}),
                      ...(task.title != null ? { title: DELETED_TEXT } : {}),
                    }
                  : task,
              ),
            }
          : {}),
        ...(Array.isArray(result.skippedClientKeys)
          ? {
              skippedClientKeys: result.skippedClientKeys.map((clientKey) =>
                typeof clientKey === "string" ? redactedRef("task", clientKey) : clientKey,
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
        ...(result.staleTarget !== undefined ? { staleTarget: scrubInteractionTarget(result.staleTarget) } : {}),
        ...(Array.isArray(result.selectedOptionIds)
          ? {
              selectedOptionIds: result.selectedOptionIds.map((optionId) =>
                typeof optionId === "string" ? redactedRef("opt", optionId) : optionId,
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
  const interactions = await tx
    .select({
      id: issueThreadInteractions.id,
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
      ),
    ))
    .for("update");
  for (const interaction of interactions) {
    const sourceTainted = Boolean(interaction.sourceRunId && targetSet.has(interaction.sourceRunId));
    const resolverTainted = Boolean(interaction.resolvedByRunId && targetSet.has(interaction.resolvedByRunId));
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
    const needsResolverScrub = resolverTainted && !resultAlreadyDeleted;
    if (!needsSourceScrub && !needsResolverScrub) continue;

    await tx
      .update(issueThreadInteractions)
      .set({
        ...(sourceTainted ? { title: null, summary: null } : {}),
        ...(sourceTainted && isPlainRecord(interaction.payload)
          ? {
              payload: scrubInteractionPayload(
                interaction.kind,
                interaction.payload,
                deletedAt,
              ) as unknown as typeof issueThreadInteractions.$inferInsert["payload"],
            }
          : {}),
        ...((sourceTainted || resolverTainted) && interaction.result !== null
          ? {
              result: scrubInteractionResult(
                interaction.kind,
                interaction.result,
                deletedAt,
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
