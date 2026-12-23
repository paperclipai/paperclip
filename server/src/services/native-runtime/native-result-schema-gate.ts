import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  parseSchemaRef,
  validateAgainstJsonSchema,
  type ParsedSchemaRef,
  type SchemaBlock,
} from "@paperclipai/shared";
import { getCompanySchema } from "../headless-schemas.js";
import {
  evaluateSchemaBlockCandidateTrust,
  resolveActorSourceTrustForIssue,
} from "../source-trust.js";
import {
  isPlainRecord,
  MAX_SCHEMA_FENCE_BODY_CHARS,
  scanFencedSchemaBlocks,
} from "./native-schema-fences.js";

type CandidatePayloadOutcome =
  | { kind: "valid"; block: SchemaBlock }
  | { kind: "invalid"; errors: string[] };

function evaluateStructuredBlocksForRef(
  blocks: SchemaBlock[] | null | undefined,
  parsedRef: ParsedSchemaRef,
  jsonSchema: Record<string, unknown>,
): CandidatePayloadOutcome | null {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  let firstInvalid: string[] | null = null;
  for (const block of blocks) {
    if (
      !block ||
      block.schema !== parsedRef.name ||
      block.version !== parsedRef.version
    ) {
      continue;
    }
    const validation = validateAgainstJsonSchema(jsonSchema, block.data);
    if (validation.valid) return { kind: "valid", block };
    firstInvalid ??= validation.errors;
  }
  return firstInvalid ? { kind: "invalid", errors: firstInvalid } : null;
}

