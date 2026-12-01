import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  channels,
  heartbeatRunEvents,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  isUuidLike,
  parseSchemaRef,
  validateAgainstJsonSchema,
  type ParsedSchemaRef,
  type SchemaBlock,
} from "@paperclipai/shared";
import { badRequest, notFound, unprocessable } from "../../errors.js";
import {
  assertChannelAccess,
  canAccessChannel,
  channelSubtreeCondition,
  enforceHeadlessScopes,
  findInaccessibleChannelIds,
  type DbOrTx,
  type HeadlessActorContext,
} from "../headless-common.js";
import {
  ensureChannel,
  normalizeChannelPathOrThrow,
  validateWritableKvLabelsOrThrow,
} from "../headless-channels.js";
import {
  getCompanySchema,
  validateSchemaBlocks,
} from "../headless-schemas.js";

export const MAX_SCANNED_SCHEMA_MARKDOWN_CHARS = 512 * 1024;
export const MAX_SCHEMA_FENCE_BODY_CHARS = 64 * 1024;
export const MAX_CANDIDATE_SCHEMA_FENCES = 64;
export const MAX_KV_LABELS_ENTRIES = 64;
export const MAX_SCHEMA_BLOCKS_ENTRIES = 64;

export interface ScannedFencedSchemaBlock {
  rawSchemaRef: string;
  rawJson: string;
  oversized: boolean;
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

function stripOptionalQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Extracts `<ref>` from a fence info string like `json schema=test-report@1`
 * using a single character pass without regular expressions.
 */
function extractSchemaRefFromFenceInfo(info: string): string | null {
  let index = 0;
  const len = info.length;
  const nextToken = (): string | null => {
    while (index < len && isHorizontalWhitespace(info.charCodeAt(index))) {
      index += 1;
    }
    if (index >= len) return null;
    const start = index;
    while (index < len && !isHorizontalWhitespace(info.charCodeAt(index))) {
      index += 1;
    }
    return info.slice(start, index);
  };

  const lang = nextToken();
  if (!lang || lang.toLowerCase() !== "json") return null;

  for (let token = nextToken(); token !== null; token = nextToken()) {
    if (token.length > 7 && token.slice(0, 7).toLowerCase() === "schema=") {
      const candidate = stripOptionalQuotes(token.slice(7).trim());
      return candidate.length > 0 ? candidate : null;
    }
  }
  return null;
}

/**
 * Strictly linear O(N) single-pass CommonMark line scanner for
 * ```` ```json schema=<name>@<version> ```` fenced blocks.
 * Never uses multi-line regular expressions, lazy quantifiers, or backreferences,
 * and consumes lines inside any opening fence linearly until a matching closing
 * fence or EOF so unclosed fences never rescan quadratically.
 */
export function scanFencedSchemaBlocks(markdown: string): ScannedFencedSchemaBlock[] {
  if (!markdown) return [];
  const text =
    markdown.length > MAX_SCANNED_SCHEMA_MARKDOWN_CHARS
      ? markdown.slice(0, MAX_SCANNED_SCHEMA_MARKDOWN_CHARS)
      : markdown;

  const candidates: ScannedFencedSchemaBlock[] = [];
  let openFence: {
    charCode: number;
    fenceLen: number;
    rawSchemaRef: string | null;
    lines: string[];
    bodyChars: number;
    oversized: boolean;
  } | null = null;

  let cursor = 0;
  const totalLen = text.length;
  while (cursor < totalLen) {
    const newlineIdx = text.indexOf("\n", cursor);
    const rawLineEnd = newlineIdx === -1 ? totalLen : newlineIdx;
    const lineEnd =
      rawLineEnd > cursor && text.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const line = text.slice(cursor, lineEnd);
    cursor = newlineIdx === -1 ? totalLen : newlineIdx + 1;

    if (openFence !== null) {
      let pos = 0;
      const lineLen = line.length;
      while (pos < lineLen && isHorizontalWhitespace(line.charCodeAt(pos))) {
        pos += 1;
      }
      let closeLen = 0;
      while (pos + closeLen < lineLen && line.charCodeAt(pos + closeLen) === openFence.charCode) {
        closeLen += 1;
      }
      if (closeLen >= openFence.fenceLen) {
        let trailing = pos + closeLen;
        while (trailing < lineLen && isHorizontalWhitespace(line.charCodeAt(trailing))) {
          trailing += 1;
        }
        if (trailing === lineLen) {
          if (openFence.rawSchemaRef !== null) {
            candidates.push({
              rawSchemaRef: openFence.rawSchemaRef,
              rawJson: openFence.lines.join("\n"),
              oversized: openFence.oversized,
            });
          }
          openFence = null;
          continue;
        }
      }
      if (openFence.rawSchemaRef !== null && !openFence.oversized) {
        const nextChars =
          openFence.bodyChars + (openFence.lines.length > 0 ? 1 : 0) + lineLen;
        if (nextChars > MAX_SCHEMA_FENCE_BODY_CHARS) {
          openFence.oversized = true;
          openFence.lines.length = 0;
        } else {
          openFence.lines.push(line);
          openFence.bodyChars = nextChars;
        }
      }
      continue;
    }

    let pos = 0;
    const lineLen = line.length;
    while (pos < lineLen && isHorizontalWhitespace(line.charCodeAt(pos))) {
      pos += 1;
    }
    if (pos >= lineLen) continue;
    const charCode = line.charCodeAt(pos);
    // '`' (96) or '~' (126)
    if (charCode !== 96 && charCode !== 126) continue;
    let fenceLen = 0;
    while (pos + fenceLen < lineLen && line.charCodeAt(pos + fenceLen) === charCode) {
      fenceLen += 1;
    }
    if (fenceLen < 3) continue;
    const info = line.slice(pos + fenceLen);
    // CommonMark: backtick fence info strings cannot contain backticks.
    if (charCode === 96 && info.indexOf("`") !== -1) continue;

    const rawSchemaRef =
      candidates.length < MAX_CANDIDATE_SCHEMA_FENCES
        ? extractSchemaRefFromFenceInfo(info)
        : null;
    openFence = {
      charCode,
      fenceLen,
      rawSchemaRef,
      lines: [],
      bodyChars: 0,
      oversized: false,
    };
  }

  return candidates;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalValueString(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalValueString).join(",")}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalValueString(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function deduplicateSchemaBlocks(blocks: SchemaBlock[]): SchemaBlock[] {
  const seen = new Set<string>();
  const deduped: SchemaBlock[] = [];
  for (const block of blocks) {
    const key = `${block.schema}@${block.version}:${canonicalValueString(block.data)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(block);
  }
  return deduped;
}

export function normalizeRunnerKvLabelsInput(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (Array.isArray(raw)) {
    if (raw.length > MAX_KV_LABELS_ENTRIES) {
      throw badRequest(`kvLabels cannot exceed ${MAX_KV_LABELS_ENTRIES} entries`, {
        error: "validation_error",
        code: "validation_error",
      });
    }
    const mapped: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < raw.length; i += 1) {
      const entry = raw[i];
      if (!isPlainObject(entry) || typeof entry.key !== "string" || typeof entry.value !== "string") {
        throw badRequest(`kvLabels[${i}] must be an object with string 'key' and 'value'`, {
          error: "validation_error",
          code: "validation_error",
        });
      }
      if (Object.hasOwn(mapped, entry.key)) {
        throw badRequest(`Duplicate kvLabels key '${entry.key}'`, {
          error: "validation_error",
          code: "validation_error",
        });
      }
      mapped[entry.key] = entry.value;
    }
    return validateWritableKvLabelsOrThrow({ ...mapped });
  }
  if (isPlainObject(raw)) {
    if (Object.keys(raw).length > MAX_KV_LABELS_ENTRIES) {
      throw badRequest(`kvLabels cannot exceed ${MAX_KV_LABELS_ENTRIES} entries`, {
        error: "validation_error",
        code: "validation_error",
      });
    }
    return validateWritableKvLabelsOrThrow(raw);
  }
  throw badRequest("kvLabels must be an array of { key, value } entries or a string map", {
    error: "validation_error",
    code: "validation_error",
  });
}

export async function collectAndValidateProgressSchemaBlocks(
  dbOrTx: DbOrTx,
  companyId: string,
  options: { explicitBlocks?: unknown; body: string },
): Promise<SchemaBlock[]> {
  const collected: SchemaBlock[] = [];

  if (options.explicitBlocks !== undefined && options.explicitBlocks !== null) {
    if (!Array.isArray(options.explicitBlocks)) {
      throw unprocessable("schemaBlocks must be an array", {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
      });
    }
    if (options.explicitBlocks.length > MAX_SCHEMA_BLOCKS_ENTRIES) {
      throw unprocessable(`schemaBlocks cannot exceed ${MAX_SCHEMA_BLOCKS_ENTRIES} entries`, {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
      });
    }
    for (let i = 0; i < options.explicitBlocks.length; i += 1) {
      const item = options.explicitBlocks[i];
      if (
        !isPlainObject(item) ||
        typeof item.schema !== "string" ||
        typeof item.version !== "number" ||
        !Number.isInteger(item.version) ||
        item.version < 1
      ) {
        throw unprocessable(
          `schemaBlocks[${i}] requires a schema name string and positive integer version`,
          {
            error: "schema_validation_failed",
            code: "schema_validation_failed",
          },
        );
      }
      let dataObj: Record<string, unknown>;
      if (typeof item.dataJson === "string") {
        if (item.dataJson.length > MAX_SCHEMA_FENCE_BODY_CHARS) {
          throw unprocessable(
            `schemaBlocks[${i}].dataJson exceeds maximum size of ${MAX_SCHEMA_FENCE_BODY_CHARS} characters`,
            {
              error: "schema_validation_failed",
              code: "schema_validation_failed",
            },
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(item.dataJson);
        } catch (err) {
          throw unprocessable(
            `schemaBlocks[${i}].dataJson is not valid JSON: ${err instanceof Error ? err.message : "parse error"}`,
            {
              error: "schema_validation_failed",
              code: "schema_validation_failed",
            },
          );
        }
        if (!isPlainObject(parsed)) {
          throw unprocessable(`schemaBlocks[${i}].dataJson must encode a JSON object`, {
            error: "schema_validation_failed",
            code: "schema_validation_failed",
          });
        }
        dataObj = parsed;
      } else if (isPlainObject(item.data)) {
        dataObj = item.data;
      } else {
        throw unprocessable(
          `schemaBlocks[${i}] requires dataJson (JSON-encoded object string) or data (object)`,
          {
            error: "schema_validation_failed",
            code: "schema_validation_failed",
          },
        );
      }
      collected.push({
        schema: item.schema,
        version: item.version,
        data: dataObj,
      });
    }
  }

  const scanned = scanFencedSchemaBlocks(options.body);
  for (const fence of scanned) {
    let parsedRef: ParsedSchemaRef;
    try {
      parsedRef = parseSchemaRef(fence.rawSchemaRef);
    } catch (err) {
      throw unprocessable(
        err instanceof Error ? err.message : `Invalid schema ref '${fence.rawSchemaRef}'`,
        {
          error: "invalid_schema_ref",
          code: "invalid_schema_ref",
          ref: fence.rawSchemaRef,
        },
      );
    }
    if (fence.oversized) {
      throw unprocessable(
        `Fenced schema block '${parsedRef.ref}' exceeds maximum size of ${MAX_SCHEMA_FENCE_BODY_CHARS} characters`,
        {
          error: "schema_validation_failed",
          code: "schema_validation_failed",
          schema: parsedRef.ref,
        },
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fence.rawJson);
    } catch (err) {
      throw unprocessable(
        `Fenced schema block '${parsedRef.ref}' contains invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
        {
          error: "schema_validation_failed",
          code: "schema_validation_failed",
          schema: parsedRef.ref,
        },
      );
    }
    if (!isPlainObject(parsedJson)) {
      throw unprocessable(
        `Fenced schema block '${parsedRef.ref}' must contain a JSON object`,
        {
          error: "schema_validation_failed",
          code: "schema_validation_failed",
          schema: parsedRef.ref,
        },
      );
    }
    collected.push({
      schema: parsedRef.name,
      version: parsedRef.version,
      data: parsedJson,
    });
  }

