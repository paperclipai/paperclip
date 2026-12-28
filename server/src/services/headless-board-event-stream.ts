import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  boardEvents,
  channels,
  issueLabels,
  issues,
  labels,
} from "@paperclipai/db";
import {
  boardEventTypeSchema,
  formatEventCursor,
  isUuidLike,
  matchesLabelFilter,
  normalizeChannelPath,
  normalizeIssueIdentifier,
  parseEventCursor,
  parseLabelFilterExpr,
  parseSchemaRef,
  type BoardEventType,
  type BoardEventView,
  type LabelFilterExpr,
  type SchemaBlock,
} from "@paperclipai/shared";
import { badRequest } from "../errors.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import {
  buildAuthActorFromHeadless,
  canAccessChannel,
  enforceHeadlessScopes,
  findInaccessibleChannelIds,
  getLatestCompanyEventCursor,
  subscribeCompanyBoardEvents,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";

export type IssueLabelSnapshot = {
  kvLabels: Record<string, string>;
  tagLabels: string[];
};

export type IssueLabelCache = Map<string, IssueLabelSnapshot>;

export interface BoardEventFilterInput {
  channel?: string;
  issueId?: string;
  event?: BoardEventType[];
  label?: string[];
  mentions?: string;
  schema?: string;
  after?: string;
}

export interface ParsedBoardEventFilters {
  afterSeq: number;
  hasExplicitAfter: boolean;
  channelNorm: { path: string; isSubtreePrefix: boolean } | null;
  issueUuid: string | null;
  issueIdentifierUpper: string | null;
  eventTypes: Set<BoardEventType> | null;
  labelExprs: LabelFilterExpr[];
  mentionsName: string | null;
  schemaFilter: { name: string; version: null | number } | null;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isChannelAllowedByScopes(
  actor: HeadlessActorContext,
  channelPath: string,
): boolean {
  try {
    enforceHeadlessScopes(actor, { channelPath });
    return true;
  } catch {
    return false;
  }
}

function isStringRecord(val: unknown): val is Record<string, string> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function extractIssuePayloadKvLabels(
  ev: BoardEventView,
): Record<string, string> | null {
  if (ev.type === "labels.changed" && isStringRecord(ev.payload.current)) {
    return ev.payload.current;
  }
  if (isStringRecord(ev.payload.kvLabels)) return ev.payload.kvLabels;
  if (isStringRecord(ev.payload.current)) return ev.payload.current;
  if (
    (ev.type === "thread.posted" ||
      ev.type === "task.created" ||
      ev.type === "task.ready") &&
    isStringRecord(ev.payload.labels)
  ) {
    return ev.payload.labels;
  }
  return null;
}

function extractPayloadTagLabels(
  payload: Record<string, unknown>,
): string[] | undefined {
  return Array.isArray(payload.tagLabels)
    ? payload.tagLabels.filter((x): x is string => typeof x === "string")
    : undefined;
}

export function parseBoardEventFilters(
  filters: BoardEventFilterInput,
): ParsedBoardEventFilters {
  let afterSeq = 0;
  let hasExplicitAfter = false;
  if (filters.after !== undefined && filters.after.trim() !== "") {
    const parsed = parseEventCursor(filters.after);
    if (parsed === null) {
      throw badRequest(
        `Invalid cursor "${filters.after}": expected evt_<non-negative-integer>`,
      );
    }
    afterSeq = parsed;
    hasExplicitAfter = true;
  }

  let channelNorm: { path: string; isSubtreePrefix: boolean } | null = null;
  if (filters.channel && filters.channel.trim() !== "") {
    try {
      channelNorm = normalizeChannelPath(filters.channel, {
        allowSubtreePrefix: true,
      });
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : "Invalid channel");
    }
  }

  let issueUuid: string | null = null;
  let issueIdentifierUpper: string | null = null;
  if (filters.issueId && filters.issueId.trim() !== "") {
    const trimmed = filters.issueId.trim();
    if (isUuidLike(trimmed)) {
      issueUuid = trimmed.toLowerCase();
    } else {
      issueIdentifierUpper = (
        normalizeIssueIdentifier(trimmed) ?? trimmed
      ).toUpperCase();
    }
  }