function evaluateFencedMarkdownForRef(
  markdown: string | null | undefined,
  parsedRef: ParsedSchemaRef,
  jsonSchema: Record<string, unknown>,
): CandidatePayloadOutcome | null {
  if (typeof markdown !== "string" || markdown.length === 0) return null;
  const scanned = scanFencedSchemaBlocks(markdown);
  let firstInvalid: string[] | null = null;
  for (const fence of scanned) {
    let fenceRef: ParsedSchemaRef;
    try {
      fenceRef = parseSchemaRef(fence.rawSchemaRef);
    } catch {
      continue;
    }
    if (fenceRef.ref !== parsedRef.ref) continue;
    if (fence.oversized) {
      firstInvalid ??= [
        `fenced block exceeds maximum size of ${MAX_SCHEMA_FENCE_BODY_CHARS} characters`,
      ];
      continue;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fence.rawJson);
    } catch (err) {
      firstInvalid ??= [
        `invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
      ];
      continue;
    }
    if (!isPlainRecord(parsedJson)) {
      firstInvalid ??= ["expected a JSON object payload"];
      continue;
    }
    const validation = validateAgainstJsonSchema(jsonSchema, parsedJson);
    if (validation.valid) {
      return {
        kind: "valid",
        block: {
          schema: fenceRef.name,
          version: fenceRef.version,
          data: parsedJson,
        },
      };
    }
    firstInvalid ??= validation.errors;
  }
  return firstInvalid ? { kind: "invalid", errors: firstInvalid } : null;
}

export async function assertNativeResultSchemaSatisfied<E extends Error>(
  db: Db,
  binding: {
    companyId: string;
    issueId: string;
    runId: string;
    lockSources?: boolean;
  },
  result: unknown,
  createError: (message: string) => E,
): Promise<SchemaBlock | null> {
  const [issueRow] = await db
    .select({
      resultSchemaRef: issues.resultSchemaRef,
      schemaBlocks: issues.schemaBlocks,
      description: issues.description,
      conversationAgentId: issues.conversationAgentId,
      projectId: issues.projectId,
      executionPolicy: issues.executionPolicy,
      sourceTrust: issues.sourceTrust,
    })
    .from(issues)
    .where(and(eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId)))
    .limit(1);

  if (!issueRow?.resultSchemaRef || issueRow.conversationAgentId) return null;

  let parsedRef: ParsedSchemaRef;
  try {
    parsedRef = parseSchemaRef(issueRow.resultSchemaRef);
  } catch {
    throw createError(
      `Task specifies an invalid resultSchemaRef '${issueRow.resultSchemaRef}'. Update resultSchemaRef to <name>@<version> before completing.`,
    );
  }

  let schemaJson: Record<string, unknown>;
  try {
    const schemaView = await getCompanySchema(db, binding.companyId, parsedRef.ref);
    schemaJson = schemaView.jsonSchema;
  } catch {
    throw createError(
      `Task requires result schema '${parsedRef.ref}', which is not registered in this company. Register '${parsedRef.ref}' before completing this task.`,
    );
  }

  const [runRow] = await db
    .select({
      agentId: heartbeatRuns.agentId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId)))
    .limit(1);
  const continuation = isPlainRecord(runRow?.contextSnapshot)
    ? runRow.contextSnapshot.executionContinuation
    : null;
  const continuationTrigger = isPlainRecord(continuation) ? continuation.trigger : null;
  const continuationSourceRunId =
    isPlainRecord(continuationTrigger) && typeof continuationTrigger.sourceRunId === "string"
      ? continuationTrigger.sourceRunId
      : null;
  const readerSourceTrust = runRow?.agentId
    ? await resolveActorSourceTrustForIssue({
        db,
        issue: {
          id: binding.issueId,
          companyId: binding.companyId,
          projectId: issueRow.projectId,
          executionPolicy: issueRow.executionPolicy,
        },
        actor: {
          actorType: "agent",
          actorId: runRow.agentId,
          agentId: runRow.agentId,
          runId: binding.runId,
        },
      })
    : null;
  const invalidHolder: { errors: string[] | null; untrustedOrPriorSkipped: boolean } = {
    errors: null,
    untrustedOrPriorSkipped: false,
  };
  const recordOutcome = (outcome: CandidatePayloadOutcome | null): SchemaBlock | null => {
    if (!outcome) return null;
    if (outcome.kind === "valid") return outcome.block;
    invalidHolder.errors ??= outcome.errors;
    return null;
  };

  // 1. Run's final completion summary text (when checked before final comment insertion).
  const resultSummary =
    isPlainRecord(result) && typeof result.summary === "string"
      ? result.summary
      : null;
  const matchedSummary = recordOutcome(
    evaluateFencedMarkdownForRef(resultSummary, parsedRef, schemaJson),
  );
  if (matchedSummary) {
    const summaryTrust = evaluateSchemaBlockCandidateTrust({
      sourceTrust: readerSourceTrust,
      authoredInCurrentRequest: true,
      actorSourceTrust: readerSourceTrust,
    });
    return summaryTrust.materializable ? matchedSummary : null;
  }

  // 2. Non-deleted comments produced by this run (or bound continuation run / promoted trust).
  const commentQuery = db
    .select({
      body: issueComments.body,
      schemaBlocks: issueComments.schemaBlocks,
      sourceTrust: issueComments.sourceTrust,
      authorAgentId: issueComments.authorAgentId,
      createdByRunId: issueComments.createdByRunId,
    })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, binding.companyId),
        eq(issueComments.issueId, binding.issueId),
        isNull(issueComments.deletedAt),
      ),
    )
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id));
  const comments = await (binding.lockSources
    ? commentQuery.for("share", { of: [issueComments], noWait: true })
    : commentQuery);

  for (const comment of comments) {
    const producedByBoundContinuation =
      Boolean(continuationSourceRunId) &&
      comment.createdByRunId === continuationSourceRunId &&
      Boolean(runRow?.agentId) &&
      comment.authorAgentId === runRow?.agentId;
    const ownedOrPromoted =
      comment.createdByRunId === binding.runId ||
      producedByBoundContinuation ||
      comment.sourceTrust?.disposition === "promoted";
    const commentTrust = evaluateSchemaBlockCandidateTrust({
      sourceTrust: comment.sourceTrust,
      authoredInCurrentRequest: false,
      actorSourceTrust: readerSourceTrust,
    });
    if (!commentTrust.readable || !ownedOrPromoted) {
      if (
        evaluateStructuredBlocksForRef(comment.schemaBlocks, parsedRef, schemaJson)?.kind === "valid" ||
        evaluateFencedMarkdownForRef(comment.body, parsedRef, schemaJson)?.kind === "valid"
      ) {
        invalidHolder.untrustedOrPriorSkipped = true;
      }
      continue;
    }
    const matchedCommentBlocks = recordOutcome(
      evaluateStructuredBlocksForRef(comment.schemaBlocks, parsedRef, schemaJson),
    );
    if (matchedCommentBlocks) {
      return commentTrust.materializable ? matchedCommentBlocks : null;
    }
    const matchedCommentFence = recordOutcome(
      evaluateFencedMarkdownForRef(comment.body, parsedRef, schemaJson),
    );
    if (matchedCommentFence) {
      return commentTrust.materializable ? matchedCommentFence : null;
    }
  }

  // 3. Task-level schemaBlocks or description ONLY when explicitly written by this run (or promoted),
  //    never from requester-seeded prompt examples or pre-existing task fields.
  const [runFieldEdits] = await db
    .select({
      updatedSchemaBlocks: sql<boolean>`coalesce(bool_or(jsonb_typeof(${activityLog.details}) = 'object' and jsonb_typeof(${activityLog.details}->'changes') = 'object' and (${activityLog.details}->'changes' ? 'schemaBlocks')), false)`,
      updatedDescription: sql<boolean>`coalesce(bool_or(jsonb_typeof(${activityLog.details}) = 'object' and jsonb_typeof(${activityLog.details}->'changes') = 'object' and (${activityLog.details}->'changes' ? 'description')), false)`,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, binding.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, binding.issueId),
        eq(activityLog.action, "issue.updated"),
        eq(activityLog.runId, binding.runId),
      ),
    );
  const runUpdatedSchemaBlocks = Boolean(runFieldEdits?.updatedSchemaBlocks);
  const runUpdatedDescription = Boolean(runFieldEdits?.updatedDescription);
  const issuePromoted = issueRow.sourceTrust?.disposition === "promoted";
  const issueTrust = evaluateSchemaBlockCandidateTrust({
    sourceTrust: issueRow.sourceTrust,
    authoredInCurrentRequest: false,
    actorSourceTrust: readerSourceTrust,
  });
  if (!issueTrust.readable) {
    if (
      evaluateStructuredBlocksForRef(issueRow.schemaBlocks, parsedRef, schemaJson)?.kind === "valid" ||
      evaluateFencedMarkdownForRef(issueRow.description, parsedRef, schemaJson)?.kind === "valid"
    ) {
      invalidHolder.untrustedOrPriorSkipped = true;
    }
  } else {
    const matchedIssueBlocks =
      runUpdatedSchemaBlocks || issuePromoted
        ? recordOutcome(
            evaluateStructuredBlocksForRef(issueRow.schemaBlocks, parsedRef, schemaJson),
          )
        : null;
    if (matchedIssueBlocks) {
      return issueTrust.materializable ? matchedIssueBlocks : null;
    }
    const matchedIssueDescription =
      runUpdatedDescription || issuePromoted
        ? recordOutcome(
            evaluateFencedMarkdownForRef(issueRow.description, parsedRef, schemaJson),
          )
        : null;
    if (matchedIssueDescription) {
      return issueTrust.materializable ? matchedIssueDescription : null;
    }
  }

  // 4. Completed final assistant messages on this run (when evaluated before finalizer persists reply comment).
  const eventQuery = db
    .select({ payload: heartbeatRunEvents.payload })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.companyId, binding.companyId),
        eq(heartbeatRunEvents.runId, binding.runId),
        eq(heartbeatRunEvents.eventType, "item.completed"),
        sql`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,kind}' = 'agentMessage'`,
      ),
    )
    .orderBy(desc(heartbeatRunEvents.seq))
    .limit(50);
  const messageEvents = await (binding.lockSources
    ? eventQuery.for("share", { of: [heartbeatRunEvents], noWait: true })
    : eventQuery);
  const eventTrust = evaluateSchemaBlockCandidateTrust({
    sourceTrust: readerSourceTrust,
    authoredInCurrentRequest: true,
    actorSourceTrust: readerSourceTrust,
  });
  for (const row of messageEvents) {
    const payload = isPlainRecord(row.payload) ? row.payload : null;
    const prpEvent = payload && isPlainRecord(payload.prpEvent) ? payload.prpEvent : null;
    const inner = prpEvent && isPlainRecord(prpEvent.payload) ? prpEvent.payload : null;
    const text = inner && typeof inner.text === "string" ? inner.text : null;
    const matchedEventBlock = recordOutcome(
      evaluateFencedMarkdownForRef(text, parsedRef, schemaJson),
    );
    if (matchedEventBlock) {
      return eventTrust.materializable ? matchedEventBlock : null;
    }
  }

  if (invalidHolder.errors) {
    throw createError(
      `Task requires a valid structured result matching schema '${parsedRef.ref}', but validation failed: ${invalidHolder.errors.join("; ")}. Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
    );
  }

  if (invalidHolder.untrustedOrPriorSkipped) {
    throw createError(
      `Task requires a valid structured result matching schema '${parsedRef.ref}' produced by this run (untrusted, quarantined, or prior-run blocks cannot satisfy completion unless promoted). Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
    );
  }

  throw createError(
    `Task requires a valid structured result matching schema '${parsedRef.ref}', but no matching block was found. Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
  );
}
