import { and, eq, inArray } from "drizzle-orm";
import {
  assets,
  heartbeatRuns,
  issues,
  issueAttachments,
  projectContextItems,
  projects,
  recordAttachments,
  recordDatabasePermissions,
  recordDatabases,
  runnerApiResponseReservations,
  type Db,
  type RecordDatabasePermissionRow,
} from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { canActorReadHeartbeatRun } from "./heartbeat-run-privacy.js";
import {
  evaluateEffectivePermissions,
  resolveRecordServiceActorFromAuthorizationActor,
  toAuthorizationActorForRecords,
} from "./records/common.js";
import { isLowTrustRecordScopeAllowed } from "./records/trust-policy.js";

type Asset = Pick<typeof assets.$inferSelect, "id" | "companyId" | "objectKey" | "createdByAgentId" | "createdByUserId">;

function namespace(asset: Asset) {
  const parts = asset.objectKey.split("/");
  return parts[1] === "assets" ? parts[2] : parts[1];
}

export async function isRunnerApiResponseAsset(db: Pick<Db, "select">, asset: Asset): Promise<boolean> {
  if (namespace(asset) === "runner-api") return true;
  return !!(await db.select({ id: runnerApiResponseReservations.id }).from(runnerApiResponseReservations)
    .where(and(eq(runnerApiResponseReservations.assetId, asset.id), eq(runnerApiResponseReservations.companyId, asset.companyId))).limit(1))[0];
}