  let eventTypes: Set<BoardEventType> | null = null;
  if (filters.event && filters.event.length > 0) {
    eventTypes = new Set();
    for (const raw of filters.event) {
      const parsed = boardEventTypeSchema.safeParse(raw);
      if (!parsed.success) {
        throw badRequest(`Invalid board event type "${raw}"`);
      }
      eventTypes.add(parsed.data);
    }
  }

  const labelExprs: LabelFilterExpr[] = [];
  if (filters.label && filters.label.length > 0) {
    for (const raw of filters.label) {
      try {
        labelExprs.push(parseLabelFilterExpr(raw));
      } catch (err) {
        throw badRequest(
          err instanceof Error ? err.message : "Invalid label filter",
        );
      }
    }
  }

  let mentionsName: string | null = null;
  if (filters.mentions && filters.mentions.trim() !== "") {
    mentionsName = filters.mentions.trim().replace(/^@/, "").toLowerCase();
  }

  let schemaFilter: { name: string; version: number | null } | null = null;
  if (filters.schema && filters.schema.trim() !== "") {
    const rawSchema = filters.schema.trim();
    if (rawSchema.includes("@")) {
      try {
        const parsed = parseSchemaRef(rawSchema);
        schemaFilter = { name: parsed.name, version: parsed.version };
      } catch (err) {
        throw badRequest(
          err instanceof Error ? err.message : "Invalid schema filter",
        );
      }
    } else {
      schemaFilter = { name: rawSchema, version: null };
    }
  }

  return {
    afterSeq,
    hasExplicitAfter,
    channelNorm,
    issueUuid,
    issueIdentifierUpper,
    eventTypes,
    labelExprs,
    mentionsName,
    schemaFilter,
  };
}

export async function getCurrentCompanyMaxEventSeq(
  dbOrTx: DbOrTx,
  companyId: string,
): Promise<number> {
  const cursor = await getLatestCompanyEventCursor(dbOrTx, companyId);
  return parseEventCursor(cursor) ?? 0;
}

