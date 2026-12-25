import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { projectInstanceSecretService, type ProjectSecretSnapshot } from "./project-instance-secrets.js";
import { publishActivity, type ActivityPublication } from "./activity-log.js";
import { pluginCompanySettings, pluginLifecycleAcknowledgments, pluginLifecycleResourceCursors, plugins, resourceLifecycleEvents, type Db } from "@paperclipai/db";
import type { ResourceLifecycleEvent } from "@paperclipai/plugin-sdk";
import { z } from "zod";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";

type ResourceType = ResourceLifecycleEvent["resourceType"];

const SETTLED_ACK_PRUNE_BATCH_SIZE = 1000;
const pruneScanAfterEventIdByPlugin = new Map<string, number>();

function advancePruneScanCursor(pluginId: string, candidateCount: number, maxCandidateEventId: number | null) {
  if (candidateCount >= SETTLED_ACK_PRUNE_BATCH_SIZE && maxCandidateEventId !== null) {
    pruneScanAfterEventIdByPlugin.set(pluginId, maxCandidateEventId);
  } else if (candidateCount > 0 || pruneScanAfterEventIdByPlugin.has(pluginId)) {
    pruneScanAfterEventIdByPlugin.delete(pluginId);
  }
}

const companyIdSchema = z.string().uuid();

function assertCompanyId(companyId: string) {
  if (!companyIdSchema.safeParse(companyId).success) throw badRequest("companyId must be a UUID");
}

function parseEventId(eventId: string): number {
  if (typeof eventId !== "string" || !/^[1-9]\d*$/.test(eventId) || !Number.isSafeInteger(Number(eventId))) {
    throw badRequest("Invalid lifecycle event id");
  }
  return Number(eventId);
}

/**
 * Durable delivery inbox. Provider work stays outside tenant transactions.
 *
 * Progress for each resource stream has two parts. The resource cursor says that every event of
 * the stream at or below `acknowledged_through_id` is acknowledged. Rows in
 * `plugin_lifecycle_acknowledgments` record each acknowledgment, including those above the
 * cursor, such as one written by an earlier release. An event is acknowledged when either part
 * says so. Writers record a resource's events while they hold that resource's row lock, so an
 * event that commits later for the same resource always has a higher id than the cursor.
 */
