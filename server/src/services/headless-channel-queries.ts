import { eq, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { channels, companies } from "@paperclipai/db";
import type { ChannelQueueConfig, ChannelView } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { normalizeChannelPathOrThrow } from "./headless-channel-write-helpers.js";
import {
  enforceHeadlessScopes,
  escapeSqlLikePattern,
  type DbOrTx,
  type HeadlessActorContext,
} from "./headless-common.js";
import { listIssueDependencyReadinessMap } from "./issues.js";

interface ChannelCountAggRow {
  channelId: string;
  threadCount: number;
  openTaskCount: number;
  definitelyReadyCount: number;
  ambiguousReadyIssueIds: string[] | string | null;
}

interface ChannelListQueryRow {
  id: string | null;
  companyId: string | null;
  path: string | null;
  description: string | null;
  visibility: string | null;
  defaultProjectId: string | null;
  queueConfig: ChannelQueueConfig | string | null;
  lastActivityAt: Date | string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  threadCount: number;
  openTaskCount: number;
  definitelyReadyCount: number;
  ambiguousReadyIssueIds: string[] | string | null;
}

function extractExecuteRows<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === "object" && Array.isArray((raw as { rows?: unknown }).rows)) {
    return (raw as { rows: T[] }).rows;
  }
  return [];
}

function parseUuidArray(value: string[] | string | null | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter((id): id is string => Boolean(id));
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  const inner = trimmed.slice(1, -1);
  if (!inner) return [];
  return inner.split(",").map((part) => part.trim()).filter(Boolean);
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseQueueConfig(value: ChannelQueueConfig | string | null | undefined): ChannelQueueConfig {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? (parsed as ChannelQueueConfig) : {};
    } catch {
      return {};
    }
  }
  return value;
}

function buildChannelCountsCtesSql(
  companyId: string,
  channelSourceSql: SQL,
): SQL {
  return sql`
    channel_issues AS MATERIALIZED (
      SELECT
        i.id,
        i.channel_id,
        i.status,
        (
          i.status = 'todo'
          AND i.assignee_agent_id IS NULL
          AND i.assignee_user_id IS NULL
          AND i.conversation_agent_id IS NULL
        ) AS is_candidate_ready
      FROM (${channelSourceSql}) vc
      INNER JOIN LATERAL (
        SELECT
          iss.id,
          iss.channel_id,
          iss.status,
          iss.assignee_agent_id,
          iss.assignee_user_id,
          iss.conversation_agent_id
        FROM issues iss
        WHERE iss.company_id = ${companyId}::uuid
          AND iss.channel_id = vc.id
          AND iss.hidden_at IS NULL
      ) i ON true
    ),
    candidate_blockers AS (
      SELECT
        r.related_issue_id AS issue_id,
        bool_or(b.status <> 'done') AS has_open_blocker,
        bool_or(b.status = 'done' AND b.execution_workspace_id IS NOT NULL) AS has_ws_done_blocker
      FROM issue_relations r
      INNER JOIN issues b ON b.id = r.issue_id
      WHERE r.company_id = ${companyId}::uuid
        AND r.type = 'blocks'
        AND r.related_issue_id IN (
          SELECT id FROM channel_issues WHERE is_candidate_ready
        )
      GROUP BY r.related_issue_id
    ),
    channel_counts AS (
      SELECT
        ci.channel_id,
        count(*)::int AS thread_count,
        count(*) FILTER (
          WHERE ci.status IN ('todo', 'in_progress', 'in_review', 'blocked')
        )::int AS open_task_count,
        count(*) FILTER (
          WHERE ci.is_candidate_ready
            AND COALESCE(cb.has_open_blocker, false) = false
            AND COALESCE(cb.has_ws_done_blocker, false) = false
        )::int AS definitely_ready_count,
        COALESCE(
          array_agg(ci.id) FILTER (
            WHERE ci.is_candidate_ready
              AND COALESCE(cb.has_open_blocker, false) = false
              AND COALESCE(cb.has_ws_done_blocker, false) = true
          ),
          ARRAY[]::uuid[]
        ) AS ambiguous_ready_issue_ids
      FROM channel_issues ci
      LEFT JOIN candidate_blockers cb ON cb.issue_id = ci.id
      GROUP BY ci.channel_id
    )
  `;
}