  const deduped = deduplicateSchemaBlocks(collected);
  if (deduped.length === 0) return [];
  if (deduped.length > MAX_SCHEMA_BLOCKS_ENTRIES) {
    throw unprocessable(`Total schema blocks cannot exceed ${MAX_SCHEMA_BLOCKS_ENTRIES}`, {
      error: "schema_validation_failed",
      code: "schema_validation_failed",
    });
  }
  return validateSchemaBlocks(dbOrTx, companyId, deduped);
}

/**
 * Extracts valid fenced schema blocks from a final reply comment body and
 * persists them onto `issueComments.schemaBlocks` without failing finalization
 * on incidental invalid code snippets.
 */
export async function persistValidFencedSchemaBlocksOnComment(
  dbOrTx: DbOrTx,
  companyId: string,
  commentId: string,
  body: string,
): Promise<SchemaBlock[]> {
  const scanned = scanFencedSchemaBlocks(body);
  if (scanned.length === 0) return [];

  const valid: SchemaBlock[] = [];
  for (const fence of scanned) {
    if (fence.oversized) continue;
    let parsedRef: ParsedSchemaRef;
    let parsedJson: unknown;
    try {
      parsedRef = parseSchemaRef(fence.rawSchemaRef);
      parsedJson = JSON.parse(fence.rawJson);
    } catch {
      continue;
    }
    if (!isPlainObject(parsedJson)) continue;
    try {
      const [checked] = await validateSchemaBlocks(dbOrTx, companyId, [
        { schema: parsedRef.name, version: parsedRef.version, data: parsedJson },
      ]);
      if (checked) valid.push(checked);
    } catch {
      continue;
    }
  }

  if (valid.length === 0) return [];
  const [existing] = await dbOrTx
    .select({ schemaBlocks: issueComments.schemaBlocks })
    .from(issueComments)
    .where(and(eq(issueComments.id, commentId), eq(issueComments.companyId, companyId)))
    .limit(1);
  const merged = deduplicateSchemaBlocks([
    ...((existing?.schemaBlocks ?? []) as SchemaBlock[]),
    ...valid,
  ]).slice(0, MAX_SCHEMA_BLOCKS_ENTRIES);
  await dbOrTx
    .update(issueComments)
    .set({ schemaBlocks: merged })
    .where(and(eq(issueComments.id, commentId), eq(issueComments.companyId, companyId)));
  return merged;
}