export function pluginLifecycleInbox(db: Db, pluginId: string) {
  const acknowledged = (event: SQL, through?: SQL) => sql`EXISTS (
    SELECT 1 FROM plugin_lifecycle_acknowledgments ack
    WHERE ack.plugin_id = ${pluginId}
      AND ack.event_id = ${event}${through ? sql` AND ack.event_id > ${through}` : sql``})`;
  const unacknowledgedCreation = (companyId: string, type: SQL, resource: SQL, through: SQL) => sql`
    SELECT e.id FROM resource_lifecycle_events e
    WHERE e.company_id = ${companyId} AND e.resource_type = ${type} AND e.resource_id = ${resource}
      AND e.action = 'create' AND e.id > ${through} AND NOT ${acknowledged(sql`e.id`, through)}`;
  async function pruneSettledAcknowledgments(database: Db, upperBoundEventId: number) {
    const afterEventId = pruneScanAfterEventIdByPlugin.get(pluginId) ?? 0;
    const [scan] = await database.execute<{ candidateCount: number; maxCandidateEventId: string | number | null }>(sql`
      WITH candidates AS (
        SELECT ack.event_id
        FROM plugin_lifecycle_acknowledgments ack
        WHERE ack.plugin_id = ${pluginId}::uuid
          AND ack.event_id > ${afterEventId}
          AND ack.event_id <= ${upperBoundEventId}
        ORDER BY ack.event_id
        LIMIT ${SETTLED_ACK_PRUNE_BATCH_SIZE}
      ),
      pruned AS (
        DELETE FROM plugin_lifecycle_acknowledgments
        WHERE plugin_id = ${pluginId}::uuid
          AND event_id IN (
            SELECT cand.event_id
            FROM candidates cand
            JOIN resource_lifecycle_events e
              ON e.id = cand.event_id
            JOIN plugin_lifecycle_resource_cursors c
              ON c.plugin_id = ${pluginId}::uuid
             AND c.company_id = e.company_id
             AND c.resource_type = e.resource_type
             AND c.resource_id = e.resource_id
            WHERE cand.event_id <= c.acknowledged_through_id
          )
      )
      SELECT
        count(*)::int AS "candidateCount",
        MAX(event_id) AS "maxCandidateEventId"
      FROM candidates`);
    advancePruneScanCursor(
      pluginId,
      Number(scan?.candidateCount ?? 0),
      scan?.maxCandidateEventId == null ? null : Number(scan.maxCandidateEventId),
    );
  }

  /**
   * Ids of each resource's deliverable head: its unacknowledged creation, else its oldest
   * unacknowledged transition. A backward loose index scan visits each resource stream once and
   * reads its latest event id. A stream whose latest event is at or below its cursor is settled,
   * so only streams with newer events are probed. Cost follows the number of resource streams
   * and pending events, not the length of acknowledged history.
   */
  function heads(companyId: string, types: ResourceType[]) {
    // A manifest may repeat a type. Duplicate streams would repeat heads and shorten the page.
    const typeArray = sql`ARRAY[${sql.join([...new Set(types)].map(type => sql`${type}`), sql`, `)}]::text[]`;
    const through = sql`COALESCE(stream_cursor.acknowledged_through_id, 0)`;
    return sql`
      WITH RECURSIVE streams(resource_type, resource_id, last_id) AS (
        SELECT t.resource_type, first_stream.resource_id, first_stream.id FROM unnest(${typeArray}) AS t(resource_type)
        CROSS JOIN LATERAL (
          SELECT e.resource_id, e.id FROM resource_lifecycle_events e
          WHERE e.company_id = ${companyId} AND e.resource_type = t.resource_type
          ORDER BY e.resource_id DESC, e.id DESC LIMIT 1) first_stream
        UNION ALL
        SELECT s.resource_type, next_stream.resource_id, next_stream.id FROM streams s
        CROSS JOIN LATERAL (
          SELECT e.resource_id, e.id FROM resource_lifecycle_events e
          WHERE e.company_id = ${companyId} AND e.resource_type = s.resource_type AND e.resource_id < s.resource_id
          ORDER BY e.resource_id DESC, e.id DESC LIMIT 1) next_stream
      )
      SELECT head.id FROM streams s
      LEFT JOIN plugin_lifecycle_resource_cursors stream_cursor ON stream_cursor.plugin_id = ${pluginId}
        AND stream_cursor.company_id = ${companyId} AND stream_cursor.resource_type = s.resource_type
        AND stream_cursor.resource_id = s.resource_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          (${unacknowledgedCreation(companyId, sql`s.resource_type`, sql`s.resource_id`, through)}),
          (SELECT e.id FROM resource_lifecycle_events e
            WHERE e.company_id = ${companyId} AND e.resource_type = s.resource_type AND e.resource_id = s.resource_id
              AND e.id > ${through} AND e.action <> 'create' AND NOT ${acknowledged(sql`e.id`, through)}
            ORDER BY e.id LIMIT 1)) AS id
        -- Keep the head probes evaluated once per stream.
        OFFSET 0
      ) head
      WHERE s.last_id > ${through} AND head.id IS NOT NULL`;
  }

  async function assertAvailable(database: Db, companyId: string) {
    assertCompanyId(companyId);
    const [row] = await database
      .select({ status: plugins.status, enabled: pluginCompanySettings.enabled })
      .from(plugins)
      .leftJoin(
        pluginCompanySettings,
        and(eq(pluginCompanySettings.pluginId, plugins.id), eq(pluginCompanySettings.companyId, companyId)),
      )
      .where(eq(plugins.id, pluginId));
    if (row?.status !== "ready" || row?.enabled === false) throw forbidden("Plugin is not enabled for this company");
  }

  return {
    async list(companyId: string, limit = 50, afterId?: string, resourceTypes?: ResourceType[]): Promise<ResourceLifecycleEvent[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("limit must be an integer from 1 to 100");
      if (afterId !== undefined && (typeof afterId !== "string" || !/^[1-9]\d*$/.test(afterId) || !Number.isSafeInteger(Number(afterId)))) throw badRequest("Invalid lifecycle page id");
      await assertAvailable(db, companyId);
      const page = sql`SELECT page.id FROM (${heads(companyId, resourceTypes ?? ["agent", "project"])}) page
        ${afterId === undefined ? sql`` : sql`WHERE page.id > ${Number(afterId)}`}
        ORDER BY page.id LIMIT ${limit}`;
      const rows = await db.select().from(resourceLifecycleEvents)
        .where(and(eq(resourceLifecycleEvents.companyId, companyId), sql`${resourceLifecycleEvents.id} IN (${page})`))
        .orderBy(asc(resourceLifecycleEvents.id));
      return rows.map(row => ({ ...row, id: String(row.id), createdAt: row.createdAt.toISOString() })) as ResourceLifecycleEvent[];
    },
    /** Whether `list` would return any event. */
    async hasPending(companyId: string, resourceTypes?: ResourceType[]): Promise<boolean> {
      await assertAvailable(db, companyId);
      const [row] = await db.execute<{ pending: boolean }>(sql`SELECT EXISTS (${heads(companyId, resourceTypes ?? ["agent", "project"])}) AS pending`);
      return row?.pending === true;
    },
    async acknowledge(companyId: string, eventId: string, credentials?: { snapshot: ProjectSecretSnapshot; changes: unknown }): Promise<void> {
      const numericEventId = parseEventId(eventId);
      if (!credentials) {
        assertCompanyId(companyId);
        const pruneAfterEventId = pruneScanAfterEventIdByPlugin.get(pluginId) ?? 0;
        const [result] = await db.execute<{
          available: boolean;
          found: boolean;
          blocked: boolean;
          cursorAdvanced: boolean;
          pruneCandidateCount: number;
          pruneMaxCandidateEventId: string | number | null;
        }>(sql`
          WITH avail AS (
            SELECT (p.status = 'ready' AND COALESCE(s.enabled, true)) AS ok
            FROM plugins p
            LEFT JOIN plugin_company_settings s
              ON s.plugin_id = p.id AND s.company_id = ${companyId}::uuid
            WHERE p.id = ${pluginId}::uuid
          ),
          locked_event AS (
            SELECT e.id, e.resource_type, e.resource_id, e.action
            FROM resource_lifecycle_events e
            WHERE EXISTS (SELECT 1 FROM avail WHERE ok)
              AND e.company_id = ${companyId}::uuid
              AND e.id = ${numericEventId}
            FOR UPDATE OF e
          ),
          state AS (
            SELECT
              e.id,
              e.resource_type,
              e.resource_id,
              e.action,
              COALESCE(c.acknowledged_through_id, 0) AS through,
              ${acknowledged(sql`e.id`, sql`COALESCE(c.acknowledged_through_id, 0)`)} AS already_acked
            FROM locked_event e
            LEFT JOIN plugin_lifecycle_resource_cursors c
              ON c.plugin_id = ${pluginId}::uuid
              AND c.company_id = ${companyId}::uuid
              AND c.resource_type = e.resource_type
              AND c.resource_id = e.resource_id
          ),
          checked AS (
            SELECT
              s.id,
              s.resource_type,
              s.resource_id,
              s.action,
              s.through,
              s.already_acked,
              CASE
                WHEN s.id <= s.through OR s.already_acked THEN NULL
                ELSE COALESCE(
                  (SELECT e2.id FROM resource_lifecycle_events e2
                   WHERE e2.company_id = ${companyId}::uuid
                     AND e2.resource_type = s.resource_type
                     AND e2.resource_id = s.resource_id
                     AND e2.id > s.through AND e2.id < s.id
                     AND e2.action <> 'create'
                     AND NOT ${acknowledged(sql`e2.id`, sql`s.through`)}
                   ORDER BY e2.id LIMIT 1),
                  (${unacknowledgedCreation(companyId, sql`s.resource_type`, sql`s.resource_id`, sql`s.through`)})
                )
              END AS blocker_id
            FROM state s
          ),
          eligible AS (
            SELECT id, resource_type, resource_id, action, through, blocker_id
            FROM checked
            WHERE id > through
              AND NOT already_acked
              AND (action = 'create' OR blocker_id IS NULL)
          ),
          ins_ack AS (
            INSERT INTO plugin_lifecycle_acknowledgments (plugin_id, event_id)
            SELECT ${pluginId}::uuid, id FROM eligible
            WHERE action = 'create' AND (blocker_id IS NULL OR blocker_id <> id)
            ON CONFLICT DO NOTHING
          ),
          ins_cursor AS (
            INSERT INTO plugin_lifecycle_resource_cursors (plugin_id, company_id, resource_type, resource_id, acknowledged_through_id)
            SELECT ${pluginId}::uuid, ${companyId}::uuid, resource_type, resource_id, id
            FROM eligible
            WHERE action <> 'create' OR blocker_id = id
            ON CONFLICT (plugin_id, company_id, resource_type, resource_id)
            DO UPDATE SET
              acknowledged_through_id = GREATEST(plugin_lifecycle_resource_cursors.acknowledged_through_id, EXCLUDED.acknowledged_through_id),
              updated_at = now()
            RETURNING company_id, resource_type, resource_id, acknowledged_through_id
          ),
          prune_candidates AS (
            SELECT ack.event_id
            FROM plugin_lifecycle_acknowledgments ack
            WHERE ack.plugin_id = ${pluginId}::uuid
              AND ack.event_id > ${pruneAfterEventId}
              AND ack.event_id <= (SELECT MAX(acknowledged_through_id) FROM ins_cursor)
            ORDER BY ack.event_id
            LIMIT ${SETTLED_ACK_PRUNE_BATCH_SIZE}
          ),
          prune_settled_acks AS (
            DELETE FROM plugin_lifecycle_acknowledgments
            WHERE plugin_id = ${pluginId}::uuid
              AND event_id IN (
                SELECT ack.event_id
                FROM eligible el
                JOIN ins_cursor ic
                  ON ic.resource_type = el.resource_type
                 AND ic.resource_id = el.resource_id
                JOIN resource_lifecycle_events e
                  ON e.company_id = ic.company_id
                 AND e.resource_type = ic.resource_type
                 AND e.resource_id = ic.resource_id
                 AND e.id > el.through
                 AND e.id <= ic.acknowledged_through_id
                JOIN plugin_lifecycle_acknowledgments ack
                  ON ack.plugin_id = ${pluginId}::uuid
                 AND ack.event_id = e.id
                UNION
                SELECT cand.event_id
                FROM prune_candidates cand
                JOIN resource_lifecycle_events e
                  ON e.id = cand.event_id
                LEFT JOIN plugin_lifecycle_resource_cursors c
                  ON c.plugin_id = ${pluginId}::uuid
                 AND c.company_id = e.company_id
                 AND c.resource_type = e.resource_type
                 AND c.resource_id = e.resource_id
                LEFT JOIN ins_cursor ic
                  ON ic.company_id = e.company_id
                 AND ic.resource_type = e.resource_type
                 AND ic.resource_id = e.resource_id
                WHERE cand.event_id <= GREATEST(
                  COALESCE(c.acknowledged_through_id, 0),
                  COALESCE(ic.acknowledged_through_id, 0)
                )
              )
          )
          SELECT
            EXISTS (SELECT 1 FROM avail WHERE ok) AS available,
            EXISTS (SELECT 1 FROM checked) AS found,
            EXISTS (
              SELECT 1 FROM checked
              WHERE id > through AND NOT already_acked AND action <> 'create' AND blocker_id IS NOT NULL
            ) AS blocked,
            EXISTS (SELECT 1 FROM ins_cursor) AS "cursorAdvanced",
            (SELECT count(*)::int FROM prune_candidates) AS "pruneCandidateCount",
            (SELECT MAX(event_id) FROM prune_candidates) AS "pruneMaxCandidateEventId"`);
        if (result?.cursorAdvanced) {
          advancePruneScanCursor(
            pluginId,
            Number(result.pruneCandidateCount ?? 0),
            result.pruneMaxCandidateEventId == null ? null : Number(result.pruneMaxCandidateEventId),
          );
        }
        if (!result?.available) throw forbidden("Plugin is not enabled for this company");
        if (!result.found) throw notFound("Lifecycle event not found");
        if (result.blocked) throw conflict("Acknowledge earlier lifecycle events for this resource first");
        return;
      }
      const commit = () => db.transaction(async tx => {
        const publications: ActivityPublication[] = [];
        const txDb = tx as unknown as Db;
        await assertAvailable(txDb, companyId);
        const [event] = await tx.select().from(resourceLifecycleEvents)
          .where(and(eq(resourceLifecycleEvents.companyId, companyId), eq(resourceLifecycleEvents.id, numericEventId))).for("update");
        if (!event) throw notFound("Lifecycle event not found");
        const [state] = await tx.execute<{ through: number | string; alreadyAcked: boolean; blockerId: number | string | null }>(sql`
          WITH base AS (
            SELECT
              COALESCE(
                (SELECT c.acknowledged_through_id FROM plugin_lifecycle_resource_cursors c
                 WHERE c.plugin_id = ${pluginId}::uuid AND c.company_id = ${companyId}::uuid
                   AND c.resource_type = ${event.resourceType} AND c.resource_id = ${event.resourceId}::uuid),
                0
              ) AS through,
              ${acknowledged(sql`${event.id}`)} AS already_acked
          )
          SELECT
            base.through,
            base.already_acked AS "alreadyAcked",
            CASE
              WHEN ${event.id} <= base.through OR base.already_acked THEN NULL
              ELSE COALESCE(
                (SELECT e.id FROM resource_lifecycle_events e
                 WHERE e.company_id = ${companyId}::uuid AND e.resource_type = ${event.resourceType} AND e.resource_id = ${event.resourceId}::uuid
                   AND e.id > base.through AND e.id < ${event.id} AND e.action <> 'create' AND NOT ${acknowledged(sql`e.id`, sql`base.through`)}
                 ORDER BY e.id LIMIT 1),
                (${unacknowledgedCreation(companyId, sql`${event.resourceType}`, sql`${event.resourceId}::uuid`, sql`base.through`)})
              )
            END AS "blockerId"
          FROM base`);
        const through = Number(state?.through ?? 0);
        if (event.id <= through || state?.alreadyAcked) return publications;
        const blockerId = state?.blockerId == null ? undefined : Number(state.blockerId);
        if (event.action !== "create" && blockerId !== undefined) throw conflict("Acknowledge earlier lifecycle events for this resource first");
        if (event.resourceType !== "project") throw forbidden("Project instance secret event required");
        publications.push(...await projectInstanceSecretService(txDb, pluginId).apply({ ...event, id: String(event.id), createdAt: event.createdAt.toISOString() } as ResourceLifecycleEvent, credentials.snapshot, credentials.changes));
        if (event.action !== "create" || blockerId === event.id) {
          await tx.insert(pluginLifecycleResourceCursors)
            .values({ pluginId, companyId, resourceType: event.resourceType, resourceId: event.resourceId, acknowledgedThroughId: event.id })
            .onConflictDoUpdate({
              target: [pluginLifecycleResourceCursors.pluginId, pluginLifecycleResourceCursors.companyId, pluginLifecycleResourceCursors.resourceType, pluginLifecycleResourceCursors.resourceId],
              set: { acknowledgedThroughId: sql`GREATEST(${pluginLifecycleResourceCursors.acknowledgedThroughId}, excluded.acknowledged_through_id)`, updatedAt: sql`now()` },
            });
          await pruneSettledAcknowledgments(txDb, event.id);
        } else {
          await tx.insert(pluginLifecycleAcknowledgments).values({ pluginId, eventId: event.id }).onConflictDoNothing();
        }
        return publications;
      });
      const publications = await withAccountHomeSecretMutationLock(undefined, companyId, commit);
      for (const publication of publications) publishActivity(publication);
    },
    async acknowledgeMany(companyId: string, eventIds: string[]): Promise<number> {
      assertCompanyId(companyId);
      const numericIds = [...new Set(eventIds.map(parseEventId))];
      if (numericIds.length === 0) return 0;
      const idArray = sql`ARRAY[${sql.join(numericIds.map(id => sql`${id}::bigint`), sql`, `)}]::bigint[]`;
      const pruneAfterEventId = pruneScanAfterEventIdByPlugin.get(pluginId) ?? 0;
      const [result] = await db.execute<{
        available: boolean;
        acknowledgedCount: number;
        cursorAdvanced: boolean;
        pruneCandidateCount: number;
        pruneMaxCandidateEventId: string | number | null;
      }>(sql`
        WITH avail AS (
          SELECT (p.status = 'ready' AND COALESCE(s.enabled, true)) AS ok
          FROM plugins p
          LEFT JOIN plugin_company_settings s
            ON s.plugin_id = p.id AND s.company_id = ${companyId}::uuid
          WHERE p.id = ${pluginId}::uuid
        ),
        locked_events AS (
          SELECT e.id, e.resource_type, e.resource_id, e.action
          FROM resource_lifecycle_events e
          WHERE EXISTS (SELECT 1 FROM avail WHERE ok)
            AND e.company_id = ${companyId}::uuid
            AND e.id = ANY(${idArray})
          ORDER BY e.id
          FOR UPDATE OF e
        ),
        state AS (
          SELECT
            e.id,
            e.resource_type,
            e.resource_id,
            e.action,
            COALESCE(c.acknowledged_through_id, 0) AS through,
            ${acknowledged(sql`e.id`, sql`COALESCE(c.acknowledged_through_id, 0)`)} AS already_acked
          FROM locked_events e
          LEFT JOIN plugin_lifecycle_resource_cursors c
            ON c.plugin_id = ${pluginId}::uuid
            AND c.company_id = ${companyId}::uuid
            AND c.resource_type = e.resource_type
            AND c.resource_id = e.resource_id
        ),
        checked AS (
          SELECT
            s.id,
            s.resource_type,
            s.resource_id,
            s.action,
            s.through,
            s.already_acked,
            CASE
              WHEN s.id <= s.through OR s.already_acked THEN NULL
              ELSE COALESCE(
                (SELECT e2.id FROM resource_lifecycle_events e2
                 WHERE e2.company_id = ${companyId}::uuid
                   AND e2.resource_type = s.resource_type
                   AND e2.resource_id = s.resource_id
                   AND e2.id > s.through AND e2.id < s.id
                   AND e2.action <> 'create'
                   AND NOT ${acknowledged(sql`e2.id`, sql`s.through`)}
                 ORDER BY e2.id LIMIT 1),
                (${unacknowledgedCreation(companyId, sql`s.resource_type`, sql`s.resource_id`, sql`s.through`)})
              )
            END AS blocker_id
          FROM state s
        ),
        eligible AS (
          SELECT id, resource_type, resource_id, action, through, blocker_id
          FROM checked
          WHERE id > through
            AND NOT already_acked
            AND (action = 'create' OR blocker_id IS NULL)
        ),
        ins_ack AS (
          INSERT INTO plugin_lifecycle_acknowledgments (plugin_id, event_id)
          SELECT ${pluginId}::uuid, id FROM eligible
          WHERE action = 'create' AND (blocker_id IS NULL OR blocker_id <> id)
          ON CONFLICT DO NOTHING
        ),
        cursor_updates AS (
          SELECT resource_type, resource_id, MIN(through) AS prev_through, MAX(id) AS max_id
          FROM eligible
          WHERE action <> 'create' OR blocker_id = id
          GROUP BY resource_type, resource_id
        ),
        ins_cursor AS (
          INSERT INTO plugin_lifecycle_resource_cursors (plugin_id, company_id, resource_type, resource_id, acknowledged_through_id)
          SELECT ${pluginId}::uuid, ${companyId}::uuid, resource_type, resource_id, max_id
          FROM cursor_updates
          ON CONFLICT (plugin_id, company_id, resource_type, resource_id)
          DO UPDATE SET
            acknowledged_through_id = GREATEST(plugin_lifecycle_resource_cursors.acknowledged_through_id, EXCLUDED.acknowledged_through_id),
            updated_at = now()
          RETURNING company_id, resource_type, resource_id, acknowledged_through_id
        ),
        prune_candidates AS (
          SELECT ack.event_id
          FROM plugin_lifecycle_acknowledgments ack
          WHERE ack.plugin_id = ${pluginId}::uuid
            AND ack.event_id > ${pruneAfterEventId}
            AND ack.event_id <= (SELECT MAX(acknowledged_through_id) FROM ins_cursor)
          ORDER BY ack.event_id
          LIMIT ${SETTLED_ACK_PRUNE_BATCH_SIZE}
        ),
        prune_settled_acks AS (
          DELETE FROM plugin_lifecycle_acknowledgments
          WHERE plugin_id = ${pluginId}::uuid
            AND event_id IN (
              SELECT ack.event_id
              FROM cursor_updates cu
              JOIN ins_cursor ic
                ON ic.resource_type = cu.resource_type
               AND ic.resource_id = cu.resource_id
              JOIN resource_lifecycle_events e
                ON e.company_id = ic.company_id
               AND e.resource_type = ic.resource_type
               AND e.resource_id = ic.resource_id
               AND e.id > cu.prev_through
               AND e.id <= ic.acknowledged_through_id
              JOIN plugin_lifecycle_acknowledgments ack
                ON ack.plugin_id = ${pluginId}::uuid
               AND ack.event_id = e.id
              UNION
              SELECT cand.event_id
              FROM prune_candidates cand
              JOIN resource_lifecycle_events e
                ON e.id = cand.event_id
              LEFT JOIN plugin_lifecycle_resource_cursors c
                ON c.plugin_id = ${pluginId}::uuid
               AND c.company_id = e.company_id
               AND c.resource_type = e.resource_type
               AND c.resource_id = e.resource_id
              LEFT JOIN ins_cursor ic
                ON ic.company_id = e.company_id
               AND ic.resource_type = e.resource_type
               AND ic.resource_id = e.resource_id
              WHERE cand.event_id <= GREATEST(
                COALESCE(c.acknowledged_through_id, 0),
                COALESCE(ic.acknowledged_through_id, 0)
              )
            )
        )
        SELECT
          EXISTS (SELECT 1 FROM avail WHERE ok) AS available,
          (SELECT count(*)::int FROM eligible) AS "acknowledgedCount",
          EXISTS (SELECT 1 FROM ins_cursor) AS "cursorAdvanced",
          (SELECT count(*)::int FROM prune_candidates) AS "pruneCandidateCount",
          (SELECT MAX(event_id) FROM prune_candidates) AS "pruneMaxCandidateEventId"`);
      if (result?.cursorAdvanced) {
        advancePruneScanCursor(
          pluginId,
          Number(result.pruneCandidateCount ?? 0),
          result.pruneMaxCandidateEventId == null ? null : Number(result.pruneMaxCandidateEventId),
        );
      }
      if (!result?.available) throw forbidden("Plugin is not enabled for this company");
      return Number(result.acknowledgedCount ?? 0);
    },
  };
}
