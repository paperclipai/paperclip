import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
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
  isLowTrustQuarantined,
  resolveActorSourceTrustForIssue,
} from "../source-trust.js";
import {
  isPlainRecord,
  MAX_SCHEMA_FENCE_BODY_CHARS,
  scanFencedSchemaBlocks,
} from "./native-schema-fences.js";

type CandidatePayloadOutcome =
  | { kind: "valid" }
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
    if (validation.valid) return { kind: "valid" };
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
    if (validation.valid) return { kind: "valid" };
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
): Promise<void> {
  const [issueRow] = await db
    .select({
      resultSchemaRef: issues.resultSchemaRef,
      schemaBlocks: issues.schemaBlocks,
      description: issues.description,
      conversationAgentId: issues.conversationAgentId,
      projectId: issues.projectId,
      executionPolicy: issues.executionPolicy,
      sourceTrust: issues.sourceTrust,
      startedAt: issues.startedAt,
      createdAt: issues.createdAt,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(and(eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId)))
    .limit(1);

  if (!issueRow?.resultSchemaRef || issueRow.conversationAgentId) return;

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
    .select({ agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId)))
    .limit(1);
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
  const hideQuarantined = !isLowTrustQuarantined(readerSourceTrust);

  const invalidHolder: { errors: string[] | null; quarantinedSkipped: boolean } = {
    errors: null,
    quarantinedSkipped: false,
  };
  const recordOutcome = (outcome: CandidatePayloadOutcome | null): boolean => {
    if (!outcome) return false;
    if (outcome.kind === "valid") return true;
    invalidHolder.errors ??= outcome.errors;
    return false;
  };

  // 1. Run's final completion summary text (when checked before final comment insertion).
  const resultSummary =
    isPlainRecord(result) && typeof result.summary === "string"
      ? result.summary
      : null;
  if (recordOutcome(evaluateFencedMarkdownForRef(resultSummary, parsedRef, schemaJson))) {
    return;
  }

  // 2. Non-deleted comments on the task (newest first so corrected blocks take precedence).
  const commentQuery = db
    .select({
      body: issueComments.body,
      schemaBlocks: issueComments.schemaBlocks,
      sourceTrust: issueComments.sourceTrust,
      authorAgentId: issueComments.authorAgentId,
      createdByRunId: issueComments.createdByRunId,
      createdAt: issueComments.createdAt,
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
    const inCurrentAttempt =
      !issueRow.startedAt || comment.createdAt >= issueRow.startedAt;
    const ownedOrPromoted =
      comment.createdByRunId === binding.runId ||
      (Boolean(runRow?.agentId) &&
        comment.authorAgentId === runRow?.agentId &&
        Boolean(comment.createdByRunId) &&
        inCurrentAttempt) ||
      comment.sourceTrust?.disposition === "promoted";
    if ((hideQuarantined && isLowTrustQuarantined(comment.sourceTrust)) || !ownedOrPromoted) {
      if (
        evaluateStructuredBlocksForRef(comment.schemaBlocks, parsedRef, schemaJson)?.kind === "valid" ||
        evaluateFencedMarkdownForRef(comment.body, parsedRef, schemaJson)?.kind === "valid"
      ) {
        invalidHolder.quarantinedSkipped = true;
      }
      continue;
    }
    if (
      recordOutcome(
        evaluateStructuredBlocksForRef(comment.schemaBlocks, parsedRef, schemaJson),
      )
    ) {
      return;
    }
    if (recordOutcome(evaluateFencedMarkdownForRef(comment.body, parsedRef, schemaJson))) {
      return;
    }
  }

  // 3. Task's own structured schemaBlocks, or description only when modified after creation or promoted.
  const modifiedAfterCreation = Boolean(
    issueRow.createdAt &&
      issueRow.updatedAt &&
      issueRow.updatedAt.getTime() > issueRow.createdAt.getTime(),
  );
  const descriptionEligible =
    modifiedAfterCreation || issueRow.sourceTrust?.disposition === "promoted";
  if (hideQuarantined && isLowTrustQuarantined(issueRow.sourceTrust)) {
    if (
      evaluateStructuredBlocksForRef(issueRow.schemaBlocks, parsedRef, schemaJson)?.kind === "valid" ||
      evaluateFencedMarkdownForRef(issueRow.description, parsedRef, schemaJson)?.kind === "valid"
    ) {
      invalidHolder.quarantinedSkipped = true;
    }
  } else {
    if (
      recordOutcome(
        evaluateStructuredBlocksForRef(issueRow.schemaBlocks, parsedRef, schemaJson),
      )
    ) {
      return;
    }
    if (
      descriptionEligible &&
      recordOutcome(
        evaluateFencedMarkdownForRef(issueRow.description, parsedRef, schemaJson),
      )
    ) {
      return;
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
  for (const row of messageEvents) {
    const payload = isPlainRecord(row.payload) ? row.payload : null;
    const prpEvent = payload && isPlainRecord(payload.prpEvent) ? payload.prpEvent : null;
    const inner = prpEvent && isPlainRecord(prpEvent.payload) ? prpEvent.payload : null;
    const text = inner && typeof inner.text === "string" ? inner.text : null;
    if (recordOutcome(evaluateFencedMarkdownForRef(text, parsedRef, schemaJson))) {
      return;
    }
  }

  if (invalidHolder.errors) {
    throw createError(
      `Task requires a valid structured result matching schema '${parsedRef.ref}', but validation failed: ${invalidHolder.errors.join("; ")}. Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
    );
  }

  if (invalidHolder.quarantinedSkipped) {
    throw createError(
      `Task requires a valid structured result matching schema '${parsedRef.ref}', and quarantined low-trust output cannot satisfy completion until promoted. Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
    );
  }

  throw createError(
    `Task requires a valid structured result matching schema '${parsedRef.ref}', but no matching block was found. Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
  );
}
