import type { Request } from "express";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { channels, issueComments } from "@paperclipai/db";
import {
  canonicalizeJsonSchema,
  isUuidLike,
  MAX_ISSUE_KV_LABELS,
  MAX_ISSUE_SCHEMA_BLOCKS,
  parseLabelFilterExpr,
  parseSchemaRef,
  validateAgainstJsonSchema,
  type LabelFilterExpr,
  type SchemaBlock,
  type SourceTrustMetadata,
} from "@paperclipai/shared";
import { badRequest, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import type { ActivityPublication } from "./activity-log.js";
import {
  assertChannelPathWritePreconditions,
  ensureChannel,
  normalizeChannelPathOrThrow,
  validateWritableKvLabelsOrThrow,
} from "./headless-channels.js";
import {
  assertChannelAccess,
  channelSubtreeCondition,
  findInaccessibleChannelIds,
  resolveHeadlessActor,
  type DbOrTx,
} from "./headless-common.js";
import {
  assertSchemaExists,
  getCompanySchema,
  validateSchemaBlocks,
} from "./headless-schemas.js";
import { dedupeSchemaBlocks, scanSchemaFences } from "./schema-fence-scanner.js";
import {
  evaluateSchemaBlockCandidateTrust,
  isLowTrustQuarantined,
  resolveActorSourceTrustForIssue,
  selectMaterializableResultBlock,
  type SourceTrustActor,
} from "./source-trust.js";

const MAX_KV_LABEL_FILTER_EXPRESSIONS = 16;

export function assertAgentCannotModifyExistingResultSchemaRef(
  existingResultSchemaRef: string | null | undefined,
  nextResultSchemaRef: string | null | undefined,
): void {
  if (
    existingResultSchemaRef != null &&
    nextResultSchemaRef !== undefined &&
    nextResultSchemaRef !== existingResultSchemaRef
  ) {
    throw forbidden(
      "Only board users can clear or change an existing resultSchemaRef",
      { code: "result_schema_ref_immutable_for_agent" },
    );
  }
}

export function validateIssueKvLabelsOrThrow(
  rawLabels: Record<string, unknown>,
): Record<string, string> {
  const validated = validateWritableKvLabelsOrThrow(rawLabels);
  if (Object.keys(validated).length > MAX_ISSUE_KV_LABELS) {
    throw badRequest(`kvLabels may contain at most ${MAX_ISSUE_KV_LABELS} entries`, {
      error: "validation_error",
      code: "validation_error",
    });
  }
  return validated;
}

export interface PreparedCanonicalChannelWrite {
  existingChannel: typeof channels.$inferSelect | null;
  materialize: (opts?: {
    publications?: ActivityPublication[];
  }) => Promise<typeof channels.$inferSelect>;
}

export async function prepareCanonicalChannelForWrite(
  dbOrTx: DbOrTx,
  req: Request,
  companyId: string,
  rawChannel: string,
): Promise<PreparedCanonicalChannelWrite> {
  const headlessActor = await resolveHeadlessActor(dbOrTx as Db, req, companyId, {
    requiredAction: "write",
  });
  const trimmed = rawChannel.trim();

  if (isUuidLike(trimmed)) {
    const channelId = trimmed.toLowerCase();
    const [existing] = await dbOrTx
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.companyId, companyId),
          isNull(channels.archivedAt),
        ),
      )
      .limit(1);
    if (!existing) {
      throw notFound(`Channel '${trimmed}' not found`);
    }
    await assertChannelAccess(dbOrTx, existing, headlessActor);
    return {
      existingChannel: existing,
      materialize: async () => existing,
    };
  }

  const { normalizedPath, existingChannel } =
    await assertChannelPathWritePreconditions(
      dbOrTx,
      companyId,
      headlessActor,
      trimmed,
    );
  if (existingChannel) {
    return {
      existingChannel,
      materialize: async () => existingChannel,
    };
  }

  return {
    existingChannel: null,
    materialize: (opts = {}) =>
      ensureChannel(
        dbOrTx,
        companyId,
        headlessActor,
        { path: normalizedPath },
        { allowUpdateExisting: false, publications: opts.publications },
      ),
  };
}

