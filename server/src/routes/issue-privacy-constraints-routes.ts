import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import type { IssuePrivacyConstraints } from "@paperclipai/shared";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { issueReferenceMentions, issues as issueRows, projects, recordDatabasePermissions, recordDatabases, recordIssueLinks, records as companyRecords } from "@paperclipai/db";
import { areAgentsPositivelyLowTrust, findLowTrustAssigneesInSubtree, findPrivateDescendantsInSubtree } from "../services/low-trust-privacy.js";
import { evaluateEffectivePermissions, resolveRecordServiceActor } from "../services/records/common.js";
import { getAccessibleResource } from "./authz.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  batchFilterReadableAndManageableIssues: (...args: any[]) => Promise<any>;
  computePublishableDescendants: (...args: any[]) => Promise<any>;
  db: Db;
  resolveManagedIssueForPrivacy: (...args: any[]) => Promise<any>;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssuePrivacyConstraintsRoutes(ctx: Ctx) {
  const { batchFilterReadableAndManageableIssues, computePublishableDescendants, db, resolveManagedIssueForPrivacy, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/privacy-constraints", async (req, res) => {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await resolveManagedIssueForPrivacy(req, res, issue))) return;
    // A task owner need not be able to read its surrounding private scope.
    // Read policy internally and return only action hints, never scope identity.
    const [
      project,
      parent,
      subtreeLowTrustAssignees,
      privateDescendants,
      referencedPrivateCandidates,
      linkedRestrictedDbRows,
    ] = await Promise.all([
      issue.projectId
        ? db.select({ visibility: projects.visibility, personalOwnerUserId: projects.personalOwnerUserId })
            .from(projects).where(and(eq(projects.id, issue.projectId), eq(projects.companyId, issue.companyId)))
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      issue.privacyParentIssueId
        ? db.select({ visibility: issueRows.visibility, projectId: issueRows.projectId })
            .from(issueRows).where(and(eq(issueRows.id, issue.privacyParentIssueId), eq(issueRows.companyId, issue.companyId)))
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      findLowTrustAssigneesInSubtree(db, issue.companyId, issue.id),
      findPrivateDescendantsInSubtree(db, issue.companyId, issue.id),
      db.select({
          id: issueRows.id,
          companyId: issueRows.companyId,
          identifier: issueRows.identifier,
          title: issueRows.title,
          projectId: issueRows.projectId,
          parentId: issueRows.parentId,
          status: issueRows.status,
          assigneeAgentId: issueRows.assigneeAgentId,
          assigneeUserId: issueRows.assigneeUserId,
          responsibleUserId: issueRows.responsibleUserId,
          createdByUserId: issueRows.createdByUserId,
        })
        .from(issueReferenceMentions)
        .innerJoin(
          issueRows,
          and(
            eq(issueRows.id, issueReferenceMentions.targetIssueId),
            eq(issueRows.companyId, issue.companyId),
          ),
        )
        .where(
          and(
            eq(issueReferenceMentions.companyId, issue.companyId),
            eq(issueReferenceMentions.sourceIssueId, issue.id),
            or(eq(issueRows.visibility, "private"), sql`${issueRows.privacyRootIssueId} is not null`),
          ),
        ),
      db.select({
          id: recordDatabases.id,
          path: recordDatabases.path,
          name: recordDatabases.name,
          accessMode: recordDatabases.accessMode,
          createdByUserId: recordDatabases.createdByUserId,
        })
        .from(recordIssueLinks)
        .innerJoin(
          companyRecords,
          and(eq(companyRecords.id, recordIssueLinks.recordId), eq(companyRecords.companyId, issue.companyId)),
        )
        .innerJoin(
          recordDatabases,
          and(
            eq(recordDatabases.id, companyRecords.databaseId),
            eq(recordDatabases.companyId, issue.companyId),
            eq(recordDatabases.accessMode, "restricted"),
            isNull(recordDatabases.archivedAt),
          ),
        )
        .where(
          and(
            eq(recordIssueLinks.companyId, issue.companyId),
            eq(recordIssueLinks.issueId, issue.id),
          ),
        ),
    ]);
    const [parentProject] = parent?.projectId ? await db.select({ visibility: projects.visibility })
      .from(projects).where(and(eq(projects.id, parent.projectId), eq(projects.companyId, issue.companyId))) : [];

    // Filter private descendants to only those the caller can read, manage, and publish
    // (including full parent-chain validation up to `issue.id`).
    const manageableDescendants = await batchFilterReadableAndManageableIssues(
      req,
      issue.companyId,
      privateDescendants.map((desc) => ({
        ...desc,
        companyId: issue.companyId,
      })),
    );
    const { publishableIds: publishableDescendantIds } = await computePublishableDescendants(
      db,
      issue.companyId,
      issue.id,
      manageableDescendants,
    );

    const rootLowTrust = subtreeLowTrustAssignees.find((entry) => entry.isRoot) ?? null;
    const assignedLowTrustAgent = rootLowTrust
      ? { id: rootLowTrust.agentId, name: rootLowTrust.agentName }
      : null;
    const descendantLowTrustAssignees = subtreeLowTrustAssignees
      .filter((entry) => !entry.isRoot && publishableDescendantIds.has(entry.issueId))
      .map((entry) => ({
        issueId: entry.issueId,
        identifier: entry.identifier,
        agentId: entry.agentId,
        agentName: entry.agentName,
      }));
    const shareDescendantLowTrustAgentNames = [
      ...new Set(
        subtreeLowTrustAssignees
          .filter((entry) => !entry.isRoot)
          .map((entry) => entry.agentName),
      ),
    ];

    const uniqueRefMap = new Map<string, (typeof referencedPrivateCandidates)[number]>();
    for (const candidate of referencedPrivateCandidates) {
      if (candidate.id === issue.id || uniqueRefMap.has(candidate.id)) continue;
      uniqueRefMap.set(candidate.id, candidate);
    }
    const manageableReferenced = await batchFilterReadableAndManageableIssues(
      req,
      issue.companyId,
      [...uniqueRefMap.values()],
    );
    const referencedPrivateIssues = manageableReferenced.map((candidate: any) => ({
      id: candidate.id,
      identifier: candidate.identifier,
      title: candidate.title,
    }));

    const uniqueDbMap = new Map<string, (typeof linkedRestrictedDbRows)[number]>();
    for (const row of linkedRestrictedDbRows) {
      if (!uniqueDbMap.has(row.id)) uniqueDbMap.set(row.id, row);
    }
    const linkedDbIds = [...uniqueDbMap.keys()];
    const allDbPermRows = linkedDbIds.length > 0
      ? await db
          .select({
            databaseId: recordDatabasePermissions.databaseId,
            principalType: recordDatabasePermissions.principalType,
            principalId: recordDatabasePermissions.principalId,
            canRead: recordDatabasePermissions.canRead,
            canCreate: recordDatabasePermissions.canCreate,
            canUpdate: recordDatabasePermissions.canUpdate,
            canDelete: recordDatabasePermissions.canDelete,
            canManageSchema: recordDatabasePermissions.canManageSchema,
          })
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, issue.companyId),
              inArray(recordDatabasePermissions.databaseId, linkedDbIds),
            ),
          )
      : [];
    const permsByDbId = new Map<string, typeof allDbPermRows>();
    for (const row of allDbPermRows) {
      const list = permsByDbId.get(row.databaseId) ?? [];
      list.push(row);
      permsByDbId.set(row.databaseId, list);
    }
    const recordActor = linkedDbIds.length > 0
      ? await resolveRecordServiceActor(db, req, issue.companyId, { allowLowTrustRecordBoundary: true })
      : undefined;
    const readableLinkedDbs = [...uniqueDbMap.values()].filter((dbRow) => {
      const perms = permsByDbId.get(dbRow.id) ?? [];
      return evaluateEffectivePermissions(recordActor, dbRow, perms).read === true;
    });
    const readableDbIds = new Set(readableLinkedDbs.map((row) => row.id));
    const writerPermRows = allDbPermRows.filter(
      (row) =>
        readableDbIds.has(row.databaseId) &&
        row.principalType === "agent" &&
        (row.canCreate || row.canUpdate || row.canDelete),
    );
    const writerAgentIds = writerPermRows.map((row) => row.principalId);
    const lowTrustWriterMap = writerAgentIds.length > 0
      ? await areAgentsPositivelyLowTrust(db, issue.companyId, writerAgentIds)
      : new Map<string, boolean>();
    const dbHasLowTrustWriter = new Set<string>();
    for (const row of writerPermRows) {
      if (lowTrustWriterMap.get(row.principalId) === true) {
        dbHasLowTrustWriter.add(row.databaseId);
      }
    }
    const linkedRestrictedDatabases = readableLinkedDbs.map((entry) => ({
      id: entry.id,
      path: entry.path,
      name: entry.name,
      hasLowTrustWriters: dbHasLowTrustWriter.has(entry.id),
    }));

    res.json({
      publicBlockedBy: project?.visibility === "private" && !project.personalOwnerUserId ? "project"
        : parent?.visibility === "private" || parentProject?.visibility === "private" ? "parent" : null,
      leavesPersonalProject: project?.visibility === "private" && Boolean(project.personalOwnerUserId),
      assignedLowTrustAgent,
      descendantLowTrustAssignees,
      shareDescendantLowTrustAgentNames,
      privateSubtaskCount: publishableDescendantIds.size,
      referencedPrivateIssues,
      linkedRestrictedDatabases,
    } satisfies IssuePrivacyConstraints);
    // Visibility writes still recheck these rules under the privacy-tree lock.
  });
}
