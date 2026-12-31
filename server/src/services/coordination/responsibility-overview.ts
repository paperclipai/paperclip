import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  companySkills,
  databaseRequirementRules,
  documentRevisions,
  documents,
  issues,
  projects,
  recordColumns,
  recordDatabases,
  recordRequirements,
  recordViews,
  records,
  requirements,
  responsibilities,
  responsibilityAreas,
  responsibilityDatabaseLinks,
  responsibilityLinks,
  responsibilityMetricReadings,
  responsibilityMetrics,
  responsibilityPermissions,
  routineRuns,
  routineTriggers,
  routines,
  type Db,
  type ResponsibilityPermissionRow,
} from "@paperclipai/db";
import {
  RESPONSIBILITY_METRIC_STALE_DAYS,
  formatResponsibilityMetricValue,
  resolveResponsibilityMetricKind,
  responsibilityAttainment,
  responsibilityHealthFromAttainment,
  responsibilityKindHasTarget,
  responsibilityStatusRule,
  type CoordinationRuleSegment,
  type IssueStatus,
  type RecordStatusGroup,
  type RecordStatusOption,
  type ResponsibilityAccessMode,
  type ResponsibilityBarMetric,
  type ResponsibilityCoordinationDatabaseRowPreview,
  type ResponsibilityCoordinationDatabaseSummary,
  type ResponsibilityCoordinationOverview,
  type ResponsibilityCoordinationRoutineSummary,
  type ResponsibilityCoordinationSkillSummary,
  type ResponsibilityMetricDirection,
  type ResponsibilityMetricSummary,
  type ResponsibilityPermissionDto,
  type ResponsibilityPermissionPrincipalType,
} from "@paperclipai/shared";
import { forbidden, notFound } from "../../errors.js";
import {
  mapViewRow,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";
import { listRoutineEventTriggersForRoutinesInTx } from "./event-triggers.js";
import { inspectWorkFrontier } from "./frontier.js";
import { hydrateRequirementDtosInTx } from "./requirements.js";
import {
  assertResponsibilityCoordinationAccessInTx,
  attachDatabaseToResponsibility,
  detachDatabaseFromResponsibility,
  evaluateResponsibilityEffectivePermissions,
  extractReferencedSkillSlugs,
  filterReadableDatabaseIdsInTx,
  filterReadableResponsibilityIdsInTx,
  loadResponsibilityStandardsForIssueInTx,
  putResponsibilityPermissions,
  putResponsibilityStandards,
} from "./responsibility-access.js";

export {
  assertResponsibilityCoordinationAccessInTx,
  attachDatabaseToResponsibility,
  detachDatabaseFromResponsibility,
  evaluateResponsibilityEffectivePermissions,
  extractReferencedSkillSlugs,
  loadResponsibilityStandardsForIssueInTx,
  putResponsibilityPermissions,
  putResponsibilityStandards,
};

const DAY_MS = 86_400_000;

function buildMetricSummary(input: {
  kind?: string | null;
  name: string | null;
  unit: string | null;
  target: number | null;
  low?: number | null;
  high?: number | null;
  current: number | null;
  direction: ResponsibilityMetricDirection | null;
  updatedAt: Date | null;
}, now: Date = new Date()): ResponsibilityMetricSummary | null {
  const name = input.name?.trim();
  if (!name) return null;
  const kind = resolveResponsibilityMetricKind(input.kind, input.unit);
  const usesTarget = responsibilityKindHasTarget(kind);
  const metric: ResponsibilityBarMetric = {
    kind,
    name,
    unit: kind === "percentage" ? "%" : kind === "yes_no" ? null : input.unit?.trim() || null,
    direction: usesTarget ? input.direction ?? "at_least" : null,
    target: usesTarget ? input.target : null,
    low: kind === "range" ? input.low ?? null : null,
    high: kind === "range" ? input.high ?? null : null,
  };
  const updatedAt = input.updatedAt ? new Date(input.updatedAt) : null;
  return {
    ...metric,
    current: input.current,
    attainment: responsibilityAttainment(metric, input.current),
    statusRule: responsibilityStatusRule(metric),
    updatedAt,
    stale:
      input.current !== null &&
      updatedAt !== null &&
      now.getTime() - updatedAt.getTime() > RESPONSIBILITY_METRIC_STALE_DAYS * DAY_MS,
  };
}

const formatMetricValue = formatResponsibilityMetricValue;
const healthFromAttainment = responsibilityHealthFromAttainment;

export async function getResponsibilityCoordinationOverview(
  db: Db,
  responsibilityId: string,
  actor?: RecordServiceActor,
): Promise<ResponsibilityCoordinationOverview> {
  const { responsibility, effective, permRows } = await assertResponsibilityCoordinationAccessInTx({
    tx: db,
    responsibilityId,
    actor,
    action: "read",
  });
  const companyId = responsibility.companyId;

  const loadPrimaryMetric = () => {
    const latestReading = db
      .select({
        value: responsibilityMetricReadings.value,
        recordedAt: responsibilityMetricReadings.recordedAt,
      })
      .from(responsibilityMetricReadings)
      .where(eq(responsibilityMetricReadings.metricId, responsibilityMetrics.id))
      .orderBy(desc(responsibilityMetricReadings.recordedAt))
      .limit(1)
      .as("latest_reading");

    return db
      .select({
        title: responsibilityMetrics.title,
        unit: responsibilityMetrics.unit,
        target: responsibilityMetrics.target,
        direction: responsibilityMetrics.direction,
        latestValue: latestReading.value,
        latestRecordedAt: latestReading.recordedAt,
      })
      .from(responsibilityMetrics)
      .leftJoinLateral(latestReading, sql`true`)
      .where(
        and(
          eq(responsibilityMetrics.companyId, companyId),
          eq(responsibilityMetrics.responsibilityId, responsibility.id),
        ),
      )
      .orderBy(asc(responsibilityMetrics.position), asc(responsibilityMetrics.createdAt))
      .limit(1)
      .then((r) => r[0] ?? null);
  };

  const [areaRow, standardsDoc, primaryMetricRow, links, rawDbLinkRows] = await Promise.all([
    responsibility.areaId
      ? db
          .select({ title: responsibilityAreas.title })
          .from(responsibilityAreas)
          .where(eq(responsibilityAreas.id, responsibility.areaId))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    responsibility.standardsDocumentId
      ? db
          .select({
            latestBody: documents.latestBody,
            latestRevisionNumber: documents.latestRevisionNumber,
          })
          .from(documents)
          .where(eq(documents.id, responsibility.standardsDocumentId))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    responsibility.metricName ? Promise.resolve(null) : loadPrimaryMetric(),
    db
      .select()
      .from(responsibilityLinks)
      .where(
        and(
          eq(responsibilityLinks.companyId, companyId),
          eq(responsibilityLinks.responsibilityId, responsibility.id),
        ),
      ),
    db
      .select({
        database: recordDatabases,
        position: responsibilityDatabaseLinks.position,
      })
      .from(responsibilityDatabaseLinks)
      .innerJoin(
        recordDatabases,
        and(
          eq(recordDatabases.id, responsibilityDatabaseLinks.databaseId),
          isNull(recordDatabases.archivedAt),
        ),
      )
      .where(
        and(
          eq(responsibilityDatabaseLinks.companyId, companyId),
          eq(responsibilityDatabaseLinks.responsibilityId, responsibility.id),
        ),
      )
      .orderBy(asc(responsibilityDatabaseLinks.position), asc(responsibilityDatabaseLinks.createdAt)),
  ]);

  const standardsMarkdown = standardsDoc?.latestBody ?? "";
  const standardsRevisionNumber = standardsDoc?.latestRevisionNumber ?? 0;

  // Optional numeric evaluation (only present when configured — never synthetic!)
  const toNum = (v: number | string | null | undefined): number | null =>
    v === null || v === undefined ? null : Number(v);
  let evaluation: ResponsibilityCoordinationOverview["responsibility"]["evaluation"] = null;
  if (responsibility.metricName) {
    const metricSummary = buildMetricSummary({
      kind: responsibility.metricKind,
      name: responsibility.metricName,
      unit: responsibility.metricUnit,
      target: toNum(responsibility.metricTarget),
      low: toNum(responsibility.metricLow),
      high: toNum(responsibility.metricHigh),
      current: toNum(responsibility.metricCurrent),
      direction: (responsibility.metricDirection ?? null) as ResponsibilityMetricDirection | null,
      updatedAt: responsibility.metricUpdatedAt ?? null,
    });
    const valueLabel =
      metricSummary?.current !== null && metricSummary?.current !== undefined
        ? metricSummary.kind === "yes_no"
          ? metricSummary.current >= 1
            ? "Yes"
            : "No"
          : formatMetricValue(metricSummary.current, metricSummary.unit)
        : "Not measured yet";
    const targetLabel =
      metricSummary?.kind === "range"
        ? `${formatMetricValue(metricSummary.low ?? 0, metricSummary.unit, false)}–${formatMetricValue(metricSummary.high ?? 0, metricSummary.unit)}`
        : metricSummary?.kind === "yes_no"
          ? "Yes"
          : `${metricSummary?.direction === "at_most" ? "≤" : "≥"} ${formatMetricValue(metricSummary?.target ?? 0, metricSummary?.unit ?? null)}`;
    const health =
      (responsibility.healthOverride as "on_track" | "at_risk" | "behind" | null) ??
      healthFromAttainment(metricSummary?.attainment ?? null);
    evaluation = {
      name: responsibility.metricName,
      valueLabel,
      targetLabel,
      health,
      updatedAt: responsibility.metricUpdatedAt
        ? responsibility.metricUpdatedAt.toISOString()
        : null,
      metricSummary,
      source: "bar",
    };
  } else if (primaryMetricRow) {
    const hasLatestReading =
      primaryMetricRow.latestRecordedAt !== null && primaryMetricRow.latestRecordedAt !== undefined;
    const latestRecordedAt = hasLatestReading ? new Date(primaryMetricRow.latestRecordedAt!) : null;
    const metricSummary = buildMetricSummary({
      kind: null,
      name: primaryMetricRow.title,
      unit: primaryMetricRow.unit ?? null,
      target: toNum(primaryMetricRow.target),
      low: null,
      high: null,
      current: hasLatestReading ? toNum(primaryMetricRow.latestValue) : null,
      direction: (primaryMetricRow.direction ?? null) as ResponsibilityMetricDirection | null,
      updatedAt: latestRecordedAt,
    });
    const unit = primaryMetricRow.unit ? ` ${primaryMetricRow.unit}` : "";
    const health =
      (responsibility.healthOverride as "on_track" | "at_risk" | "behind" | null) ??
      (metricSummary?.target !== null && metricSummary?.target !== undefined
        ? healthFromAttainment(metricSummary.attainment)
        : hasLatestReading
          ? "on_track"
          : "not_measured");
    evaluation = {
      name: primaryMetricRow.title,
      valueLabel:
        metricSummary?.current !== null && metricSummary?.current !== undefined
          ? formatMetricValue(metricSummary.current, metricSummary.unit)
          : hasLatestReading
            ? `${primaryMetricRow.latestValue}${unit}`
            : "Not measured yet",
      targetLabel:
        metricSummary?.target !== null && metricSummary?.target !== undefined
          ? `${metricSummary.direction === "at_most" ? "≤" : "≥"} ${formatMetricValue(metricSummary.target, metricSummary.unit)}`
          : "Tracked",
      health,
      updatedAt: latestRecordedAt ? latestRecordedAt.toISOString() : null,
      metricSummary,
      source: "metric",
    };
  }

  const routineIds = links.map((l) => l.routineId).filter((v): v is string => Boolean(v));
  const explicitSkillIds = links.map((l) => l.skillId).filter((v): v is string => Boolean(v));

  const [routineData, readableLinkedDbIds] = await Promise.all([
    routineIds.length > 0
      ? Promise.all([
          db
            .select({
              routine: routines,
              projectName: projects.name,
              projectColor: projects.color,
            })
            .from(routines)
            .leftJoin(projects, eq(projects.id, routines.projectId))
            .where(and(eq(routines.companyId, companyId), inArray(routines.id, routineIds)))
            .orderBy(asc(routines.createdAt)),
          db
            .select()
            .from(routineTriggers)
            .where(
              and(
                eq(routineTriggers.companyId, companyId),
                inArray(routineTriggers.routineId, routineIds),
                eq(routineTriggers.archived, false),
              ),
            )
            .orderBy(asc(routineTriggers.createdAt)),
          listRoutineEventTriggersForRoutinesInTx(db, companyId, routineIds, actor),
          db
            .select({
              routineId: routineRuns.routineId,
              issueId: issues.id,
              identifier: issues.identifier,
              title: issues.title,
              status: issues.status,
              updatedAt: issues.updatedAt,
            })
            .from(routineRuns)
            .innerJoin(issues, eq(issues.id, routineRuns.linkedIssueId))
            .where(and(eq(routineRuns.companyId, companyId), inArray(routineRuns.routineId, routineIds)))
            .orderBy(desc(routineRuns.createdAt))
            .limit(40),
        ])
      : Promise.resolve(null),
    filterReadableDatabaseIdsInTx(
      db,
      companyId,
      rawDbLinkRows.map((d) => d.database.id),
      actor,
    ),
  ]);

  const routineSummaries: ResponsibilityCoordinationRoutineSummary[] = [];
  if (routineData) {
    const [routineRows, triggerRows, eventTriggersByRoutine, recentRuns] = routineData;

    const triggersByRoutine = new Map<string, typeof triggerRows>();
    for (const tr of triggerRows) {
      const list = triggersByRoutine.get(tr.routineId) ?? [];
      list.push(tr);
      triggersByRoutine.set(tr.routineId, list);
    }

    const recentByRoutine = new Map<string, ResponsibilityCoordinationRoutineSummary["recentTasks"]>();
    for (const r of recentRuns) {
      const list = recentByRoutine.get(r.routineId) ?? [];
      if (list.length < 5 && !list.some((x) => x.id === r.issueId)) {
        list.push({
          id: r.issueId,
          identifier: r.identifier ?? null,
          title: r.title,
          status: r.status as IssueStatus,
          updatedAt: r.updatedAt.toISOString(),
        });
        recentByRoutine.set(r.routineId, list);
      }
    }

    for (const { routine, projectName, projectColor } of routineRows) {
      const evTriggers = eventTriggersByRoutine.get(routine.id) ?? [];
      const stdTriggers = triggersByRoutine.get(routine.id) ?? [];
      const activeEv = evTriggers.find((e) => e.enabled) ?? evTriggers[0];
      const activeSched = stdTriggers.find((t) => t.enabled && t.kind === "schedule");
      const activeWebhook = stdTriggers.find((t) => t.enabled && t.kind === "webhook");

      let triggerKind: ResponsibilityCoordinationRoutineSummary["triggerKind"] = "manual";
      let triggerSummary = "Runs manually on demand";
      let whenThisRunsSegments: CoordinationRuleSegment[] = [
        { kind: "text", text: "Runs manually when triggered" },
      ];
      let nextOrLastRunSummary = routine.lastTriggeredAt
        ? `Last ran ${routine.lastTriggeredAt.toISOString().slice(0, 10)}`
        : "Not run yet";

      if (activeEv) {
        triggerKind = activeEv.kind;
        triggerSummary = activeEv.humanSummary;
        whenThisRunsSegments = activeEv.whenThisRunsSegments;
        if (activeEv.lastFiredAt) {
          nextOrLastRunSummary = `Last triggered ${activeEv.lastFiredAt.slice(0, 10)}`;
        }
      } else if (activeSched) {
        triggerKind = "schedule";
        triggerSummary = activeSched.label || `Schedule (${activeSched.cronExpression ?? "recurring"})`;
        whenThisRunsSegments = [
          { kind: "text", text: "Runs on schedule" },
          { kind: "emphasis", text: activeSched.cronExpression ?? "recurring" },
        ];
        if (activeSched.nextRunAt) {
          nextOrLastRunSummary = `Next run ${activeSched.nextRunAt.toISOString().slice(0, 16).replace("T", " ")}`;
        }
      } else if (activeWebhook) {
        triggerKind = "webhook";
        triggerSummary = activeWebhook.label || "Incoming webhook trigger";
        whenThisRunsSegments = [{ kind: "text", text: "Runs on incoming webhook delivery" }];
      }

      const skillSlugs = extractReferencedSkillSlugs([routine.title, routine.description]);

      routineSummaries.push({
        id: routine.id,
        title: routine.title,
        description: routine.description ?? null,
        status: routine.status,
        active: routine.status === "active",
        assigneeAgentId: routine.assigneeAgentId ?? null,
        projectId: routine.projectId ?? null,
        projectName: projectName ?? null,
        projectColor: projectColor ?? null,
        triggerKind,
        triggerSummary,
        whenThisRunsSegments,
        nextOrLastRunSummary,
        skillSlugs,
        eventTriggers: evTriggers,
        recentTasks: recentByRoutine.get(routine.id) ?? [],
      });
    }
  }

  const dbLinkRows = rawDbLinkRows.filter((d) => readableLinkedDbIds.has(d.database.id));
  const linkedDbIds = dbLinkRows.map((d) => d.database.id);
  const databaseSummaries: ResponsibilityCoordinationDatabaseSummary[] = [];
  let ruleReqIds: string[] = [];

  if (linkedDbIds.length > 0) {
    const [allColumns, allViews, sharedLinks, recordCountRows, linkedRuleReqIds] = await Promise.all([
      db
        .select()
        .from(recordColumns)
        .where(
          and(
            eq(recordColumns.companyId, companyId),
            inArray(recordColumns.databaseId, linkedDbIds),
            isNull(recordColumns.archivedAt),
          ),
        )
        .orderBy(asc(recordColumns.position)),
      db
        .select()
        .from(recordViews)
        .where(
          and(
            eq(recordViews.companyId, companyId),
            inArray(recordViews.databaseId, linkedDbIds),
          ),
        )
        .orderBy(asc(recordViews.position)),
      db
        .select({
          databaseId: responsibilityDatabaseLinks.databaseId,
          responsibilityId: responsibilities.id,
          responsibilityTitle: responsibilities.title,
        })
        .from(responsibilityDatabaseLinks)
        .innerJoin(
          responsibilities,
          eq(responsibilities.id, responsibilityDatabaseLinks.responsibilityId),
        )
        .where(
          and(
            eq(responsibilityDatabaseLinks.companyId, companyId),
            inArray(responsibilityDatabaseLinks.databaseId, linkedDbIds),
          ),
        ),
      db
        .select({
          databaseId: records.databaseId,
          count: sql<number>`count(*)::int`,
        })
        .from(records)
        .where(
          and(
            eq(records.companyId, companyId),
            inArray(records.databaseId, linkedDbIds),
            isNull(records.archivedAt),
          ),
        )
        .groupBy(records.databaseId),
      db
        .select({ requirementId: databaseRequirementRules.requirementId })
        .from(databaseRequirementRules)
        .where(
          and(
            eq(databaseRequirementRules.companyId, companyId),
            inArray(databaseRequirementRules.databaseId, linkedDbIds),
          ),
        )
        .then((rows) => rows.map((r) => r.requirementId)),
    ]);
    ruleReqIds = linkedRuleReqIds;

    const colsByDb = new Map<string, typeof allColumns>();
    for (const col of allColumns) {
      const list = colsByDb.get(col.databaseId) ?? [];
      list.push(col);
      colsByDb.set(col.databaseId, list);
    }

    const viewsByDb = new Map<string, typeof allViews>();
    for (const v of allViews) {
      const list = viewsByDb.get(v.databaseId) ?? [];
      list.push(v);
      viewsByDb.set(v.databaseId, list);
    }

    const sharedTitlesByDb = new Map<string, string[]>();
    for (const s of sharedLinks) {
      if (s.responsibilityId === responsibility.id) continue;
      const list = sharedTitlesByDb.get(s.databaseId) ?? [];
      list.push(s.responsibilityTitle);
      sharedTitlesByDb.set(s.databaseId, list);
    }

    const countByDb = new Map(recordCountRows.map((c) => [c.databaseId, c.count]));

    for (const { database } of dbLinkRows) {
      const dbCols = colsByDb.get(database.id) ?? [];
      const statusCol = dbCols.find((c) => c.kind === "status");
      const statusOptions = ((statusCol?.config?.options ?? []) as RecordStatusOption[]);
      const statusLanes = statusOptions.map((opt) => ({
        key: opt.key,
        label: opt.label,
        group: (opt.group ?? "not_started") as RecordStatusGroup,
      }));

      const secondaryCol = dbCols.find(
        (c) => c.id !== statusCol?.id && (c.kind === "text" || c.kind === "select" || c.kind === "date"),
      );

      const previewRecords = await db
        .select()
        .from(records)
        .where(
          and(
            eq(records.companyId, companyId),
            eq(records.databaseId, database.id),
            isNull(records.archivedAt),
          ),
        )
        .orderBy(desc(records.updatedAt))
        .limit(12);

      const previewIds = previewRecords.map((r) => r.id);
      const reqProgressRows =
        previewIds.length > 0
          ? await db
              .select({
                recordId: recordRequirements.recordId,
                total: sql<number>`count(*)::int`,
                met: sql<number>`count(*) filter (where ${recordRequirements.cachedOutcome} <> 'unmet')::int`,
              })
              .from(recordRequirements)
              .innerJoin(
                requirements,
                and(
                  eq(requirements.id, recordRequirements.requirementId),
                  isNull(requirements.archivedAt),
                ),
              )
              .where(
                and(
                  eq(recordRequirements.companyId, companyId),
                  inArray(recordRequirements.recordId, previewIds),
                ),
              )
              .groupBy(recordRequirements.recordId)
          : [];
      const progressByRecord = new Map(reqProgressRows.map((p) => [p.recordId, p]));

      const rows: ResponsibilityCoordinationDatabaseRowPreview[] = previewRecords.map((rec) => {
        let statusKey: string | null = null;
        let statusLabel: string | null = null;
        let statusGroup: RecordStatusGroup | null = null;
        if (statusCol) {
          const rawStatus = rec.values?.[statusCol.id];
          if (typeof rawStatus === "string") {
            const matched = statusOptions.find(
              (o) => o.id === rawStatus || o.key.toLowerCase() === rawStatus.toLowerCase(),
            );
            statusKey = matched?.key ?? rawStatus;
            statusLabel = matched?.label ?? rawStatus;
            statusGroup = (matched?.group ?? null) as RecordStatusGroup | null;
          }
        }

        let secondaryLabel: string | null = null;
        if (secondaryCol) {
          const rawSec = rec.values?.[secondaryCol.id];
          if (typeof rawSec === "string" && rawSec.trim()) {
            if (secondaryCol.kind === "select") {
              const matched = (secondaryCol.config?.options ?? []).find(
                (o) => o.id === rawSec || o.key === rawSec,
              );
              secondaryLabel = matched?.label ?? rawSec;
            } else {
              secondaryLabel = rawSec.slice(0, 60);
            }
          }
        }

        const prog = progressByRecord.get(rec.id);
        return {
          id: rec.id,
          recordKey: rec.recordKey ?? null,
          title: rec.title,
          statusKey,
          statusLabel,
          statusGroup,
          secondaryLabel,
          updatedAt: rec.updatedAt.toISOString(),
          requirementsMet: prog?.met ?? 0,
          requirementsTotal: prog?.total ?? 0,
        };
      });

      const savedViews = (viewsByDb.get(database.id) ?? []).map((v) => mapViewRow(v, dbCols));

      databaseSummaries.push({
        id: database.id,
        name: database.name,
        singularName: database.singularName ?? null,
        path: database.path,
        description: database.description ?? null,
        recordCount: countByDb.get(database.id) ?? 0,
        sharedResponsibilityTitles: sharedTitlesByDb.get(database.id) ?? [],
        statusLanes,
        savedViews,
        rows,
      });
    }
  }

  const reqWhereClauses = [
    eq(requirements.companyId, companyId),
    isNull(requirements.archivedAt),
  ];
  const reqOrClauses = [eq(requirements.ownerResponsibilityId, responsibility.id)];
  if (linkedDbIds.length > 0) {
    reqOrClauses.push(inArray(requirements.ownerDatabaseId, linkedDbIds));
  }
  if (ruleReqIds.length > 0) {
    reqOrClauses.push(inArray(requirements.id, [...new Set(ruleReqIds)]));
  }
  reqWhereClauses.push(or(...reqOrClauses)!);

  const rawReqRows = await db
    .select()
    .from(requirements)
    .where(and(...reqWhereClauses))
    .orderBy(asc(requirements.createdAt));

  const localRecIds = [
    ...new Set(rawReqRows.map((r) => r.localRecordId).filter((id): id is string => Boolean(id))),
  ];
  const localRecRows =
    localRecIds.length > 0
      ? await db
          .select({ id: records.id, databaseId: records.databaseId })
          .from(records)
          .where(and(eq(records.companyId, companyId), inArray(records.id, localRecIds)))
      : [];
  const localRecDbById = new Map(localRecRows.map((r) => [r.id, r.databaseId]));

  const reqOwnerDbIds = [
    ...new Set([
      ...rawReqRows.map((r) => r.ownerDatabaseId).filter((id): id is string => Boolean(id)),
      ...localRecRows.map((r) => r.databaseId),
    ]),
  ];
  const reqOwnerRespIds = [
    ...new Set(
      rawReqRows.map((r) => r.ownerResponsibilityId).filter((id): id is string => Boolean(id)),
    ),
  ];
  const [readableReqDbIds, readableReqRespIds] = await Promise.all([
    filterReadableDatabaseIdsInTx(db, companyId, reqOwnerDbIds, actor),
    filterReadableResponsibilityIdsInTx(db, companyId, reqOwnerRespIds, actor),
  ]);
  const reqRows = rawReqRows.filter((r) => {
    if (r.ownerDatabaseId && !readableReqDbIds.has(r.ownerDatabaseId)) return false;
    if (r.ownerResponsibilityId && !readableReqRespIds.has(r.ownerResponsibilityId)) return false;
    if (r.localRecordId) {
      const recDbId = localRecDbById.get(r.localRecordId);
      if (!recDbId || !readableReqDbIds.has(recDbId)) return false;
    }
    return true;
  });

  const hydratedReqs = await hydrateRequirementDtosInTx(db, companyId, reqRows, actor);
  const requirementDtos = reqRows.map((r) => hydratedReqs.get(r.id)!);

  // Aggregate skills across routines, standards markdown, and explicit skill links
  const standardsSlugs = new Set(extractReferencedSkillSlugs([standardsMarkdown]));
  const allReferencedSlugs = new Set<string>(standardsSlugs);
  for (const rtn of routineSummaries) {
    rtn.skillSlugs.forEach((s) => allReferencedSlugs.add(s));
  }

  const skillOrClauses = [];
  if (allReferencedSlugs.size > 0) {
    skillOrClauses.push(inArray(companySkills.slug, [...allReferencedSlugs]));
    skillOrClauses.push(inArray(companySkills.key, [...allReferencedSlugs]));
  }
  if (explicitSkillIds.length > 0) {
    skillOrClauses.push(inArray(companySkills.id, explicitSkillIds));
  }

  const foundSkills =
    skillOrClauses.length > 0
      ? await db
          .select({
            id: companySkills.id,
            slug: companySkills.slug,
            key: companySkills.key,
            name: companySkills.name,
            description: companySkills.description,
          })
          .from(companySkills)
          .where(and(eq(companySkills.companyId, companyId), or(...skillOrClauses)))
      : [];

  const skillBySlug = new Map(foundSkills.map((s) => [s.slug.toLowerCase(), s]));
  for (const s of foundSkills) {
    skillBySlug.set(s.key.toLowerCase(), s);
    allReferencedSlugs.add(s.slug.toLowerCase());
  }

  const skills: ResponsibilityCoordinationSkillSummary[] = [...allReferencedSlugs].map((slug) => {
    const matched = skillBySlug.get(slug);
    const usingRoutines = routineSummaries.filter((r) => r.skillSlugs.includes(slug));
    return {
      slug: matched?.slug ?? slug,
      name: matched?.name ?? slug,
      description: matched?.description ?? null,
      usedInRoutineIds: usingRoutines.map((r) => r.id),
      usedInRoutineTitles: usingRoutines.map((r) => r.title),
      inStandards: standardsSlugs.has(slug),
    };
  });

  // Frontier: pending reviews + active/blocked tasks
  const frontier = await inspectWorkFrontier(
    db,
    companyId,
    {
      responsibilityId: responsibility.id,
      depth: 1,
    },
    actor,
  );

  // Personal company_open responsibilities keep coordination permissions (standards
  // editing and sharing controls) separate from owner-only detail mutations on
  // /api/responsibilities/:id (title, status, bar, readings, delete).
  const isPersonalCompanyOpen =
    !responsibility.ownerTeamId && (responsibility.accessMode ?? "company_open") !== "restricted";
  const isPersonalOwner =
    !actor || (actor.actorType === "user" && Boolean(actor.userId && actor.userId === responsibility.ownerUserId));
  const detailPermissions = isPersonalCompanyOpen
    ? { edit: isPersonalOwner, delete: isPersonalOwner }
    : { edit: effective.edit, delete: effective.manage };

  return {
    responsibility: {
      id: responsibility.id,
      companyId: responsibility.companyId,
      areaId: responsibility.areaId ?? null,
      areaTitle: areaRow?.title ?? null,
      ownerUserId: responsibility.ownerUserId,
      title: responsibility.title,
      description: responsibility.description ?? null,
      status: responsibility.status,
      active: responsibility.status === "active",
      accessMode: (responsibility.accessMode ?? "company_open") as ResponsibilityAccessMode,
      standardsMarkdown,
      standardsDocumentId: responsibility.standardsDocumentId ?? null,
      standardsRevisionNumber,
      evaluation,
      ...(effective.manage
        ? {
            permissions: permRows.map((r) => ({
              id: r.id,
              companyId: r.companyId,
              responsibilityId: r.responsibilityId,
              principalType: r.principalType,
              principalId: r.principalId,
              canRead: r.canRead,
              canEdit: r.canEdit,
              canManage: r.canManage,
              createdAt: r.createdAt.toISOString(),
              updatedAt: r.updatedAt.toISOString(),
            })),
          }
        : {}),
      effectivePermissions: effective,
      detailPermissions,
    },
    routines: routineSummaries,
    databases: databaseSummaries,
    requirements: requirementDtos,
    skills,
    pendingReviews: frontier.pendingReviews,
    tasks: [...frontier.activeWork, ...frontier.blockedWork],
  };
}