export async function canActorReadAssetContent(db: Db, actor: AuthorizationActor, asset: Asset): Promise<boolean> {
  const access = authorizationService(db);
  if (actor.type === "agent") {
    if (actor.companyId !== asset.companyId) return false;
  } else if (actor.type !== "board" || !(await access.decide({ actor, action: "company_scope:read", resource: { type: "company", companyId: asset.companyId } })).allowed) return false;

  const ns = namespace(asset);
  if (ns === "cases") return false;

  const parts = asset.objectKey.split("/");
  const isDraft = parts[1] === "assets" && parts[2] === "issues" && parts[3] === "drafts";
  const isProjectDraft = parts[1] === "assets" && parts[2] === "projects" && parts[3] === "drafts";
  const sourceIssueId = parts[1] === "assets" ? parts[3] : parts[2];
  const needsSourceIssueCheck = ns === "issues" && !isDraft;
  const sourceProjectId = !isProjectDraft ? (parts[1] === "assets" ? parts[3] : parts[2]) : undefined;
  const needsSourceProjectCheck = ns === "projects" && !isProjectDraft;
  if (needsSourceIssueCheck && (!sourceIssueId || !isUuidLike(sourceIssueId))) return false;
  if (needsSourceProjectCheck && (!sourceProjectId || !isUuidLike(sourceProjectId))) return false;
  if (ns === "records" && actor.type === "agent" && actor.keyScope && actor.keyScope.kind !== "standard") {
    return false;
  }

  // Start record-actor resolution concurrently with wave-1 binding lookups for records assets,
  // but await it only when a downstream branch actually consumes the record actor so early
  // denials and unbound board checks do not wait on an unused lookup.
  const prefetchedRecordActorPromise =
    ns === "records"
      ? resolveRecordServiceActorFromAuthorizationActor(db, actor, asset.companyId).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : null;

  const [sourceIssueRows, sourceProjectRows, captures, attachments, projectContextRows, recBindings] = await Promise.all([
    needsSourceIssueCheck
      ? db.select({ id: issues.id }).from(issues)
          .where(and(eq(issues.id, sourceIssueId!), eq(issues.companyId, asset.companyId))).limit(1)
      : Promise.resolve<Array<{ id: string }>>([]),
    needsSourceProjectCheck
      ? db.select({ id: projects.id }).from(projects)
          .where(and(eq(projects.id, sourceProjectId!), eq(projects.companyId, asset.companyId))).limit(1)
      : Promise.resolve<Array<{ id: string }>>([]),
    db.select({ run: heartbeatRuns }).from(runnerApiResponseReservations)
      .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, runnerApiResponseReservations.runId))
      .where(and(eq(runnerApiResponseReservations.assetId, asset.id), eq(runnerApiResponseReservations.companyId, asset.companyId))),
    db.select({ issueId: issueAttachments.issueId }).from(issueAttachments)
      .where(and(eq(issueAttachments.assetId, asset.id), eq(issueAttachments.companyId, asset.companyId))),
    db.select({ projectId: projectContextItems.projectId }).from(projectContextItems)
      .where(and(eq(projectContextItems.assetId, asset.id), eq(projectContextItems.companyId, asset.companyId))),
    db
      .select({
        database: recordDatabases,
      })
      .from(recordAttachments)
      .leftJoin(recordDatabases, eq(recordDatabases.id, recordAttachments.databaseId))
      .where(
        and(
          eq(recordAttachments.assetId, asset.id),
          eq(recordAttachments.companyId, asset.companyId),
        ),
      ),
  ]);

  if (needsSourceIssueCheck && !sourceIssueRows[0]) return false;
  if (needsSourceProjectCheck && !sourceProjectRows[0]) return false;
  if (ns === "runner-api" && !captures.length) return false;
  for (const { run } of captures) {
    const owns = run && (actor.type === "agent"
      ? actor.agentId === run.agentId && (!run.responsibleUserId || actor.onBehalfOfUserId === run.responsibleUserId)
      : actor.type === "board" && (actor.source === "local_implicit" || actor.isInstanceAdmin
        || (Boolean(actor.userId) && actor.userId === run.responsibleUserId)));
    if (!owns || !run) return false;
  }
  if (isDraft && !attachments.length && !(actor.type === "board"
    ? actor.source === "local_implicit" || actor.isInstanceAdmin || actor.userId === asset.createdByUserId
    : actor.type === "agent" && actor.agentId === asset.createdByAgentId
      && (!asset.createdByUserId || actor.onBehalfOfUserId === asset.createdByUserId))) return false;
  if (isProjectDraft && !projectContextRows.length && !(actor.type === "board"
    ? actor.source === "local_implicit" || actor.isInstanceAdmin || actor.userId === asset.createdByUserId
    : actor.type === "agent" && actor.agentId === asset.createdByAgentId
      && (!asset.createdByUserId || actor.onBehalfOfUserId === asset.createdByUserId))) return false;

  const projectIdsToCheck = new Set<string>();
  if (needsSourceProjectCheck && sourceProjectId) projectIdsToCheck.add(sourceProjectId);
  for (const row of projectContextRows) projectIdsToCheck.add(row.projectId);
  if (projectIdsToCheck.size > 0) {
    const projectDecisions = await Promise.all(
      [...projectIdsToCheck].map((projectId) =>
        access.decide({
          actor,
          action: "project:read",
          resource: { type: "project", companyId: asset.companyId, projectId },
        }),
      ),
    );
    if (projectDecisions.some((decision) => !decision.allowed)) return false;
  }

  const boundDatabases = recBindings
    .map((b) => b.database)
    .filter((d): d is NonNullable<typeof d> => d != null);
  const needsRecordCheck = boundDatabases.length > 0 || ns === "records";
  if (
    needsRecordCheck &&
    actor.type === "agent" &&
    actor.keyScope &&
    actor.keyScope.kind !== "standard"
  ) {
    return false;
  }

  const issueIdsToCheck = new Set<string>();
  if (needsSourceIssueCheck && sourceIssueId) issueIdsToCheck.add(sourceIssueId);
  for (const attachment of attachments) issueIdsToCheck.add(attachment.issueId);

  if (captures.length > 0 || issueIdsToCheck.size > 0) {
    const [captureAllowedList, issueDecisionList] = await Promise.all([
      Promise.all(captures.map(({ run }) => canActorReadHeartbeatRun(db, access, actor, run!))),
      Promise.all(
        [...issueIdsToCheck].map((issueId) =>
          access.decide({
            actor,
            action: "issue:read",
            resource: { type: "issue", companyId: asset.companyId, issueId },
          }),
        ),
      ),
    ]);
    if (captureAllowedList.some((allowed) => !allowed)) return false;
    if (issueDecisionList.some((decision) => !decision.allowed)) return false;
  }

  if (needsRecordCheck) {
    const getRecordActor = async () => {
      if (prefetchedRecordActorPromise) {
        const settled = await prefetchedRecordActorPromise;
        if (!settled.ok) {
          throw settled.error;
        }
        return settled.value;
      }
      return resolveRecordServiceActorFromAuthorizationActor(db, actor, asset.companyId);
    };

    if (boundDatabases.length === 0) {
      if (actor.type === "agent") {
        const recordActor = await getRecordActor();
        const scopeDecision = await access.decide({
          actor: toAuthorizationActorForRecords(recordActor, asset.companyId),
          action: "company_scope:read",
          resource: { type: "company", companyId: asset.companyId },
        });
        if (!isLowTrustRecordScopeAllowed(recordActor, scopeDecision)) {
          return false;
        }
      }
      return actor.type === "board"
        ? actor.source === "local_implicit" ||
            Boolean(actor.isInstanceAdmin) ||
            Boolean(actor.userId && actor.userId === asset.createdByUserId)
        : actor.type === "agent" &&
            Boolean(actor.agentId && actor.agentId === asset.createdByAgentId);
    }

    const boundDbIds = [...new Set(boundDatabases.map((d) => d.id))];
    const [recordActor, permRows] = await Promise.all([
      getRecordActor(),
      db
        .select()
        .from(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, asset.companyId),
            inArray(recordDatabasePermissions.databaseId, boundDbIds),
          ),
        ),
    ]);
    if (actor.type === "agent") {
      const scopeDecision = await access.decide({
        actor: toAuthorizationActorForRecords(recordActor, asset.companyId),
        action: "company_scope:read",
        resource: { type: "company", companyId: asset.companyId },
      });
      if (!isLowTrustRecordScopeAllowed(recordActor, scopeDecision)) {
        return false;
      }
    }

    const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
    for (const p of permRows) {
      const list = permsByDbId.get(p.databaseId) ?? [];
      list.push(p);
      permsByDbId.set(p.databaseId, list);
    }

    const canReadAtLeastOne = recBindings.some((binding) => {
      if (!binding.database) return false;
      return evaluateEffectivePermissions(
        recordActor,
        binding.database,
        permsByDbId.get(binding.database.id) ?? [],
      ).read;
    });
    if (!canReadAtLeastOne) return false;
  }

  return true;
}