export async function resolveCanonicalChannelForWrite(
  dbOrTx: DbOrTx,
  req: Request,
  companyId: string,
  rawChannel: string,
  opts: { publications?: ActivityPublication[] } = {},
): Promise<typeof channels.$inferSelect> {
  const prepared = await prepareCanonicalChannelForWrite(
    dbOrTx,
    req,
    companyId,
    rawChannel,
  );
  return prepared.materialize(opts);
}

export async function resolveCanonicalChannelListFilter(
  db: Db,
  req: Request,
  companyId: string,
  rawChannelQuery: unknown,
): Promise<string[]> {
  if (typeof rawChannelQuery !== "string" || !rawChannelQuery.trim()) {
    throw badRequest("channel must be a non-empty channel UUID or path", {
      error: "invalid_channel_path",
      code: "invalid_channel_path",
    });
  }

  const headlessActor = await resolveHeadlessActor(db, req, companyId, {
    requiredAction: "read",
  });
  const trimmed = rawChannelQuery.trim();

  if (isUuidLike(trimmed)) {
    const channelId = trimmed.toLowerCase();
    const [ch] = await db
      .select({
        id: channels.id,
        companyId: channels.companyId,
        path: channels.path,
        visibility: channels.visibility,
        createdByUserId: channels.createdByUserId,
        createdByAgentId: channels.createdByAgentId,
      })
      .from(channels)
      .where(
        and(
          eq(channels.companyId, companyId),
          eq(channels.id, channelId),
          isNull(channels.archivedAt),
        ),
      )
      .limit(1);
    if (!ch) return [];
    const inaccessible = await findInaccessibleChannelIds(db, companyId, headlessActor, [ch]);
    return inaccessible.length > 0 ? [] : [ch.id];
  }

  const subtreeNormalizedInput =
    trimmed.endsWith("/*") && trimmed.length > 2 ? trimmed.slice(0, -1) : trimmed;
  const normalized = normalizeChannelPathOrThrow(subtreeNormalizedInput, {
    allowSubtreePrefix: true,
  });

  const matchingChannels = await db
    .select({
      id: channels.id,
      companyId: channels.companyId,
      path: channels.path,
      visibility: channels.visibility,
      createdByUserId: channels.createdByUserId,
      createdByAgentId: channels.createdByAgentId,
    })
    .from(channels)
    .where(
      and(
        eq(channels.companyId, companyId),
        isNull(channels.archivedAt),
        normalized.isSubtreePrefix
          ? channelSubtreeCondition(normalized.path)
          : eq(channels.path, normalized.path),
      ),
    );
  if (matchingChannels.length === 0) return [];

  const inaccessibleIds = new Set(
    await findInaccessibleChannelIds(db, companyId, headlessActor, matchingChannels),
  );
  return matchingChannels
    .filter((ch) => !inaccessibleIds.has(ch.id))
    .map((ch) => ch.id);
}

export function parseCanonicalKvLabelFilters(
  rawKvLabelQuery: unknown,
): LabelFilterExpr[] {
  if (rawKvLabelQuery === undefined) return [];
  const rawValues = Array.isArray(rawKvLabelQuery)
    ? rawKvLabelQuery
    : [rawKvLabelQuery];

  if (
    rawValues.length === 0 ||
    rawValues.length > MAX_KV_LABEL_FILTER_EXPRESSIONS ||
    rawValues.some((entry) => typeof entry !== "string" || !entry.trim())
  ) {
    throw badRequest(
      `kvLabel must provide 1 to ${MAX_KV_LABEL_FILTER_EXPRESSIONS} non-empty filter expressions`,
      {
        error: "invalid_label_filter",
        code: "invalid_label_filter",
      },
    );
  }

  return (rawValues as string[]).map((expr) => {
    try {
      return parseLabelFilterExpr(expr);
    } catch (err) {
      throw badRequest(
        err instanceof Error ? err.message : `Invalid label filter '${expr}'`,
        {
          error: "invalid_label_filter",
          code: "invalid_label_filter",
        },
      );
    }
  });
}