function serializeBoardEventRow(
  row: typeof boardEvents.$inferSelect,
): BoardEventView {
  const seq = Number(row.seq);
  return {
    cursor: formatEventCursor(seq),
    seq,
    type: row.eventType,
    companyId: row.companyId,
    channel: row.channelPath ?? null,
    issueId: row.issueId ?? null,
    identifier: row.identifier ?? null,
    actor: {
      type: row.actorType,
      id: row.actorId ?? null,
      name: row.actorName ?? null,
      profile: row.actorProfile ?? null,
    },
    payload: (row.payload ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
  };
}

function matchesNonDbEventFilters(
  ev: BoardEventView,
  parsed: ParsedBoardEventFilters,
): boolean {
  if (ev.seq <= parsed.afterSeq) return false;

  if (parsed.eventTypes && !parsed.eventTypes.has(ev.type)) {
    return false;
  }

  if (parsed.channelNorm) {
    if (!ev.channel) return false;
    if (parsed.channelNorm.isSubtreePrefix) {
      if (
        ev.channel !== parsed.channelNorm.path &&
        !ev.channel.startsWith(`${parsed.channelNorm.path}/`)
      ) {
        return false;
      }
    } else if (ev.channel !== parsed.channelNorm.path) {
      return false;
    }
  }

  if (parsed.issueUuid) {
    if (!ev.issueId || ev.issueId.toLowerCase() !== parsed.issueUuid) {
      return false;
    }
  } else if (parsed.issueIdentifierUpper) {
    if (
      !ev.identifier ||
      ev.identifier.toUpperCase() !== parsed.issueIdentifierUpper
    ) {
      return false;
    }
  }

  if (parsed.mentionsName) {
    const mentionRegex = new RegExp(
      `(^|\\s)@${escapeRegExp(parsed.mentionsName)}(\\b|$)`,
      "i",
    );
    const candidateTexts = [
      ev.payload.text,
      ev.payload.body,
      ev.payload.title,
      ev.payload.message,
      ev.payload.description,
    ].filter((v): v is string => typeof v === "string");
    if (!candidateTexts.some((txt) => mentionRegex.test(txt))) {
      return false;
    }
  }

  if (parsed.schemaFilter) {
    const blocks = Array.isArray(ev.payload.blocks)
      ? (ev.payload.blocks as Array<Partial<SchemaBlock>>)
      : [];
    const matched = blocks.some(
      (b) =>
        b &&
        b.schema === parsed.schemaFilter!.name &&
        (parsed.schemaFilter!.version === null ||
          b.version === parsed.schemaFilter!.version),
    );
    if (!matched) {
      return false;
    }
  }

  return true;
}

function canBypassEventChannelPrivacy(
  companyId: string,
  actor: HeadlessActorContext,
): boolean {
  return (
    actor.companyId === companyId &&
    (actor.isInstanceAdmin || actor.principalType === "local_trusted")
  );
}

async function canActorAccessEventChannel(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  channelPath: string | null,
  cache?: Map<string, boolean>,
): Promise<boolean> {
  if (!channelPath) return true;
  if (!isChannelAllowedByScopes(actor, channelPath)) return false;
  if (canBypassEventChannelPrivacy(companyId, actor)) {
    return true;
  }

  const cached = cache?.get(channelPath);
  if (cached !== undefined) return cached;

  const [ch] = await db
    .select({
      id: channels.id,
      companyId: channels.companyId,
      visibility: channels.visibility,
      ownerTeamId: channels.ownerTeamId,
      createdByUserId: channels.createdByUserId,
      createdByAgentId: channels.createdByAgentId,
    })
    .from(channels)
    .where(and(eq(channels.companyId, companyId), eq(channels.path, channelPath)))
    .limit(1);

  const allowed = ch ? await canAccessChannel(db, ch, actor) : true;
  cache?.set(channelPath, allowed);
  return allowed;
}

function findHistoricalKvLabelsBeforeLaterChange(
  events: BoardEventView[],
  fromIndex: number,
  issueId: string,
  lookaheadEvents?: BoardEventView[],
): Record<string, string> | undefined {
  for (let j = fromIndex + 1; j < events.length; j += 1) {
    const later = events[j]!;
    if (
      later.type === "labels.changed" &&
      later.issueId === issueId &&
      isStringRecord(later.payload.previous)
    ) {
      return later.payload.previous;
    }
  }
  if (lookaheadEvents) {
    for (let j = 0; j < lookaheadEvents.length; j += 1) {
      const later = lookaheadEvents[j]!;
      if (
        later.type === "labels.changed" &&
        later.issueId === issueId &&
        isStringRecord(later.payload.previous)
      ) {
        return later.payload.previous;
      }
    }
  }
  return undefined;
}

async function loadCurrentIssueLabelSnapshot(
  db: Db,
  issueId: string,
): Promise<IssueLabelSnapshot> {
  const [issueRow] = await db
    .select({ kvLabels: issues.kvLabels })
    .from(issues)
    .where(eq(issues.id, issueId))
    .limit(1);
  const tagRows = await db
    .select({ name: labels.name })
    .from(issueLabels)
    .innerJoin(labels, eq(issueLabels.labelId, labels.id))
    .where(eq(issueLabels.issueId, issueId));
  return {
    kvLabels: (issueRow?.kvLabels ?? {}) as Record<string, string>,
    tagLabels: tagRows.map((t) => t.name),
  };
}

async function eventMatchesLabelFilters(
  db: Db,
  ev: BoardEventView,
  labelExprs: LabelFilterExpr[],
  batchFallbackCache?: IssueLabelCache,
  historicalKvLabelsOverride?: Record<string, string>,
): Promise<boolean> {
  if (ev.type === "labels.changed" && ev.issueId) {
    batchFallbackCache?.delete(ev.issueId);
  }
  if (labelExprs.length === 0) return true;

  let kvLabels =
    extractIssuePayloadKvLabels(ev) ?? historicalKvLabelsOverride ?? null;
  let tagLabels = extractPayloadTagLabels(ev.payload);

  const unresolvedExistsExpr = labelExprs.some(
    (expr) =>
      expr.kind === "exists" &&
      (kvLabels === null ||
        !Object.prototype.hasOwnProperty.call(kvLabels, expr.key)),
  );
  const needsTagLookup = tagLabels === undefined && unresolvedExistsExpr;

  if ((kvLabels === null || needsTagLookup) && ev.issueId) {
    let fallback = batchFallbackCache?.get(ev.issueId);
    if (!fallback) {
      fallback = await loadCurrentIssueLabelSnapshot(db, ev.issueId);
      if (historicalKvLabelsOverride === undefined) {
        batchFallbackCache?.set(ev.issueId, fallback);
      }
    }
    if (kvLabels === null) {
      kvLabels = fallback.kvLabels;
    }
    if (tagLabels === undefined) {
      tagLabels = fallback.tagLabels;
    }
  }

  const effectiveKv = kvLabels ?? {};
  return labelExprs.every((expr) =>
    matchesLabelFilter(effectiveKv, tagLabels, expr),
  );
}

export async function eventMatchesFiltersAndAccess(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  ev: BoardEventView,
  parsed: ParsedBoardEventFilters,
  channelCache?: Map<string, boolean>,
  batchFallbackCache?: IssueLabelCache,
  readableIssueIds?: Set<string>,
  authActor?: AuthorizationActor,
  historicalKvLabelsOverride?: Record<string, string>,
): Promise<boolean> {
  if (!matchesNonDbEventFilters(ev, parsed)) {
    if (ev.type === "labels.changed" && ev.issueId) {
      batchFallbackCache?.delete(ev.issueId);
    }
    return false;
  }
  if (!(await canActorAccessEventChannel(db, companyId, actor, ev.channel, channelCache))) {
    if (ev.type === "labels.changed" && ev.issueId) {
      batchFallbackCache?.delete(ev.issueId);
    }
    return false;
  }
  if (ev.issueId) {
    if (readableIssueIds) {
      if (!readableIssueIds.has(ev.issueId)) {
        if (ev.type === "labels.changed") {
          batchFallbackCache?.delete(ev.issueId);
        }
        return false;
      }
    } else {
      const effectiveAuthActor = authActor ?? buildAuthActorFromHeadless(actor);
      const readCondition = await issueReadSqlCondition(db, effectiveAuthActor);
      const [readable] = await db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.id, ev.issueId),
            readCondition,
          ),
        )
        .limit(1);
      if (!readable) {
        if (ev.type === "labels.changed") {
          batchFallbackCache?.delete(ev.issueId);
        }
        return false;
      }
    }
  }
  return eventMatchesLabelFilters(
    db,
    ev,
    parsed.labelExprs,
    batchFallbackCache,
    historicalKvLabelsOverride,
  );
}

