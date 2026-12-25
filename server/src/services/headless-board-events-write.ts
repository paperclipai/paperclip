import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { and, asc, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  boardEvents,
  channels,
  issueLabels,
  issues,
  labels,
} from "@paperclipai/db";
import {
  formatEventCursor,
  type BoardEventType,
  type BoardEventView,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { sqlEffectiveLabelKey } from "./issue-visibility.js";
import { publishLiveEvent } from "./live-events.js";

export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

const MAX_SUB_MS_SEQ = 0x3ffffff;
let lastUuidWallMs = -1;
let subMsSeq = 0;

export function mintTimeOrderedUuid(wallMs = Date.now()): string {
  const ms = Math.max(0, Math.floor(wallMs));
  const effectiveMs = Math.max(ms, lastUuidWallMs);
  if (effectiveMs === lastUuidWallMs && subMsSeq < MAX_SUB_MS_SEQ) {
    subMsSeq += 1;
  } else {
    lastUuidWallMs = effectiveMs;
    subMsSeq = 0;
  }

  const timeHighHex = Math.floor(effectiveMs / 0x10000)
    .toString(16)
    .padStart(8, "0");
  const timeLowHex = (effectiveMs & 0xffff).toString(16).padStart(4, "0");
  const versionAndSeqHighHex = (0x4000 | ((subMsSeq >>> 14) & 0x0fff))
    .toString(16)
    .padStart(4, "0");
  const variantAndSeqLowHex = (0x8000 | (subMsSeq & 0x3fff))
    .toString(16)
    .padStart(4, "0");
  const randomTailHex = randomBytes(6).toString("hex");

  return `${timeHighHex}-${timeLowHex}-${versionAndSeqHighHex}-${variantAndSeqLowHex}-${randomTailHex}`;
}

export function forEachPostCommitSafely<T>(
  items: readonly T[],
  publish: (item: T) => void,
  onError: (item: T, err: unknown) => void,
): void {
  for (const item of items) {
    try {
      publish(item);
    } catch (err) {
      onError(item, err);
    }
  }
}

const boardEventEmitter = new EventEmitter();
boardEventEmitter.setMaxListeners(0);

export function subscribeCompanyBoardEvents(
  companyId: string,
  listener: (event: BoardEventView) => void,
): () => void {
  const safeListener = (event: BoardEventView) => {
    try {
      listener(event);
    } catch (err) {
      logger.warn({ err, companyId, seq: event.seq }, "board event listener failed");
    }
  };
  boardEventEmitter.on(companyId, safeListener);
  return () => boardEventEmitter.off(companyId, safeListener);
}

function mapBoardEventTypeToActivityAction(type: BoardEventType): string {
  switch (type) {
    case "interaction.created":
      return "issue.thread_interaction_created";
    case "interaction.resolved":
      return "issue.thread_interaction_resolved";
    case "approval.resolved":
      return "approval.decided";
    default:
      return `board.${type}`;
  }
}

export function buildBoardEventLiveActivityPayload(
  event: BoardEventView,
): Record<string, unknown> {
  const approvalId =
    event.type === "approval.resolved" &&
    typeof event.payload.approvalId === "string"
      ? event.payload.approvalId
      : null;
  const entityType = event.issueId
    ? "issue"
    : event.type === "approval.resolved"
      ? "approval"
      : "channel";
  const entityId = event.issueId ?? approvalId ?? event.channel ?? null;
  const commentId =
    typeof event.payload.commentId === "string" ? event.payload.commentId : null;

  return {
    action: mapBoardEventTypeToActivityAction(event.type),
    entityType,
    entityId,
    actorType: event.actor.type,
    actorId: event.actor.id ?? null,
    details: {
      ...(event.identifier ? { identifier: event.identifier } : {}),
      ...(event.channel ? { channel: event.channel } : {}),
      ...(event.actor.profile ? { actorProfile: event.actor.profile } : {}),
      ...(commentId ? { commentId } : {}),
      boardEventType: event.type,
      boardEventSeq: event.seq,
      boardEventCursor: event.cursor,
      source: "headless",
    },
    boardEventSeq: event.seq,
    boardEventCursor: event.cursor,
    boardEventType: event.type,
    channel: event.channel,
    issueId: event.issueId,
    identifier: event.identifier,
  };
}

export function publishCommittedBoardEvent(event: BoardEventView): void {
  boardEventEmitter.emit(event.companyId, event);
  publishLiveEvent({
    companyId: event.companyId,
    type: "activity.logged",
    payload: buildBoardEventLiveActivityPayload(event),
  });
}

const CHANNEL_ACTIVITY_DEBOUNCE_MS = 250;

export async function touchChannelsLastActivity(
  dbOrTx: DbOrTx,
  channelIds: Array<string | null | undefined>,
  now: Date,
): Promise<void> {
  const uniqueIds = Array.from(
    new Set(channelIds.filter((id): id is string => Boolean(id))),
  ).sort();
  if (uniqueIds.length === 0) return;

  const cutoff = new Date(now.getTime() - CHANNEL_ACTIVITY_DEBOUNCE_MS);
  if (uniqueIds.length === 1) {
    await dbOrTx
      .update(channels)
      .set({ lastActivityAt: now, updatedAt: now })
      .where(and(eq(channels.id, uniqueIds[0]!), lt(channels.lastActivityAt, cutoff)));
    return;
  }

  const staleChannels = await dbOrTx
    .select({ id: channels.id })
    .from(channels)
    .where(and(inArray(channels.id, uniqueIds), lt(channels.lastActivityAt, cutoff)))
    .orderBy(asc(channels.id))
    .for("no key update");
  if (staleChannels.length > 0) {
    await dbOrTx
      .update(channels)
      .set({ lastActivityAt: now, updatedAt: now })
      .where(
        inArray(
          channels.id,
          staleChannels.map((ch) => ch.id),
        ),
      );
  }
}

function isPlainObjectRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export interface AppendBoardEventActor {
  principalType: "local_trusted" | "user" | "agent" | "system";
  userId?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  actorProfile?: string | null;
}

export interface AppendBoardEventInput {
  companyId: string;
  type: BoardEventType;
  channelId?: string | null;
  channelPath?: string | null;
  issueId?: string | null;
  identifier?: string | null;
  actor: AppendBoardEventActor;
  payload?: Record<string, unknown>;
}

export async function appendBoardEvents(
  dbOrTx: DbOrTx,
  inputs: AppendBoardEventInput[],
): Promise<BoardEventView[]> {
  if (inputs.length === 0) return [];
  const companyId = inputs[0]!.companyId;

  const prepared = inputs.map((input, idx) => {
    if (input.companyId !== companyId) {
      throw new Error("appendBoardEvents requires all events to share companyId");
    }
    const actorType: "user" | "agent" | "system" =
      input.actor.principalType === "agent"
        ? "agent"
        : input.actor.principalType === "system"
          ? "system"
          : "user";
    const actorId =
      input.actor.principalType === "agent"
        ? input.actor.agentId ?? null
        : input.actor.principalType === "system"
          ? "system"
          : input.actor.userId ?? null;
    const actorName =
      input.actor.principalType === "agent"
        ? input.actor.agentName ?? null
        : null;
    const actorProfile = input.actor.actorProfile ?? null;
    const payloadObj = input.payload ?? {};
    const payloadJson = JSON.stringify(payloadObj);
    const issueIdVal = input.issueId ?? null;

    const hasExplicitIssueKv =
      isPlainObjectRecord(payloadObj.kvLabels) ||
      (input.type === "labels.changed" && isPlainObjectRecord(payloadObj.current)) ||
      ((input.type === "thread.posted" ||
        input.type === "task.created" ||
        input.type === "task.ready") &&
        isPlainObjectRecord(payloadObj.labels));
    const hasExplicitTagLabels = Array.isArray(payloadObj.tagLabels);

    let payloadExpr: SQL = sql`${payloadJson}::jsonb`;
    if (issueIdVal && (!hasExplicitIssueKv || !hasExplicitTagLabels)) {
      const effectiveKeySql = sqlEffectiveLabelKey();
      const kvSelectSql = sql`coalesce((
        select coalesce((
          select jsonb_object_agg(${effectiveKeySql}, '')
          from ${issueLabels} il
          inner join ${labels} l on l.id = il.label_id
          where il.issue_id = i.id and il.company_id = i.company_id
            and (l.label_value is null or l.label_value = '')
        ), '{}'::jsonb) || i.kv_labels
        from ${issues} i
        where i.id = ${issueIdVal}::uuid and i.company_id = ${input.companyId}::uuid
      ), '{}'::jsonb)`;
      const tagSelectSql = sql`coalesce((
        select jsonb_agg(tag_name order by tag_name)
        from (
          select e.key as tag_name
          from ${issues} i, jsonb_each_text(i.kv_labels) as e(key, val)
          where i.id = ${issueIdVal}::uuid and i.company_id = ${input.companyId}::uuid
            and e.val = '' and e.key not like 'paperclip.%'
          union
          select ${effectiveKeySql} as tag_name
          from ${issueLabels} il
          inner join ${labels} l on l.id = il.label_id
          inner join ${issues} i on i.id = il.issue_id
          where il.issue_id = ${issueIdVal}::uuid and il.company_id = ${input.companyId}::uuid
            and (l.label_value is null or l.label_value = '')
            and not jsonb_exists(i.kv_labels, ${effectiveKeySql})
        ) unified_tags
      ), '[]'::jsonb)`;
      if (!hasExplicitIssueKv && !hasExplicitTagLabels) {
        payloadExpr = sql`(${payloadJson}::jsonb || jsonb_build_object('kvLabels', ${kvSelectSql}, 'tagLabels', ${tagSelectSql}))`;
      } else if (!hasExplicitIssueKv) {
        payloadExpr = sql`(${payloadJson}::jsonb || jsonb_build_object('kvLabels', ${kvSelectSql}))`;
      } else {
        payloadExpr = sql`(${payloadJson}::jsonb || jsonb_build_object('tagLabels', ${tagSelectSql}))`;
      }
    }

    const rowSql = sql`(
      ${idx}::int,
      ${input.companyId}::uuid,
      ${input.type}::text,
      ${input.channelId ?? null}::uuid,
      ${input.channelPath ?? null}::text,
      ${issueIdVal}::uuid,
      ${input.identifier ?? null}::text,
      ${actorType}::text,
      ${actorId}::text,
      ${actorName}::text,
      ${actorProfile}::text,
      ${payloadExpr}::jsonb
    )`;

    return {
      input,
      issueIdVal,
      actorType,
      actorId,
      actorName,
      actorProfile,
      payloadObj,
      payloadExpr,
      rowSql,
    };
  });

  const insertedRows =
    prepared.length === 1
      ? await dbOrTx.execute<{
          seq: string | number;
          created_at: Date | string;
          payload: Record<string, unknown> | string;
        }>(sql`
          INSERT INTO ${boardEvents} (
            ${sql.raw(boardEvents.companyId.name)},
            ${sql.raw(boardEvents.eventType.name)},
            ${sql.raw(boardEvents.channelId.name)},
            ${sql.raw(boardEvents.channelPath.name)},
            ${sql.raw(boardEvents.issueId.name)},
            ${sql.raw(boardEvents.identifier.name)},
            ${sql.raw(boardEvents.actorType.name)},
            ${sql.raw(boardEvents.actorId.name)},
            ${sql.raw(boardEvents.actorName.name)},
            ${sql.raw(boardEvents.actorProfile.name)},
            ${sql.raw(boardEvents.payload.name)}
          )
          SELECT
            ${companyId}::uuid,
            ${prepared[0]!.input.type},
            ${prepared[0]!.input.channelId ?? null}::uuid,
            ${prepared[0]!.input.channelPath ?? null},
            ${prepared[0]!.issueIdVal}::uuid,
            ${prepared[0]!.input.identifier ?? null},
            ${prepared[0]!.actorType},
            ${prepared[0]!.actorId},
            ${prepared[0]!.actorName},
            ${prepared[0]!.actorProfile},
            ${prepared[0]!.payloadExpr}
          FROM (
            SELECT pg_advisory_xact_lock(hashtext('board_events'), hashtext(${companyId}))
          ) AS _lock
          RETURNING
            ${sql.raw(boardEvents.seq.name)},
            ${sql.raw(boardEvents.createdAt.name)},
            ${sql.raw(boardEvents.payload.name)}
        `)
      : await dbOrTx.execute<{
          seq: string | number;
          created_at: Date | string;
          payload: Record<string, unknown> | string;
        }>(sql`
          INSERT INTO ${boardEvents} (
            ${sql.raw(boardEvents.companyId.name)},
            ${sql.raw(boardEvents.eventType.name)},
            ${sql.raw(boardEvents.channelId.name)},
            ${sql.raw(boardEvents.channelPath.name)},
            ${sql.raw(boardEvents.issueId.name)},
            ${sql.raw(boardEvents.identifier.name)},
            ${sql.raw(boardEvents.actorType.name)},
            ${sql.raw(boardEvents.actorId.name)},
            ${sql.raw(boardEvents.actorName.name)},
            ${sql.raw(boardEvents.actorProfile.name)},
            ${sql.raw(boardEvents.payload.name)}
          )
          SELECT
            v.company_id,
            v.event_type,
            v.channel_id,
            v.channel_path,
            v.issue_id,
            v.identifier,
            v.actor_type,
            v.actor_id,
            v.actor_name,
            v.actor_profile,
            v.payload
          FROM (
            SELECT pg_advisory_xact_lock(hashtext('board_events'), hashtext(${companyId}))
          ) AS _lock
          CROSS JOIN (
            VALUES ${sql.join(
              prepared.map((p) => p.rowSql),
              sql`, `,
            )}
          ) AS v(
            ord,
            company_id,
            event_type,
            channel_id,
            channel_path,
            issue_id,
            identifier,
            actor_type,
            actor_id,
            actor_name,
            actor_profile,
            payload
          )
          ORDER BY v.ord ASC
          RETURNING
            ${sql.raw(boardEvents.seq.name)},
            ${sql.raw(boardEvents.createdAt.name)},
            ${sql.raw(boardEvents.payload.name)}
        `);

  const orderedInserted =
    insertedRows.length <= 1
      ? insertedRows
      : [...insertedRows].sort((a, b) => Number(a.seq) - Number(b.seq));

  if (orderedInserted.length !== prepared.length) {
    throw new Error(
      `appendBoardEvents expected ${prepared.length} returned rows, got ${orderedInserted.length}`,
    );
  }

  return prepared.map((meta, idx) => {
    const inserted = orderedInserted[idx]!;
    const seq = Number(inserted.seq);
    const createdAtIso =
      inserted.created_at instanceof Date
        ? inserted.created_at.toISOString()
        : new Date(inserted.created_at).toISOString();
    const persistedPayload: Record<string, unknown> =
      typeof inserted.payload === "string"
        ? (JSON.parse(inserted.payload) as Record<string, unknown>)
        : isPlainObjectRecord(inserted.payload)
          ? inserted.payload
          : meta.payloadObj;
    return {
      cursor: formatEventCursor(seq),
      seq,
      type: meta.input.type,
      companyId: meta.input.companyId,
      channel: meta.input.channelPath ?? null,
      issueId: meta.issueIdVal,
      identifier: meta.input.identifier ?? null,
      actor: {
        type: meta.actorType,
        id: meta.actorId,
        name: meta.actorName,
        profile: meta.actorProfile,
      },
      payload: persistedPayload,
      createdAt: createdAtIso,
    };
  });
}

export async function appendBoardEvent(
  dbOrTx: DbOrTx,
  input: AppendBoardEventInput,
): Promise<BoardEventView> {
  const [single] = await appendBoardEvents(dbOrTx, [input]);
  return single!;
}

export async function getLatestCompanyEventCursor(
  dbOrTx: DbOrTx,
  companyId: string,
): Promise<string> {
  const [latest] = await dbOrTx
    .select({ seq: boardEvents.seq })
    .from(boardEvents)
    .where(eq(boardEvents.companyId, companyId))
    .orderBy(desc(boardEvents.seq))
    .limit(1);
  return formatEventCursor(latest ? Number(latest.seq) : 0);
}