function buildChannelPrivacySqlCondition(
  companyId: string,
  actor: HeadlessActorContext,
): SQL | null {
  if (actor.isInstanceAdmin || actor.principalType === "local_trusted") {
    return null;
  }
  const branches: SQL[] = [sql`c.visibility <> 'private'`];
  if (actor.agentId) {
    branches.push(sql`c.created_by_agent_id = ${actor.agentId}::uuid`);
  }
  if (actor.userId) {
    branches.push(sql`c.created_by_user_id = ${actor.userId}`);
  }
  const subjectBranches: SQL[] = [];
  if (actor.agentId) {
    subjectBranches.push(
      sql`(cam.subject_type = 'agent' AND cam.subject_id = ${actor.agentId})`,
    );
  }
  if (actor.userId) {
    subjectBranches.push(
      sql`(cam.subject_type = 'user' AND cam.subject_id = ${actor.userId})`,
    );
  }
  if (subjectBranches.length > 0) {
    const subjectCondition =
      subjectBranches.length === 1
        ? subjectBranches[0]!
        : sql`(${sql.join(subjectBranches, sql` OR `)})`;
    branches.push(sql`EXISTS (
      SELECT 1
      FROM channel_access_members cam
      WHERE cam.company_id = ${companyId}::uuid
        AND cam.channel_id = c.id
        AND ${subjectCondition}
    )`);
  }
  return sql`(${sql.join(branches, sql` OR `)})`;
}

