import { and, eq, inArray } from "drizzle-orm";
import {
  assets,
  heartbeatRuns,
  issues,
  issueAttachments,
  recordAttachments,
  recordDatabasePermissions,
  recordDatabases,
  records,
  runnerApiResponseReservations,
  type Db,
  type RecordDatabasePermissionRow,
} from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { canActorReadHeartbeatRun } from "./heartbeat-run-privacy.js";
import {
  evaluateEffectivePermissions,
  resolveRecordServiceActorFromAuthorizationActor,
  toAuthorizationActorForRecords,
} from "./records/common.js";
import {
  isLowTrustRecordScopeAllowed,
  shouldRedactQuarantinedRecordForActor,
} from "./records/trust-policy.js";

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
  const sourceIssueId = parts[1] === "assets" ? parts[3] : parts[2];
  const needsSourceIssueCheck = ns === "issues" && !isDraft;
  if (needsSourceIssueCheck && (!sourceIssueId || !isUuidLike(sourceIssueId))) return false;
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

  const [sourceIssueRows, captures, attachments, recBindings] = await Promise.all([
    needsSourceIssueCheck
      ? db.select({ id: issues.id }).from(issues)
          .where(and(eq(issues.id, sourceIssueId!), eq(issues.companyId, asset.companyId))).limit(1)
      : Promise.resolve<Array<{ id: string }>>([]),
    db.select({ run: heartbeatRuns }).from(runnerApiResponseReservations)
      .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, runnerApiResponseReservations.runId))
      .where(and(eq(runnerApiResponseReservations.assetId, asset.id), eq(runnerApiResponseReservations.companyId, asset.companyId))),
    db.select({ issueId: issueAttachments.issueId }).from(issueAttachments)
      .where(and(eq(issueAttachments.assetId, asset.id), eq(issueAttachments.companyId, asset.companyId))),
    db
      .select({
        database: recordDatabases,
        recordSourceTrust: records.sourceTrust,
      })
      .from(recordAttachments)
      .leftJoin(recordDatabases, eq(recordDatabases.id, recordAttachments.databaseId))
      .leftJoin(records, eq(records.id, recordAttachments.recordId))
      .where(
        and(
          eq(recordAttachments.assetId, asset.id),
          eq(recordAttachments.companyId, asset.companyId),
        ),
      ),
  ]);

  if (needsSourceIssueCheck && !sourceIssueRows[0]) return false;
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
      const canReadDb = evaluateEffectivePermissions(
        recordActor,
        binding.database,
        permsByDbId.get(binding.database.id) ?? [],
      ).read;
      if (!canReadDb) return false;
      if (shouldRedactQuarantinedRecordForActor(binding.recordSourceTrust, recordActor)) {
        return false;
      }
      return true;
    });
    if (!canReadAtLeastOne) return false;
  }

  return true;
}