/**
 * Batched equivalent of `canActorReadAssetContent` for bulk reads (such as Record
 * Database exports). Preserves every authorization gate — company scope, `cases`
 * denial, `issues` source-issue & attachment `issue:read` checks, `runner-api` /
 * `runnerApiResponseReservations` heartbeat-run ownership & privacy checks, draft
 * creator checks, and `records` database read + quarantine checks — without N+1 queries.
 */
export async function filterActorReadableAssetIds(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  candidateAssets: readonly Asset[],
): Promise<Set<string>> {
  const readableIds = new Set<string>();
  if (candidateAssets.length === 0) return readableIds;

  const access = authorizationService(db);
  if (actor.type === "agent") {
    if (actor.companyId !== companyId) return readableIds;
  } else if (
    actor.type !== "board" ||
    !(
      await access.decide({
        actor,
        action: "company_scope:read",
        resource: { type: "company", companyId },
      })
    ).allowed
  ) {
    return readableIds;
  }

  interface AssetMeta {
    asset: Asset;
    ns: string | undefined;
    isDraft: boolean;
    isProjectDraft: boolean;
    sourceIssueId: string | undefined;
    needsSourceIssueCheck: boolean;
    sourceProjectId: string | undefined;
    needsSourceProjectCheck: boolean;
  }

  const eligible: AssetMeta[] = [];
  const seenIds = new Set<string>();
  const sourceIssueIdSet = new Set<string>();
  const sourceProjectIdSet = new Set<string>();

  for (const asset of candidateAssets) {
    if (seenIds.has(asset.id)) continue;
    seenIds.add(asset.id);
    if (asset.companyId !== companyId) continue;

    const ns = namespace(asset);
    if (ns === "cases") continue;

    const parts = asset.objectKey.split("/");
    const isDraft = parts[1] === "assets" && parts[2] === "issues" && parts[3] === "drafts";
    const isProjectDraft = parts[1] === "assets" && parts[2] === "projects" && parts[3] === "drafts";
    const sourceIssueId = parts[1] === "assets" ? parts[3] : parts[2];
    const needsSourceIssueCheck = ns === "issues" && !isDraft;
    const sourceProjectId = !isProjectDraft ? (parts[1] === "assets" ? parts[3] : parts[2]) : undefined;
    const needsSourceProjectCheck = ns === "projects" && !isProjectDraft;
    if (needsSourceIssueCheck && (!sourceIssueId || !isUuidLike(sourceIssueId))) continue;
    if (needsSourceProjectCheck && (!sourceProjectId || !isUuidLike(sourceProjectId))) continue;
    if (
      ns === "records" &&
      actor.type === "agent" &&
      actor.keyScope &&
      actor.keyScope.kind !== "standard"
    ) {
      continue;
    }

    if (needsSourceIssueCheck && sourceIssueId && isCanonicalUuid(sourceIssueId)) {
      sourceIssueIdSet.add(sourceIssueId);
    }
    if (needsSourceProjectCheck && sourceProjectId && isCanonicalUuid(sourceProjectId)) {
      sourceProjectIdSet.add(sourceProjectId);
    }
    eligible.push({
      asset,
      ns,
      isDraft,
      isProjectDraft,
      sourceIssueId,
      needsSourceIssueCheck,
      sourceProjectId,
      needsSourceProjectCheck,
    });
  }

  if (eligible.length === 0) return readableIds;

  const eligibleAssetIds = eligible.map((item) => item.asset.id);
  const sourceIssueIds = [...sourceIssueIdSet];
  const sourceProjectIds = [...sourceProjectIdSet];

  const [sourceIssueRows, sourceProjectRows, captureRows, issueAttachmentRows, projectContextRows, recBindingRows] =
    await Promise.all([
      sourceIssueIds.length > 0
        ? db
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, sourceIssueIds)))
        : Promise.resolve<Array<{ id: string }>>([]),
      sourceProjectIds.length > 0
        ? db
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.companyId, companyId), inUuidArray(projects.id, sourceProjectIds)))
        : Promise.resolve<Array<{ id: string }>>([]),
    db
      .select({
        assetId: runnerApiResponseReservations.assetId,
        run: heartbeatRuns,
      })
      .from(runnerApiResponseReservations)
      .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, runnerApiResponseReservations.runId))
      .where(
        and(
          eq(runnerApiResponseReservations.companyId, companyId),
          inUuidArray(runnerApiResponseReservations.assetId, eligibleAssetIds),
        ),
      ),
    db
      .select({
        assetId: issueAttachments.assetId,
        issueId: issueAttachments.issueId,
      })
      .from(issueAttachments)
      .where(
        and(
          eq(issueAttachments.companyId, companyId),
          inUuidArray(issueAttachments.assetId, eligibleAssetIds),
        ),
      ),
    db
      .select({
        assetId: projectContextItems.assetId,
        projectId: projectContextItems.projectId,
      })
      .from(projectContextItems)
      .where(
        and(
          eq(projectContextItems.companyId, companyId),
          inUuidArray(projectContextItems.assetId, eligibleAssetIds),
        ),
      ),
    db
      .select({
        assetId: recordAttachments.assetId,
        database: recordDatabases,
      })
      .from(recordAttachments)
      .leftJoin(recordDatabases, eq(recordDatabases.id, recordAttachments.databaseId))
      .where(
        and(
          eq(recordAttachments.companyId, companyId),
          inUuidArray(recordAttachments.assetId, eligibleAssetIds),
        ),
      ),
  ]);

  const existingSourceIssueIds = new Set(sourceIssueRows.map((r) => r.id));
  const existingSourceProjectIds = new Set(sourceProjectRows.map((r) => r.id));

  const capturesByAssetId = new Map<string, Array<{ run: typeof heartbeatRuns.$inferSelect | null }>>();
  for (const row of captureRows) {
    if (!row.assetId) continue;
    const list = capturesByAssetId.get(row.assetId) ?? [];
    list.push({ run: row.run });
    capturesByAssetId.set(row.assetId, list);
  }

  const issueAttachmentsByAssetId = new Map<string, string[]>();
  for (const row of issueAttachmentRows) {
    const list = issueAttachmentsByAssetId.get(row.assetId) ?? [];
    list.push(row.issueId);
    issueAttachmentsByAssetId.set(row.assetId, list);
  }

  const projectBindingsByAssetId = new Map<string, string[]>();
  for (const row of projectContextRows) {
    if (!row.assetId) continue;
    const list = projectBindingsByAssetId.get(row.assetId) ?? [];
    list.push(row.projectId);
    projectBindingsByAssetId.set(row.assetId, list);
  }

  const recBindingsByAssetId = new Map<
    string,
    Array<{
      database: typeof recordDatabases.$inferSelect | null;
    }>
  >();
  for (const row of recBindingRows) {
    const list = recBindingsByAssetId.get(row.assetId) ?? [];
    list.push({ database: row.database });
    recBindingsByAssetId.set(row.assetId, list);
  }

  interface SurvivingAsset {
    meta: AssetMeta;
    captures: Array<{ run: typeof heartbeatRuns.$inferSelect }>;
    issueIdsToCheck: string[];
    projectIdsToCheck: string[];
    recBindings: Array<{
      database: typeof recordDatabases.$inferSelect | null;
    }>;
    boundDatabases: Array<typeof recordDatabases.$inferSelect>;
    needsRecordCheck: boolean;
  }

  const surviving: SurvivingAsset[] = [];
  const distinctRunsById = new Map<string, typeof heartbeatRuns.$inferSelect>();
  const distinctIssueIds = new Set<string>();
  const distinctProjectIds = new Set<string>();
  const distinctBoundDbIds = new Set<string>();
  let anyNeedsRecordCheck = false;

  for (const meta of eligible) {
    const {
      asset,
      ns,
      isDraft,
      isProjectDraft,
      sourceIssueId,
      needsSourceIssueCheck,
      sourceProjectId,
      needsSourceProjectCheck,
    } = meta;
    if (needsSourceIssueCheck && (!sourceIssueId || !existingSourceIssueIds.has(sourceIssueId))) {
      continue;
    }
    if (needsSourceProjectCheck && (!sourceProjectId || !existingSourceProjectIds.has(sourceProjectId))) {
      continue;
    }

    const captures = capturesByAssetId.get(asset.id) ?? [];
    if (ns === "runner-api" && captures.length === 0) continue;

    let captureOwned = true;
    const validCaptures: Array<{ run: typeof heartbeatRuns.$inferSelect }> = [];
    for (const { run } of captures) {
      const owns =
        run &&
        (actor.type === "agent"
          ? actor.agentId === run.agentId &&
            (!run.responsibleUserId || actor.onBehalfOfUserId === run.responsibleUserId)
          : actor.type === "board" &&
            (actor.source === "local_implicit" ||
              actor.isInstanceAdmin ||
              (Boolean(actor.userId) && actor.userId === run.responsibleUserId)));
      if (!owns || !run) {
        captureOwned = false;
        break;
      }
      validCaptures.push({ run });
    }
    if (!captureOwned) continue;

    const attachmentIssueIds = issueAttachmentsByAssetId.get(asset.id) ?? [];
    if (
      isDraft &&
      attachmentIssueIds.length === 0 &&
      !(actor.type === "board"
        ? actor.source === "local_implicit" ||
          actor.isInstanceAdmin ||
          actor.userId === asset.createdByUserId
        : actor.type === "agent" &&
          actor.agentId === asset.createdByAgentId &&
          (!asset.createdByUserId || actor.onBehalfOfUserId === asset.createdByUserId))
    ) {
      continue;
    }

    const boundProjectIds = projectBindingsByAssetId.get(asset.id) ?? [];
    if (
      isProjectDraft &&
      boundProjectIds.length === 0 &&
      !(actor.type === "board"
        ? actor.source === "local_implicit" ||
          actor.isInstanceAdmin ||
          actor.userId === asset.createdByUserId
        : actor.type === "agent" &&
          actor.agentId === asset.createdByAgentId &&
          (!asset.createdByUserId || actor.onBehalfOfUserId === asset.createdByUserId))
    ) {
      continue;
    }

    const recBindings = recBindingsByAssetId.get(asset.id) ?? [];
    const boundDatabases = recBindings
      .map((b) => b.database)
      .filter((d): d is NonNullable<typeof d> => d != null);
    const needsRecordCheck = boundDatabases.length > 0 || ns === "records";
    if (
      needsRecordCheck &&
      actor.type === "agent" &&
      actor.keyScope &&
      actor.keyScope.kind !== "standard"
    ) {
      continue;
    }

    const issueIdsToCheck = new Set<string>();
    if (needsSourceIssueCheck && sourceIssueId) issueIdsToCheck.add(sourceIssueId);
    for (const issueId of attachmentIssueIds) issueIdsToCheck.add(issueId);

    const projectIdsToCheck = new Set<string>();
    if (needsSourceProjectCheck && sourceProjectId) projectIdsToCheck.add(sourceProjectId);
    for (const projectId of boundProjectIds) projectIdsToCheck.add(projectId);

    for (const { run } of validCaptures) {
      distinctRunsById.set(run.id, run);
    }
    for (const issueId of issueIdsToCheck) {
      distinctIssueIds.add(issueId);
    }
    for (const projectId of projectIdsToCheck) {
      distinctProjectIds.add(projectId);
    }
    if (needsRecordCheck) {
      anyNeedsRecordCheck = true;
      for (const dbRow of boundDatabases) {
        distinctBoundDbIds.add(dbRow.id);
      }
    }

    surviving.push({
      meta,
      captures: validCaptures,
      issueIdsToCheck: [...issueIdsToCheck],
      projectIdsToCheck: [...projectIdsToCheck],
      recBindings,
      boundDatabases,
      needsRecordCheck,
    });
  }

  if (surviving.length === 0) return readableIds;

  const runEntries = [...distinctRunsById.entries()];
  const issueIdList = [...distinctIssueIds];
  const projectIdList = [...distinctProjectIds];
  const boundDbIdList = [...distinctBoundDbIds];
  const readResources = [
    ...issueIdList.map((issueId) => ({
      type: "issue" as const,
      companyId,
      issueId,
    })),
    ...projectIdList.map((projectId) => ({
      type: "project" as const,
      companyId,
      projectId,
    })),
  ];

  const [runDecisions, readDecisions, recordActor, permRows] = await Promise.all([
    Promise.all(
      runEntries.map(async ([runId, run]) => [
        runId,
        await canActorReadHeartbeatRun(db, access, actor, run),
      ] as const),
    ),
    readResources.length > 0
      ? access.decideReads(actor, readResources)
      : Promise.resolve([]),
    anyNeedsRecordCheck
      ? resolveRecordServiceActorFromAuthorizationActor(db, actor, companyId)
      : Promise.resolve(null),
    boundDbIdList.length > 0
      ? db
          .select()
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, companyId),
              inUuidArray(recordDatabasePermissions.databaseId, boundDbIdList),
            ),
          )
      : Promise.resolve<RecordDatabasePermissionRow[]>([]),
  ]);

  const allowedRuns = new Map<string, boolean>(runDecisions);
  const allowedIssues = new Map<string, boolean>();
  for (let i = 0; i < issueIdList.length; i += 1) {
    allowedIssues.set(issueIdList[i]!, Boolean(readDecisions[i]?.allowed));
  }
  const allowedProjects = new Map<string, boolean>();
  for (let i = 0; i < projectIdList.length; i += 1) {
    allowedProjects.set(
      projectIdList[i]!,
      Boolean(readDecisions[issueIdList.length + i]?.allowed),
    );
  }

  let agentLowTrustAllowed = true;
  if (anyNeedsRecordCheck && actor.type === "agent" && recordActor) {
    const scopeDecision = await access.decide({
      actor: toAuthorizationActorForRecords(recordActor, companyId),
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    agentLowTrustAllowed = isLowTrustRecordScopeAllowed(recordActor, scopeDecision);
  }

  const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
  for (const p of permRows) {
    const list = permsByDbId.get(p.databaseId) ?? [];
    list.push(p);
    permsByDbId.set(p.databaseId, list);
  }

  for (const item of surviving) {
    if (item.captures.some(({ run }) => !allowedRuns.get(run.id))) continue;
    if (item.issueIdsToCheck.some((issueId) => !allowedIssues.get(issueId))) continue;
    if (item.projectIdsToCheck.some((projectId) => !allowedProjects.get(projectId))) continue;

    if (item.needsRecordCheck) {
      if (!recordActor || !agentLowTrustAllowed) continue;
      if (item.boundDatabases.length === 0) {
        const canReadUnbound =
          actor.type === "board"
            ? actor.source === "local_implicit" ||
              Boolean(actor.isInstanceAdmin) ||
              Boolean(actor.userId && actor.userId === item.meta.asset.createdByUserId)
            : actor.type === "agent" &&
              Boolean(actor.agentId && actor.agentId === item.meta.asset.createdByAgentId);
        if (!canReadUnbound) continue;
      } else {
        const canReadAtLeastOne = item.recBindings.some((binding) => {
          if (!binding.database) return false;
          return evaluateEffectivePermissions(
            recordActor,
            binding.database,
            permsByDbId.get(binding.database.id) ?? [],
          ).read;
        });
        if (!canReadAtLeastOne) continue;
      }
    }

    readableIds.add(item.meta.asset.id);
  }

  return readableIds;
}