function buildChannelScopeSqlCondition(
  actor: Pick<HeadlessActorContext, "scopes">,
): SQL | null {
  const patterns = actor.scopes?.channels;
  if (!patterns) return null;
  if (patterns.length === 0) return sql`false`;

  const branches: SQL[] = [];
  for (const rawPattern of patterns) {
    const trimmed = rawPattern.trim().toLowerCase().replace(/^#/, "");
    if (trimmed === "*" || trimmed === "**") {
      return null;
    }
    if (trimmed.endsWith("/*") || trimmed.endsWith("/")) {
      const base = trimmed.replace(/\/\*?$/, "");
      const likePattern = `${escapeSqlLikePattern(base)}/%`;
      branches.push(
        sql`(c.path = ${base} OR c.path LIKE ${likePattern} ESCAPE '\\')`,
      );
    } else {
      branches.push(sql`c.path = ${trimmed}`);
    }
  }

  return branches.length === 1
    ? branches[0]!
    : sql`(${sql.join(branches, sql` OR `)})`;
}

async function resolveAmbiguousReadyCounts(
  dbOrTx: DbOrTx,
  companyId: string,
  entries: Array<{ channelId: string; ambiguousIds: string[] }>,
): Promise<Map<string, number>> {
  const readyByChannel = new Map<string, number>();
  const allAmbiguousIds: string[] = [];
  for (const entry of entries) {
    for (const issueId of entry.ambiguousIds) {
      allAmbiguousIds.push(issueId);
    }
  }
  if (allAmbiguousIds.length === 0) return readyByChannel;

  const readinessMap = await listIssueDependencyReadinessMap(
    dbOrTx as unknown as Db,
    companyId,
    allAmbiguousIds,
    false,
  );
  for (const entry of entries) {
    let extraReady = 0;
    for (const issueId of entry.ambiguousIds) {
      const readiness = readinessMap.get(issueId);
      if (!readiness || readiness.isDependencyReady) {
        extraReady += 1;
      }
    }
    if (extraReady > 0) {
      readyByChannel.set(entry.channelId, extraReady);
    }
  }
  return readyByChannel;
}

async function assertCompanyExists(db: Db, companyId: string): Promise<void> {
  const [company] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  if (!company) {
    throw notFound("Company not found");
  }
}

export async function buildChannelViewsQuery(
  dbOrTx: DbOrTx,
  companyId: string,
  channelRows: Array<typeof channels.$inferSelect>,
): Promise<ChannelView[]> {
  if (channelRows.length === 0) return [];

  const channelValues = sql.join(
    channelRows.map((c) => sql`(${c.id}::uuid)`),
    sql`, `,
  );
  const ctesSql = buildChannelCountsCtesSql(
    companyId,
    sql`SELECT v.id FROM (VALUES ${channelValues}) AS v(id)`,
  );

  const rawAgg = await dbOrTx.execute(sql`
    WITH ${ctesSql}
    SELECT
      cc.channel_id AS "channelId",
      cc.thread_count AS "threadCount",
      cc.open_task_count AS "openTaskCount",
      cc.definitely_ready_count AS "definitelyReadyCount",
      cc.ambiguous_ready_issue_ids AS "ambiguousReadyIssueIds"
    FROM channel_counts cc
  `);

  const aggRows = extractExecuteRows<ChannelCountAggRow>(rawAgg);
  const counts = new Map<
    string,
    { threadCount: number; openTaskCount: number; readyTaskCount: number }
  >();
  const ambiguousEntries: Array<{ channelId: string; ambiguousIds: string[] }> = [];

  for (const row of aggRows) {
    counts.set(row.channelId, {
      threadCount: Number(row.threadCount ?? 0),
      openTaskCount: Number(row.openTaskCount ?? 0),
      readyTaskCount: Number(row.definitelyReadyCount ?? 0),
    });
    const ambiguousIds = parseUuidArray(row.ambiguousReadyIssueIds);
    if (ambiguousIds.length > 0) {
      ambiguousEntries.push({ channelId: row.channelId, ambiguousIds });
    }
  }

  if (ambiguousEntries.length > 0) {
    const extraReadyByChannel = await resolveAmbiguousReadyCounts(
      dbOrTx,
      companyId,
      ambiguousEntries,
    );
    for (const [chId, extra] of extraReadyByChannel) {
      const existing = counts.get(chId);
      if (existing) {
        existing.readyTaskCount += extra;
      }
    }
  }

  return channelRows.map((ch) => {
    const c = counts.get(ch.id) ?? {
      threadCount: 0,
      openTaskCount: 0,
      readyTaskCount: 0,
    };
    return {
      id: ch.id,
      companyId: ch.companyId,
      path: ch.path,
      description: ch.description ?? null,
      visibility: ch.visibility,
      defaultProjectId: ch.defaultProjectId ?? null,
      queueConfig: (ch.queueConfig ?? {}) as ChannelQueueConfig,
      threadCount: c.threadCount,
      openTaskCount: c.openTaskCount,
      readyTaskCount: c.readyTaskCount,
      lastActivityAt: ch.lastActivityAt.toISOString(),
      createdAt: ch.createdAt.toISOString(),
      updatedAt: ch.updatedAt.toISOString(),
    };
  });
}

export async function listChannelViewsQuery(
  db: Db,
  companyId: string,
  actor: HeadlessActorContext,
  prefix?: string,
  opts?: { verifyCompanyExists?: boolean },
): Promise<ChannelView[]> {
  enforceHeadlessScopes(actor, { action: "read" });

  let normalizedPrefix: string | null = null;
  if (prefix && prefix.trim().length > 0) {
    try {
      normalizedPrefix = normalizeChannelPathOrThrow(prefix, {
        allowSubtreePrefix: true,
      }).path;
    } catch (err) {
      if (opts?.verifyCompanyExists) {
        await assertCompanyExists(db, companyId);
      }
      throw err;
    }
  }

  if (actor.companyId !== companyId) {
    if (opts?.verifyCompanyExists) {
      await assertCompanyExists(db, companyId);
    }
    return [];
  }

  const channelFilters: SQL[] = [sql`c.archived_at IS NULL`];
  if (!opts?.verifyCompanyExists) {
    channelFilters.unshift(sql`c.company_id = ${companyId}::uuid`);
  }

  if (normalizedPrefix) {
    const likePattern = `${escapeSqlLikePattern(normalizedPrefix)}/%`;
    channelFilters.push(
      sql`(c.path = ${normalizedPrefix} OR c.path LIKE ${likePattern} ESCAPE '\\')`,
    );
  }

  const scopeCondition = buildChannelScopeSqlCondition(actor);
  if (scopeCondition) {
    channelFilters.push(scopeCondition);
  }

  const privacyCondition = buildChannelPrivacySqlCondition(companyId, actor);
  if (privacyCondition) {
    channelFilters.push(privacyCondition);
  }

  const channelWhereSql = sql.join(channelFilters, sql` AND `);
  const countsCtesSql = buildChannelCountsCtesSql(
    companyId,
    sql`SELECT id FROM visible_channels`,
  );

  const visibleChannelsSelectSql = opts?.verifyCompanyExists
    ? sql`
        target_company AS (
          SELECT id FROM companies WHERE id = ${companyId}::uuid
        ),
        visible_channels AS MATERIALIZED (
          SELECT
            c.id,
            c.company_id,
            c.path,
            c.description,
            c.visibility,
            c.default_project_id,
            c.queue_config,
            c.last_activity_at,
            c.created_at,
            c.updated_at
          FROM target_company tc
          INNER JOIN channels c ON c.company_id = tc.id
          WHERE ${channelWhereSql}
        )
      `
    : sql`
        visible_channels AS MATERIALIZED (
          SELECT
            c.id,
            c.company_id,
            c.path,
            c.description,
            c.visibility,
            c.default_project_id,
            c.queue_config,
            c.last_activity_at,
            c.created_at,
            c.updated_at
          FROM channels c
          WHERE ${channelWhereSql}
        )
      `;

  const fromSql = opts?.verifyCompanyExists
    ? sql`FROM target_company tc LEFT JOIN visible_channels c ON true`
    : sql`FROM visible_channels c`;

  const rawResult = await db.execute(sql`
    WITH ${visibleChannelsSelectSql},
    ${countsCtesSql}
    SELECT
      c.id,
      c.company_id AS "companyId",
      c.path,
      c.description,
      c.visibility,
      c.default_project_id AS "defaultProjectId",
      c.queue_config AS "queueConfig",
      c.last_activity_at AS "lastActivityAt",
      c.created_at AS "createdAt",
      c.updated_at AS "updatedAt",
      COALESCE(counts.thread_count, 0)::int AS "threadCount",
      COALESCE(counts.open_task_count, 0)::int AS "openTaskCount",
      COALESCE(counts.definitely_ready_count, 0)::int AS "definitelyReadyCount",
      COALESCE(counts.ambiguous_ready_issue_ids, ARRAY[]::uuid[]) AS "ambiguousReadyIssueIds"
    ${fromSql}
    LEFT JOIN channel_counts counts ON counts.channel_id = c.id
    ORDER BY c.path ASC
  `);

  const rows = extractExecuteRows<ChannelListQueryRow>(rawResult);
  if (opts?.verifyCompanyExists && rows.length === 0) {
    throw notFound("Company not found");
  }

  const validRows = rows.filter(
    (
      row,
    ): row is ChannelListQueryRow & {
      id: string;
      companyId: string;
      path: string;
      visibility: string;
      lastActivityAt: Date | string;
      createdAt: Date | string;
      updatedAt: Date | string;
    } => Boolean(row.id && row.path),
  );
  if (validRows.length === 0) return [];

  const ambiguousEntries: Array<{ channelId: string; ambiguousIds: string[] }> = [];
  for (const row of validRows) {
    const ambiguousIds = parseUuidArray(row.ambiguousReadyIssueIds);
    if (ambiguousIds.length > 0) {
      ambiguousEntries.push({ channelId: row.id, ambiguousIds });
    }
  }

  const extraReadyByChannel =
    ambiguousEntries.length > 0
      ? await resolveAmbiguousReadyCounts(db, companyId, ambiguousEntries)
      : new Map<string, number>();

  return validRows.map((row) => ({
    id: row.id,
    companyId: row.companyId,
    path: row.path,
    description: row.description ?? null,
    visibility: row.visibility as ChannelView["visibility"],
    defaultProjectId: row.defaultProjectId ?? null,
    queueConfig: parseQueueConfig(row.queueConfig),
    threadCount: Number(row.threadCount ?? 0),
    openTaskCount: Number(row.openTaskCount ?? 0),
    readyTaskCount:
      Number(row.definitelyReadyCount ?? 0) +
      (extraReadyByChannel.get(row.id) ?? 0),
    lastActivityAt: toIsoTimestamp(row.lastActivityAt),
    createdAt: toIsoTimestamp(row.createdAt),
    updatedAt: toIsoTimestamp(row.updatedAt),
  }));
}