export function buildRunnerChannelActor(input: {
  companyId: string;
  agentId: string;
  agentName?: string | null;
  agentRole?: string | null;
  responsibleUserId: string | null;
  museRuntime?: boolean;
  externalAuthorizingUserId?: string;
}): HeadlessActorContext {
  const effectiveUserId = input.museRuntime
    ? (input.externalAuthorizingUserId ?? null)
    : (input.responsibleUserId ?? null);
  return {
    companyId: input.companyId,
    companyName: "",
    companyPrefix: "",
    agentIdentityPolicy: "strict_agent_keys",
    principalType: "agent",
    userId: effectiveUserId,
    agentId: input.agentId,
    agentName: input.agentName ?? null,
    agentRole: input.agentRole ?? null,
    actorProfile: input.agentName ?? null,
    scopes: null,
    isInstanceAdmin: false,
    responsibleUserId: input.responsibleUserId,
  };
}

export async function resolveAccessibleTaskChannelPaths(
  dbOrTx: DbOrTx,
  companyId: string,
  actor: HeadlessActorContext,
  channelIds: Iterable<string | null | undefined>,
): Promise<{ accessiblePaths: Map<string, string>; inaccessibleIds: Set<string> }> {
  const uniqueIds = Array.from(
    new Set(
      Array.from(channelIds).filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  );
  if (uniqueIds.length === 0) {
    return { accessiblePaths: new Map(), inaccessibleIds: new Set() };
  }

  const rows = await dbOrTx
    .select({
      id: channels.id,
      companyId: channels.companyId,
      path: channels.path,
      visibility: channels.visibility,
      createdByUserId: channels.createdByUserId,
      createdByAgentId: channels.createdByAgentId,
    })
    .from(channels)
    .where(and(eq(channels.companyId, companyId), inArray(channels.id, uniqueIds)));

  const inaccessibleList = await findInaccessibleChannelIds(
    dbOrTx,
    companyId,
    actor,
    rows,
  );
  const inaccessibleIds = new Set(inaccessibleList);
  const accessiblePaths = new Map<string, string>();
  for (const row of rows) {
    if (!inaccessibleIds.has(row.id)) {
      accessiblePaths.set(row.id, row.path);
    }
  }
  return { accessiblePaths, inaccessibleIds };
}

export type AuthorizedRunnerTaskChannel =
  | { kind: "existing"; channel: typeof channels.$inferSelect }
  | { kind: "ensure_path"; path: string };

export async function authorizeRunnerTaskChannel(
  tx: DbOrTx,
  companyId: string,
  actor: HeadlessActorContext,
  rawChannel: string,
): Promise<AuthorizedRunnerTaskChannel> {
  const trimmed = rawChannel.trim();
  if (isUuidLike(trimmed)) {
    const [existing] = await tx
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.companyId, companyId),
          eq(channels.id, trimmed),
          isNull(channels.archivedAt),
        ),
      )
      .limit(1);
    if (!existing) {
      throw notFound(`Channel '${trimmed}' not found`);
    }
    await assertChannelAccess(tx, existing, actor);
    return { kind: "existing", channel: existing };
  }

  const normalized = normalizeChannelPathOrThrow(trimmed, {
    allowSubtreePrefix: false,
  });
  enforceHeadlessScopes(actor, { channelPath: normalized.path });

  const [existing] = await tx
    .select()
    .from(channels)
    .where(and(eq(channels.companyId, companyId), eq(channels.path, normalized.path)))
    .limit(1);

  if (existing) {
    if (existing.archivedAt) {
      throw badRequest(`Channel '${existing.path}' is archived`, {
        error: "channel_archived",
        code: "channel_archived",
      });
    }
    await assertChannelAccess(tx, existing, actor);
    return { kind: "existing", channel: existing };
  }

  const parts = normalized.path.split("/");
  if (parts.length > 1) {
    const ancestorPaths: string[] = [];
    for (let i = 1; i < parts.length; i += 1) {
      ancestorPaths.push(parts.slice(0, i).join("/"));
    }
    const ancestors = await tx
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.companyId, companyId),
          inArray(channels.path, ancestorPaths),
          isNull(channels.archivedAt),
        ),
      );
    for (const anc of ancestors) {
      if (anc.visibility === "private") {
        await assertChannelAccess(tx, anc, actor);
      }
    }
  }

  return { kind: "ensure_path", path: normalized.path };
}