export async function resolveValidatedResultSchemaRef(
  dbOrTx: DbOrTx,
  companyId: string,
  rawRef: string | null | undefined,
): Promise<string | null | undefined> {
  if (rawRef === undefined) return undefined;
  if (rawRef === null) return null;
  return assertSchemaExists(dbOrTx, companyId, rawRef);
}

export async function prepareValidatedSchemaBlocks(
  dbOrTx: DbOrTx,
  companyId: string,
  explicitBlocks: readonly SchemaBlock[] | undefined,
  markdownText: string | null | undefined,
): Promise<SchemaBlock[]> {
  const fencedBlocks = markdownText
    ? scanSchemaFences(markdownText, { strict: true })
    : [];
  const combined = dedupeSchemaBlocks([
    ...(explicitBlocks ?? []),
    ...fencedBlocks,
  ]);
  if (combined.length === 0) return [];
  return validateSchemaBlocks(dbOrTx, companyId, combined);
}

export async function resolveStructuredIssueCreateFields(
  db: Db,
  req: Request,
  companyId: string,
  input: {
    rawChannel: string | null | undefined;
    kvLabels: Record<string, unknown> | undefined;
    resultSchemaRef: string | null | undefined;
    schemaBlocks: readonly SchemaBlock[] | undefined;
    description: string | null | undefined;
  },
): Promise<{
  channelPublications: ActivityPublication[];
  patch: {
    channelId?: string;
    kvLabels?: Record<string, string>;
    resultSchemaRef?: string | null;
    schemaBlocks?: SchemaBlock[];
  };
}> {
  const validatedKvLabels =
    input.kvLabels !== undefined
      ? validateIssueKvLabelsOrThrow(input.kvLabels)
      : undefined;
  const validatedResultSchemaRef = await resolveValidatedResultSchemaRef(
    db,
    companyId,
    input.resultSchemaRef,
  );
  const validatedSchemaBlocks =
    input.schemaBlocks !== undefined || Boolean(input.description)
      ? await prepareValidatedSchemaBlocks(
          db,
          companyId,
          input.schemaBlocks,
          input.description,
        )
      : undefined;
  const channelPublications: ActivityPublication[] = [];
  const resolvedChannel =
    input.rawChannel != null
      ? await resolveCanonicalChannelForWrite(db, req, companyId, input.rawChannel, {
          publications: channelPublications,
        })
      : null;

  return {
    channelPublications,
    patch: {
      ...(resolvedChannel ? { channelId: resolvedChannel.id } : {}),
      ...(validatedKvLabels !== undefined ? { kvLabels: validatedKvLabels } : {}),
      ...(validatedResultSchemaRef !== undefined
        ? { resultSchemaRef: validatedResultSchemaRef }
        : {}),
      ...(validatedSchemaBlocks !== undefined
        ? { schemaBlocks: validatedSchemaBlocks }
        : {}),
    },
  };
}