async function prepareBatchAccessMaps(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  events: BoardEventView[],
  parsed: ParsedBoardEventFilters,
  effectiveAuthActor: AuthorizationActor,
  channelCache?: Map<string, boolean>,
): Promise<{
  batchChannelAccess: Map<string, boolean>;
  readableIssueIds: Set<string>;
}> {
  const batchChannelAccess = channelCache ?? new Map<string, boolean>();
  const scopeEligible = events.filter(
    (ev) =>
      matchesNonDbEventFilters(ev, parsed) &&
      (!ev.channel || isChannelAllowedByScopes(actor, ev.channel)),
  );

  if (scopeEligible.length === 0) {
    return { batchChannelAccess, readableIssueIds: new Set() };
  }

  if (canBypassEventChannelPrivacy(companyId, actor)) {
    for (const ev of scopeEligible) {
      if (ev.channel) batchChannelAccess.set(ev.channel, true);
    }
  } else {
    const uncheckedPaths = Array.from(
      new Set(
        scopeEligible
          .map((ev) => ev.channel)
          .filter(
            (ch): ch is string => Boolean(ch) && !batchChannelAccess.has(ch!),
          ),
      ),
    );
    if (uncheckedPaths.length > 0) {
      const chRows = await db
        .select({
          id: channels.id,
          companyId: channels.companyId,
          path: channels.path,
          visibility: channels.visibility,
          ownerTeamId: channels.ownerTeamId,
          createdByUserId: channels.createdByUserId,
          createdByAgentId: channels.createdByAgentId,
        })
        .from(channels)
        .where(
          and(
            eq(channels.companyId, companyId),
            inArray(channels.path, uncheckedPaths),
          ),
        );
      const inaccessibleIds = new Set(
        await findInaccessibleChannelIds(db, companyId, actor, chRows),
      );
      for (const ch of chRows) {
        batchChannelAccess.set(ch.path, !inaccessibleIds.has(ch.id));
      }
      for (const path of uncheckedPaths) {
        if (!batchChannelAccess.has(path)) {
          batchChannelAccess.set(path, true);
        }
      }
    }
  }

  const distinctIssueIds = Array.from(
    new Set(
      scopeEligible
        .filter((ev) => (ev.channel ? batchChannelAccess.get(ev.channel) !== false : true))
        .map((ev) => ev.issueId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const readableIssueIds = new Set<string>();
  if (distinctIssueIds.length > 0) {
    const readCondition = await issueReadSqlCondition(db, effectiveAuthActor);
    const readableRows = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          inArray(issues.id, distinctIssueIds),
          readCondition,
        ),
      );
    for (const r of readableRows) {
      readableIssueIds.add(r.id);
    }
  }

  return { batchChannelAccess, readableIssueIds };
}

export async function filterBoardEventsBatchForSubscriber(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  events: BoardEventView[],
  parsed: ParsedBoardEventFilters,
  authActor?: AuthorizationActor,
  channelCache?: Map<string, boolean>,
  lookaheadEvents?: BoardEventView[],
): Promise<BoardEventView[]> {
  if (events.length === 0) return [];
  const effectiveAuthActor = authActor ?? buildAuthActorFromHeadless(actor);
  const { batchChannelAccess, readableIssueIds } = await prepareBatchAccessMaps(
    db,
    companyId,
    actor,
    events,
    parsed,
    effectiveAuthActor,
    channelCache,
  );
  const batchFallbackCache: IssueLabelCache = new Map();

  const matched: BoardEventView[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const historicalKv =
      parsed.labelExprs.length > 0 &&
      ev.issueId &&
      extractIssuePayloadKvLabels(ev) === null
        ? findHistoricalKvLabelsBeforeLaterChange(
            events,
            i,
            ev.issueId,
            lookaheadEvents,
          )
        : undefined;
    const ok = await eventMatchesFiltersAndAccess(
      db,
      companyId,
      actor,
      ev,
      parsed,
      batchChannelAccess,
      batchFallbackCache,
      readableIssueIds,
      effectiveAuthActor,
      historicalKv,
    );
    if (ok) {
      matched.push(ev);
    }
  }
  return matched;
}

export async function queryBoardEventsAfter(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  filtersOrParsed: BoardEventFilterInput | ParsedBoardEventFilters,
  opts: { limit?: number; authActor?: AuthorizationActor } = {},
): Promise<BoardEventView[]> {
  enforceHeadlessScopes(actor, { action: "events.read" });
  const parsed =
    "afterSeq" in filtersOrParsed
      ? filtersOrParsed
      : parseBoardEventFilters(filtersOrParsed);
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 500);
  const effectiveAuthActor = opts.authActor ?? buildAuthActorFromHeadless(actor);
  const channelCache = new Map<string, boolean>();

  const results: BoardEventView[] = [];
  let cursorSeq = parsed.afterSeq;
  const batchSize = 200;

  while (results.length < limit) {
    const conditions = [
      eq(boardEvents.companyId, companyId),
      gt(boardEvents.seq, cursorSeq),
    ];
    if (parsed.eventTypes && parsed.eventTypes.size > 0) {
      const sqlEventTypes: BoardEventType[] =
        parsed.labelExprs.length > 0 && !parsed.eventTypes.has("labels.changed")
          ? [...parsed.eventTypes, "labels.changed"]
          : Array.from(parsed.eventTypes);
      conditions.push(inArray(boardEvents.eventType, sqlEventTypes));
    }
    if (parsed.issueUuid) {
      conditions.push(eq(boardEvents.issueId, parsed.issueUuid));
    }

    const rows = await db
      .select()
      .from(boardEvents)
      .where(and(...conditions))
      .orderBy(asc(boardEvents.seq))
      .limit(batchSize);

    if (rows.length === 0) break;

    const batchEvents = rows.map(serializeBoardEventRow);
    cursorSeq = Math.max(cursorSeq, batchEvents[batchEvents.length - 1]!.seq);

    const matchedBatch = await filterBoardEventsBatchForSubscriber(
      db,
      companyId,
      actor,
      batchEvents,
      parsed,
      effectiveAuthActor,
      channelCache,
    );
    for (const ev of matchedBatch) {
      results.push(ev);
      if (results.length >= limit) break;
    }

    if (rows.length < batchSize) break;
  }

  return results;
}