export async function materializeRunnerTaskChannel(
  tx: DbOrTx,
  companyId: string,
  actor: HeadlessActorContext,
  authorized: AuthorizedRunnerTaskChannel,
): Promise<typeof channels.$inferSelect> {
  if (authorized.kind === "existing") {
    return authorized.channel;
  }
  return ensureChannel(tx, companyId, actor, { path: authorized.path });
}

export async function resolveRunnerSearchChannelIds(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  rawChannel: unknown,
): Promise<string[]> {
  if (typeof rawChannel !== "string") {
    throw badRequest("channel must be a string", {
      error: "invalid_channel_path",
      code: "invalid_channel_path",
    });
  }
  const trimmed = rawChannel.trim();
  if (!trimmed || trimmed.length > 140) {
    throw badRequest("channel must be between 1 and 140 characters", {
      error: "invalid_channel_path",
      code: "invalid_channel_path",
    });
  }

  if (isUuidLike(trimmed)) {
    const [row] = await db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.companyId, companyId),
          eq(channels.id, trimmed),
          isNull(channels.archivedAt),
        ),
      )
      .limit(1);
    if (!row) return [];
    try {
      enforceHeadlessScopes(actor, { channelPath: row.path });
    } catch {
      return [];
    }
    return (await canAccessChannel(db, row, actor)) ? [row.id] : [];
  }

  const normalizedInput = trimmed.endsWith("/*")
    ? `${trimmed.slice(0, -2)}/`
    : trimmed;
  const normalized = normalizeChannelPathOrThrow(normalizedInput, {
    allowSubtreePrefix: true,
  });

  const matched = await db
    .select()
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

  const accessibleIds: string[] = [];
  for (const ch of matched) {
    try {
      enforceHeadlessScopes(actor, { channelPath: ch.path });
    } catch {
      continue;
    }
    if (await canAccessChannel(db, ch, actor)) {
      accessibleIds.push(ch.id);
    }
  }
  return accessibleIds;
}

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
    if (!isPlainObject(parsedJson)) {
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

  const invalidHolder: { errors: string[] | null } = { errors: null };
  const recordOutcome = (outcome: CandidatePayloadOutcome | null): boolean => {
    if (!outcome) return false;
    if (outcome.kind === "valid") return true;
    invalidHolder.errors ??= outcome.errors;
    return false;
  };

  // 1. Run's final completion summary text (when checked before final comment insertion).
  const resultSummary = isPlainObject(result) && typeof result.summary === "string"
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

  // 3. Task's own persisted schemaBlocks or fenced blocks in description.
  if (
    recordOutcome(
      evaluateStructuredBlocksForRef(issueRow.schemaBlocks, parsedRef, schemaJson),
    )
  ) {
    return;
  }
  if (
    recordOutcome(
      evaluateFencedMarkdownForRef(issueRow.description, parsedRef, schemaJson),
    )
  ) {
    return;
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
    const payload = isPlainObject(row.payload) ? row.payload : null;
    const prpEvent = payload && isPlainObject(payload.prpEvent) ? payload.prpEvent : null;
    const inner = prpEvent && isPlainObject(prpEvent.payload) ? prpEvent.payload : null;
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

  throw createError(
    `Task requires a valid structured result matching schema '${parsedRef.ref}', but no matching block was found. Post a valid \`\`\`json schema=${parsedRef.ref} block via report_progress or include it in your completion reply before finishing.`,
  );
}