export function mergeSchemaBlocksBounded(
  existing: readonly SchemaBlock[] | null | undefined,
  incoming: readonly SchemaBlock[],
  options: { maxBlocks?: number } = {},
): SchemaBlock[] {
  const maxBlocks = options.maxBlocks ?? MAX_ISSUE_SCHEMA_BLOCKS;
  const combined = [...(existing ?? []), ...incoming];
  if (combined.length === 0) return [];
  const dedupedReversed: SchemaBlock[] = [];
  const seen = new Set<string>();
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const block = combined[i]!;
    const key = `${block.schema}@${block.version}:${canonicalizeJsonSchema(block.data)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedReversed.push(block);
    if (dedupedReversed.length >= maxBlocks) break;
  }
  return dedupedReversed.reverse();
}

/** Returns existing issue schemaBlocks only when the issue itself is not quarantined. */
export function trustedIssueSchemaBlocksBase(
  existingSchemaBlocks: readonly SchemaBlock[] | null | undefined,
  existingSourceTrust: SourceTrustMetadata | null | undefined,
): SchemaBlock[] {
  if (isLowTrustQuarantined(existingSourceTrust)) return [];
  return Array.isArray(existingSchemaBlocks) ? [...existingSchemaBlocks] : [];
}

/**
 * Computes updated `issues.schemaBlocks` when materializing trusted result blocks,
 * discarding pre-existing quarantined blocks as a merge base.
 */
export function computeMaterializedIssueSchemaBlocks(input: {
  existingSchemaBlocks: readonly SchemaBlock[] | null | undefined;
  existingSourceTrust?: SourceTrustMetadata | null | undefined;
  explicitNextSchemaBlocks?: readonly SchemaBlock[];
  blocksToMaterialize: readonly SchemaBlock[];
  maxBlocks?: number;
}): SchemaBlock[] | null {
  if (input.blocksToMaterialize.length === 0) {
    return null;
  }
  const baseBlocks =
    input.explicitNextSchemaBlocks !== undefined
      ? input.explicitNextSchemaBlocks
      : trustedIssueSchemaBlocksBase(
          input.existingSchemaBlocks,
          input.existingSourceTrust,
        );
  const merged = mergeSchemaBlocksBounded(baseBlocks, input.blocksToMaterialize, {
    maxBlocks: input.maxBlocks,
  });
  if (
    input.explicitNextSchemaBlocks === undefined &&
    isDeepStrictEqual(merged, input.existingSchemaBlocks ?? [])
  ) {
    return null;
  }
  return merged;
}

export async function resolveValidatedIssueOutputBlock(
  dbOrTx: DbOrTx,
  args: {
    companyId: string;
    resultSchemaRef: string | null | undefined;
    output: Record<string, unknown>;
  },
): Promise<SchemaBlock> {
  const effectiveRef = args.resultSchemaRef;
  if (!effectiveRef) {
    throw unprocessable(
      "Task output requires resultSchemaRef (<name>@<version>) on the task, or pass explicit schemaBlocks: [{ schema, version, data }] instead",
      {
        code: "result_schema_ref_required",
        requiredResultSchema: null,
      },
    );
  }

  let parsedRef: ReturnType<typeof parseSchemaRef>;
  try {
    parsedRef = parseSchemaRef(effectiveRef);
  } catch (err) {
    throw unprocessable(
      err instanceof Error
        ? err.message
        : `Invalid resultSchemaRef '${effectiveRef}'`,
      {
        code: "result_schema_validation_failed",
        requiredResultSchema: effectiveRef,
        jsonSchema: null,
      },
    );
  }

  let schemaView: Awaited<ReturnType<typeof getCompanySchema>>;
  try {
    schemaView = await getCompanySchema(dbOrTx, args.companyId, parsedRef.ref);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      throw unprocessable(`Result schema '${parsedRef.ref}' is not registered`, {
        code: "result_schema_validation_failed",
        requiredResultSchema: parsedRef.ref,
        jsonSchema: null,
        errors: [`Schema '${parsedRef.ref}' is not registered`],
      });
    }
    throw err;
  }

  const check = validateAgainstJsonSchema(schemaView.jsonSchema, args.output);
  if (!check.valid) {
    throw unprocessable(
      `Result schema '${parsedRef.ref}' validation failed: ${check.errors.join("; ")}`,
      {
        code: "result_schema_validation_failed",
        requiredResultSchema: parsedRef.ref,
        jsonSchema: schemaView.jsonSchema,
        errors: check.errors,
      },
    );
  }

  return {
    schema: parsedRef.name,
    version: parsedRef.version,
    data: args.output,
  };
}

export async function assertAgentResultSchemaSatisfiedOnDone(
  dbOrTx: DbOrTx,
  args: {
    companyId: string;
    issue: {
      id: string;
      description: string | null;
      schemaBlocks?: SchemaBlock[] | null;
      resultSchemaRef?: string | null;
      sourceTrust?: SourceTrustMetadata | null;
    };
    nextResultSchemaRef?: string | null;
    nextDescription?: string | null;
    nextIssueSchemaBlocks?: SchemaBlock[];
    nextOutputBlock?: SchemaBlock | null;
    incomingCommentBody?: string;
    incomingCommentSchemaBlocks?: SchemaBlock[];
    actorSourceTrust?: SourceTrustMetadata | null;
  },
): Promise<{ materializableBlock: SchemaBlock | null }> {
  const effectiveRef =
    args.issue.resultSchemaRef ??
    (args.nextResultSchemaRef !== undefined ? args.nextResultSchemaRef : null);
  if (!effectiveRef) return { materializableBlock: null };

  let parsedRef: ReturnType<typeof parseSchemaRef>;
  try {
    parsedRef = parseSchemaRef(effectiveRef);
  } catch (err) {
    throw unprocessable(
      err instanceof Error
        ? err.message
        : `Invalid resultSchemaRef '${effectiveRef}'`,
      {
        code: "result_schema_validation_failed",
        requiredResultSchema: effectiveRef,
        jsonSchema: null,
      },
    );
  }

  let schemaView: Awaited<ReturnType<typeof getCompanySchema>>;
  try {
    schemaView = await getCompanySchema(dbOrTx, args.companyId, parsedRef.ref);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      throw unprocessable(`Result schema '${parsedRef.ref}' is not registered`, {
        code: "result_schema_validation_failed",
        requiredResultSchema: parsedRef.ref,
        jsonSchema: null,
        errors: [`Schema '${parsedRef.ref}' is not registered`],
      });
    }
    throw err;
  }

  const validationErrors: string[] = [];
  const findMatchingValidBlock = (candidates: readonly SchemaBlock[]): SchemaBlock | null => {
    for (const block of candidates) {
      if (block.schema !== parsedRef.name || block.version !== parsedRef.version) {
        continue;
      }
      const check = validateAgainstJsonSchema(schemaView.jsonSchema, block.data);
      if (check.valid) return block;
      validationErrors.push(...check.errors);
    }
    return null;
  };

  const tryEvaluatePool = (
    blocks: readonly SchemaBlock[],
    meta: { sourceTrust?: SourceTrustMetadata | null; authoredInCurrentRequest: boolean },
  ): { matched: true; materializableBlock: SchemaBlock | null } | null => {
    if (blocks.length === 0) return null;
    const trust = evaluateSchemaBlockCandidateTrust({
      sourceTrust: meta.sourceTrust,
      authoredInCurrentRequest: meta.authoredInCurrentRequest,
      actorSourceTrust: args.actorSourceTrust,
    });
    if (!trust.readable) return null;
    const matched = findMatchingValidBlock(blocks);
    if (!matched) return null;
    const { materializable } = selectMaterializableResultBlock(
      [{ block: matched, ...meta }],
      { actorSourceTrust: args.actorSourceTrust },
    );
    return { matched: true, materializableBlock: materializable?.block ?? null };
  };

  // 1. Current-request output and completion comment payloads take precedence.
  const incomingCommentPool = tryEvaluatePool(
    [
      ...(args.nextOutputBlock ? [args.nextOutputBlock] : []),
      ...(args.incomingCommentSchemaBlocks ?? []),
      ...(args.incomingCommentBody
        ? scanSchemaFences(args.incomingCommentBody, { strict: true })
        : []),
    ],
    { sourceTrust: args.actorSourceTrust, authoredInCurrentRequest: true },
  );
  if (incomingCommentPool) {
    return { materializableBlock: incomingCommentPool.materializableBlock };
  }

  // 2. Blocks authored in the current request on issue fields (never conflated with pre-existing quarantined state).
  const descriptionChanged =
    args.nextDescription !== undefined &&
    args.nextDescription !== args.issue.description;
  const currentIssuePool = tryEvaluatePool(
    [
      ...(args.nextIssueSchemaBlocks ?? []),
      ...(descriptionChanged
        ? scanSchemaFences(args.nextDescription, { strict: true })
        : []),
    ],
    { sourceTrust: args.actorSourceTrust, authoredInCurrentRequest: true },
  );
  if (currentIssuePool) {
    return { materializableBlock: currentIssuePool.materializableBlock };
  }

  // 3. Pre-existing issue blocks and unchanged description (gated strictly by issue.sourceTrust).
  const existingIssuePool = tryEvaluatePool(
    [
      ...(args.nextIssueSchemaBlocks === undefined &&
      Array.isArray(args.issue.schemaBlocks)
        ? args.issue.schemaBlocks
        : []),
      ...(!descriptionChanged
        ? scanSchemaFences(args.issue.description, { strict: false })
        : []),
    ],
    { sourceTrust: args.issue.sourceTrust, authoredInCurrentRequest: false },
  );
  if (existingIssuePool) {
    return { materializableBlock: existingIssuePool.materializableBlock };
  }

  // 4. Stored non-deleted comments (gated strictly by each comment's sourceTrust).
  const storedComments = await dbOrTx
    .select({
      body: issueComments.body,
      schemaBlocks: issueComments.schemaBlocks,
      sourceTrust: issueComments.sourceTrust,
    })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, args.companyId),
        eq(issueComments.issueId, args.issue.id),
        isNull(issueComments.deletedAt),
      ),
    )
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id));

  for (const comment of storedComments) {
    const commentPool = tryEvaluatePool(
      [
        ...(Array.isArray(comment.schemaBlocks) ? comment.schemaBlocks : []),
        ...scanSchemaFences(comment.body, { strict: false }),
      ],
      { sourceTrust: comment.sourceTrust, authoredInCurrentRequest: false },
    );
    if (commentPool) {
      return { materializableBlock: commentPool.materializableBlock };
    }
  }

  const errors =
    validationErrors.length > 0
      ? validationErrors
      : [`Missing required result schema block '${parsedRef.ref}'`];

  throw unprocessable(
    validationErrors.length > 0
      ? `Result schema '${parsedRef.ref}' validation failed: ${validationErrors.join("; ")}`
      : `Task requires a valid '${parsedRef.ref}' schema block before an agent can mark it done`,
    {
      code: "result_schema_validation_failed",
      requiredResultSchema: parsedRef.ref,
      jsonSchema: schemaView.jsonSchema,
      errors,
    },
  );
}

export interface StructuredIssueCompletionTxArgs {
  actor: SourceTrustActor;
  isAgent: boolean;
  lockedIssue: {
    id: string;
    companyId: string;
    projectId: string | null;
    status: string;
    description: string | null;
    schemaBlocks: SchemaBlock[] | null;
    resultSchemaRef: string | null;
    executionPolicy: unknown;
    sourceTrust: SourceTrustMetadata | null;
  };
  lockedPatch: {
    status?: string;
    description?: string | null;
    resultSchemaRef?: string | null;
    schemaBlocks?: SchemaBlock[];
  };
  guardAgentResultSchema: boolean;
  deferredNativeStageApproval: boolean;
  nextResultSchemaRef?: string | null;
  nextDescription?: string | null;
  explicitIssueSchemaBlocks?: SchemaBlock[];
  validatedDescriptionOnlyFenceBlocks: SchemaBlock[];
  rawOutputBody?: Record<string, unknown>;
  commentBody?: string;
  rawCandidateCommentSchemaBlocks: SchemaBlock[];
  validatedPatchCommentSchemaBlocks: SchemaBlock[];
}

export async function applyStructuredIssueCompletionInTransaction(
  tx: DbOrTx,
  args: StructuredIssueCompletionTxArgs,
): Promise<{ lockedOutputBlock: SchemaBlock | null }> {
  if (args.guardAgentResultSchema) {
    assertAgentCannotModifyExistingResultSchemaRef(
      args.lockedIssue.resultSchemaRef,
      args.nextResultSchemaRef,
    );
  }

  const actorSourceTrust = args.isAgent
    ? await resolveActorSourceTrustForIssue({
        db: tx as unknown as Db,
        issue: args.lockedIssue,
        actor: args.actor,
      })
    : null;
  const actorTrustSafe = evaluateSchemaBlockCandidateTrust({
    sourceTrust: actorSourceTrust,
    authoredInCurrentRequest: true,
    actorSourceTrust,
  }).materializable;

  const descriptionChanged =
    args.nextDescription !== undefined &&
    args.nextDescription !== args.lockedIssue.description;

  if (!actorTrustSafe) {
    // Low-trust/quarantined actors must never persist unpromoted schemaBlocks on the issue row.
    delete args.lockedPatch.schemaBlocks;
  } else if (
    args.explicitIssueSchemaBlocks === undefined &&
    args.validatedDescriptionOnlyFenceBlocks.length > 0 &&
    descriptionChanged
  ) {
    args.lockedPatch.schemaBlocks = mergeSchemaBlocksBounded(
      trustedIssueSchemaBlocksBase(
        args.lockedIssue.schemaBlocks,
        args.lockedIssue.sourceTrust,
      ),
      args.validatedDescriptionOnlyFenceBlocks,
    );
  }

  const lockedEffectiveResultSchemaRef =
    args.nextResultSchemaRef !== undefined
      ? args.nextResultSchemaRef
      : args.lockedIssue.resultSchemaRef;
  const lockedOutputBlock =
    args.rawOutputBody !== undefined
      ? await resolveValidatedIssueOutputBlock(tx, {
          companyId: args.lockedIssue.companyId,
          resultSchemaRef: lockedEffectiveResultSchemaRef,
          output: args.rawOutputBody,
        })
      : null;

  const lockedCompletesTask =
    ((args.lockedPatch.status ?? args.lockedIssue.status) === "done" &&
      args.lockedIssue.status !== "done") ||
    args.deferredNativeStageApproval;

  let agentMaterializableBlock: SchemaBlock | null = null;
  if (args.guardAgentResultSchema && lockedCompletesTask) {
    const currentRequestIssueBlocks =
      args.explicitIssueSchemaBlocks !== undefined
        ? args.explicitIssueSchemaBlocks
        : descriptionChanged && args.validatedDescriptionOnlyFenceBlocks.length > 0
          ? args.validatedDescriptionOnlyFenceBlocks
          : undefined;
    const gateResult = await assertAgentResultSchemaSatisfiedOnDone(tx, {
      companyId: args.lockedIssue.companyId,
      issue: args.lockedIssue,
      nextResultSchemaRef: args.nextResultSchemaRef,
      nextDescription: args.nextDescription,
      nextIssueSchemaBlocks: currentRequestIssueBlocks,
      nextOutputBlock: lockedOutputBlock,
      incomingCommentBody: args.commentBody,
      incomingCommentSchemaBlocks: args.rawCandidateCommentSchemaBlocks,
      actorSourceTrust,
    });
    agentMaterializableBlock = gateResult.materializableBlock;
  }

  const materializationCandidates: Array<{
    block: SchemaBlock;
    sourceTrust: SourceTrustMetadata | null;
    authoredInCurrentRequest: boolean;
  }> = [];
  if (lockedOutputBlock) {
    materializationCandidates.push({
      block: lockedOutputBlock,
      sourceTrust: actorSourceTrust,
      authoredInCurrentRequest: true,
    });
  }
  if (agentMaterializableBlock) {
    materializationCandidates.push({
      block: agentMaterializableBlock,
      sourceTrust: null,
      authoredInCurrentRequest: false,
    });
  } else if (
    lockedCompletesTask &&
    !args.isAgent &&
    lockedEffectiveResultSchemaRef &&
    args.validatedPatchCommentSchemaBlocks.length > 0
  ) {
    try {
      const parsedLockedRef = parseSchemaRef(lockedEffectiveResultSchemaRef);
      const matched = args.validatedPatchCommentSchemaBlocks.find(
        (block) =>
          block.schema === parsedLockedRef.name &&
          block.version === parsedLockedRef.version,
      );
      if (matched) {
        materializationCandidates.push({
          block: matched,
          sourceTrust: actorSourceTrust,
          authoredInCurrentRequest: true,
        });
      }
    } catch {
      // Invalid resultSchemaRef on board override is ignored safely.
    }
  }

  const blocksToMaterialize = materializationCandidates
    .filter(
      (candidate) =>
        evaluateSchemaBlockCandidateTrust({
          sourceTrust: candidate.sourceTrust,
          authoredInCurrentRequest: candidate.authoredInCurrentRequest,
          actorSourceTrust,
        }).materializable,
    )
    .map((candidate) => candidate.block);

  const materializedSchemaBlocks = computeMaterializedIssueSchemaBlocks({
    existingSchemaBlocks: args.lockedIssue.schemaBlocks,
    existingSourceTrust: args.lockedIssue.sourceTrust,
    explicitNextSchemaBlocks: args.lockedPatch.schemaBlocks,
    blocksToMaterialize,
  });
  if (materializedSchemaBlocks !== null) {
    args.lockedPatch.schemaBlocks = materializedSchemaBlocks;
  }

  return { lockedOutputBlock };
}