export async function waitForBoardEvent(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  filters: BoardEventFilterInput,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    authActor?: AuthorizationActor;
    onResolvedCursor?: (cursor: string) => void;
  } = {},
): Promise<BoardEventView | null> {
  enforceHeadlessScopes(actor, { action: "events.read" });
  const parsed = parseBoardEventFilters(filters);
  const timeoutMs = Math.min(Math.max(0, opts.timeoutMs ?? 30_000), 120_000);
  const effectiveAuthActor = opts.authActor ?? buildAuthActorFromHeadless(actor);
  const channelCache = new Map<string, boolean>();

  const buffered: BoardEventView[] = [];
  let checkingInitial = true;
  let resolveWaiter: ((ev: BoardEventView | null) => void) | null = null;

  const unsubscribe = subscribeCompanyBoardEvents(companyId, (ev) => {
    if (checkingInitial) {
      buffered.push(ev);
      return;
    }
    if (ev.seq <= parsed.afterSeq) return;
    void eventMatchesFiltersAndAccess(
      db,
      companyId,
      actor,
      ev,
      parsed,
      channelCache,
      undefined,
      undefined,
      effectiveAuthActor,
    )
      .then((ok) => {
        if (ok && resolveWaiter) {
          const resolveFn = resolveWaiter;
          resolveWaiter = null;
          resolveFn(ev);
        }
      })
      .catch(() => {});
  });

  try {
    if (parsed.hasExplicitAfter) {
      opts.onResolvedCursor?.(formatEventCursor(parsed.afterSeq));
      const existing = await queryBoardEventsAfter(db, companyId, actor, parsed, {
        limit: 1,
        authActor: effectiveAuthActor,
      });
      if (existing.length > 0) {
        return existing[0]!;
      }
    } else {
      parsed.afterSeq = await getCurrentCompanyMaxEventSeq(db, companyId);
      opts.onResolvedCursor?.(formatEventCursor(parsed.afterSeq));
    }

    while (buffered.length > 0) {
      const ev = buffered.shift()!;
      if (
        await eventMatchesFiltersAndAccess(
          db,
          companyId,
          actor,
          ev,
          parsed,
          channelCache,
          undefined,
          undefined,
          effectiveAuthActor,
        )
      ) {
        return ev;
      }
    }

    if (timeoutMs <= 0 || opts.signal?.aborted) {
      return null;
    }

    return await new Promise<BoardEventView | null>((resolve) => {
      let settled = false;
      const finish = (result: BoardEventView | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolveWaiter = null;
        resolve(result);
      };
      const onAbort = () => finish(null);
      resolveWaiter = finish;
      checkingInitial = false;
      const timer = setTimeout(() => finish(null), timeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    unsubscribe();
  }
}
