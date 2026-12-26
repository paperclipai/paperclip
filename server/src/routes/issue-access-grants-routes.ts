import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { notifyChatInboundWakeNotices } from "../services/chat-inbound-wake-notice-notifications.js";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { issueAccessGrants, issues as issueRows, projectAccessMembers, projects } from "@paperclipai/db";
import { autoUnassignLowTrustAssignees, findPrivateSubtreeIssueIdsForRoots, isAgentPositivelyLowTrust, promoteQuarantinedSourceTrustForIssues } from "../services/low-trust-privacy.js";
import { logActivitiesBatch } from "../services/activity-log.js";
import { validate } from "../middleware/validate.js";
import * as serviceIndex from "../services/index.js";
import { logActivity } from "../services/index.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import type { issueService } from "../services/index.js";

type Ctx = {
  assertIssueGrantSubjectExists: (...args: any[]) => Promise<any>;
  assertIssueReadAllowed: (...args: any[]) => Promise<any>;
  batchFilterReadableAndManageableIssues: (...args: any[]) => Promise<any>;
  createIssueAccessGrantSchema: any;
  db: Db;
  enrichIssueAccessGrants: (...args: any[]) => Promise<any>;
  resolveManagedIssueForPrivacy: (...args: any[]) => Promise<any>;
  revokeIssueAccessGrantSchema: any;
  router: Router;
  svc: ReturnType<typeof issueService>;
} & Record<string, any>;

export function registerIssueAccessGrantsRoutes(ctx: Ctx) {
  const { assertIssueGrantSubjectExists, assertIssueReadAllowed, batchFilterReadableAndManageableIssues, createIssueAccessGrantSchema, db, enrichIssueAccessGrants, resolveManagedIssueForPrivacy, revokeIssueAccessGrantSchema, svc } = ctx;
  const router = ctx.router;
  router.get("/issues/:id/access-grants", async (req, res) => {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
    const managedIssue = await resolveManagedIssueForPrivacy(req, res, issue);
    if (!managedIssue) return;
    const ancestry = await db.select().from(issueRows).where(inArray(issueRows.id, sql`(
      with recursive ancestry as (
        select id, company_id, privacy_parent_issue_id from issues where id = ${issue.id} and company_id = ${issue.companyId}
        union
        select p.id, p.company_id, p.privacy_parent_issue_id from issues p join ancestry c
          on p.id = c.privacy_parent_issue_id and p.company_id = c.company_id
          where p.visibility = 'private' or exists (select 1 from projects pp where pp.id = p.project_id and pp.visibility = 'private')
      ) select id from ancestry)`));
    const grants = await db.select().from(issueAccessGrants)
      .where(inArray(issueAccessGrants.issueId, ancestry.map(task => task.id)))
      .orderBy(desc(issueAccessGrants.createdAt), desc(issueAccessGrants.id));
    const effective: Array<typeof issueAccessGrants.$inferSelect & { inherited: boolean }> =
      grants.map(grant => ({ ...grant, inherited: grant.issueId !== issue.id }));
    const privateProjectIds = ancestry.flatMap(task => task.projectId ? [task.projectId] : []);
    const [members, teamOwnedPrivateProjects] = privateProjectIds.length
      ? await Promise.all([
          db.select({ member: projectAccessMembers }).from(projectAccessMembers)
            .innerJoin(projects, and(eq(projects.id, projectAccessMembers.projectId), eq(projects.companyId, issue.companyId), eq(projects.visibility, "private")))
            .where(inArray(projectAccessMembers.projectId, privateProjectIds)),
          db.select({ id: projects.id, ownerTeamId: projects.ownerTeamId, createdAt: projects.createdAt })
            .from(projects)
            .where(and(
              eq(projects.companyId, issue.companyId),
              eq(projects.visibility, "private"),
              inArray(projects.id, privateProjectIds),
            )),
        ])
      : [[], []];
    for (const { member } of members) effective.push({
      id: `project:${member.id}`, issueId: issue.id, subjectType: member.subjectType, subjectId: member.subjectId,
      source: member.subjectType === "team" ? "team" : "project", grantedByUserId: null, grantedByAgentId: null, createdAt: member.createdAt, revokedAt: null, inherited: true,
    });
    for (const proj of teamOwnedPrivateProjects) {
      if (!proj.ownerTeamId) continue;
      effective.push({
        id: `project-team:${proj.id}:${proj.ownerTeamId}`,
        issueId: issue.id,
        subjectType: "team",
        subjectId: proj.ownerTeamId,
        source: "team",
        grantedByUserId: null,
        grantedByAgentId: null,
        createdAt: proj.createdAt,
        revokedAt: null,
        inherited: true,
      });
    }
    for (const task of ancestry) {
      for (const subjectId of new Set([task.responsibleUserId, task.createdByUserId].filter((id): id is string => Boolean(id)))) {
        effective.push({ id: `owner:${task.id}:${subjectId}`, issueId: task.id, subjectType: "user", subjectId,
          source: "owner", grantedByUserId: null, grantedByAgentId: null, createdAt: task.createdAt, revokedAt: null, inherited: task.id !== issue.id });
      }
    }
    res.json(await enrichIssueAccessGrants(issue.companyId, effective));
  });

  router.post(
    "/issues/:id/access-grants",
    validate(createIssueAccessGrantSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
      const managedIssue = await resolveManagedIssueForPrivacy(req, res, issue);
      if (!managedIssue) return;
      if (managedIssue.privacyRootIssueId === null) {
        res.status(409).json({ error: "Open issues do not require access grants" });
        return;
      }
      const subjectType = req.body.subjectType as "user" | "agent" | "team";
      const subjectId = req.body.subjectId as string;
      const grantSource = (req.body.source as "explicit" | "team" | undefined)
        ?? (subjectType === "team" ? "team" : "explicit");
      const includeReferencedIssueIds = Array.isArray(req.body.includeReferencedIssueIds)
        ? [...new Set((req.body.includeReferencedIssueIds as string[]).filter((refId) => refId !== managedIssue.id))]
        : [];
      await assertIssueGrantSubjectExists(issue.companyId, subjectType, subjectId);
      if (subjectType === "team") {
        await serviceIndex.teamService(db).assertTeamGrantAllowed({
          companyId: issue.companyId,
          teamId: subjectId,
          actor: req.actor,
          target: { resourceType: "issue", resourceId: managedIssue.id },
        });
      }
      const manageableReferencedIssues: Array<{ id: string }> = [];
      if (includeReferencedIssueIds.length > 0) {
        const refRows = await db
          .select({
            id: issueRows.id,
            companyId: issueRows.companyId,
            projectId: issueRows.projectId,
            parentId: issueRows.parentId,
            status: issueRows.status,
            assigneeAgentId: issueRows.assigneeAgentId,
            assigneeUserId: issueRows.assigneeUserId,
            responsibleUserId: issueRows.responsibleUserId,
            createdByUserId: issueRows.createdByUserId,
            privacyRootIssueId: issueRows.privacyRootIssueId,
          })
          .from(issueRows)
          .where(
            and(
              eq(issueRows.companyId, issue.companyId),
              inArray(issueRows.id, includeReferencedIssueIds),
              sql`${issueRows.privacyRootIssueId} is not null`,
            ),
          );
        const filteredRefs = await batchFilterReadableAndManageableIssues(req, issue.companyId, refRows);
        for (const refRow of filteredRefs) {
          manageableReferencedIssues.push({ id: refRow.id });
        }
      }
      const actor = getActorInfo(req);
      const { primary: result, additionalGrants } = await db.transaction(async (tx) => {
        if (subjectType === "team") {
          // Lock team row FOR UPDATE before checking team membership or locking issues
          // (lock order: agents -> teams -> issues) so concurrent addTeamMember /
          // trust-preset changes serialize cleanly with team issue shares.
          await tx
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.companyId, issue.companyId), eq(teams.id, subjectId)))
            .for("update");
        }
        const grantingToStandardAgent =
          (subjectType === "agent" && !(await isAgentPositivelyLowTrust(tx, issue.companyId, subjectId))) ||
          (subjectType === "team" && (await teamContainsStandardTrustAgents(tx, issue.companyId, [subjectId])));
        const allRootIssueIds = [managedIssue.id, ...manageableReferencedIssues.map((r) => r.id)];
        const allSubtreeIssueIds = grantingToStandardAgent
          ? await findPrivateSubtreeIssueIdsForRoots(tx, issue.companyId, allRootIssueIds)
          : allRootIssueIds;
        // Lock the target issue(s) and private descendants FOR UPDATE in sorted order
        // so concurrent low-trust writes serialize cleanly against this share grant.
        const lockIssueIds = [...new Set(allSubtreeIssueIds)].sort();
        await tx
          .select({ id: issueRows.id })
          .from(issueRows)
          .where(and(eq(issueRows.companyId, issue.companyId), inArray(issueRows.id, lockIssueIds)))
          .for("update");
        // Grants on an ancestor can restore current chat authority on descendants.
        await notifyChatInboundWakeNotices(tx, { companyId: issue.companyId });
        // Batched active-grant check + insert across primary and manageable referenced issues
        // (we already hold FOR UPDATE row locks on all target issues in sorted order).
        const existingActiveGrants = await tx
          .select()
          .from(issueAccessGrants)
          .where(
            and(
              inArray(issueAccessGrants.issueId, allRootIssueIds),
              eq(issueAccessGrants.subjectType, subjectType),
              eq(issueAccessGrants.subjectId, subjectId),
              isNull(issueAccessGrants.revokedAt),
            ),
          )
          .orderBy(desc(issueAccessGrants.createdAt), desc(issueAccessGrants.id));
        const activeByIssueId = new Map<string, typeof issueAccessGrants.$inferSelect>();
        for (const grant of existingActiveGrants) {
          if (!activeByIssueId.has(grant.issueId)) activeByIssueId.set(grant.issueId, grant);
        }
        const missingIssueIds = allRootIssueIds.filter((targetId) => !activeByIssueId.has(targetId));
        const insertedGrants = missingIssueIds.length > 0
          ? await tx
              .insert(issueAccessGrants)
              .values(
                missingIssueIds.map((targetId) => ({
                  issueId: targetId,
                  subjectType,
                  subjectId,
                  source: grantSource,
                  grantedByUserId: actor.actorType === "user" ? actor.actorId : null,
                  grantedByAgentId: actor.agentId,
                })),
              )
              .returning()
          : [];
        const insertedByIssueId = new Map(insertedGrants.map((grant) => [grant.issueId, grant]));
        const primary = activeByIssueId.has(managedIssue.id)
          ? { grant: activeByIssueId.get(managedIssue.id)!, created: false as const }
          : { grant: insertedByIssueId.get(managedIssue.id)!, created: true as const };
        const additional = manageableReferencedIssues.map((refIssue) =>
          activeByIssueId.has(refIssue.id)
            ? { grant: activeByIssueId.get(refIssue.id)!, created: false as const }
            : { grant: insertedByIssueId.get(refIssue.id)!, created: true as const },
        );
        if (grantingToStandardAgent && lockIssueIds.length > 0) {
          await autoUnassignLowTrustAssignees(
            tx,
            issue.companyId,
            lockIssueIds,
            {
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              reason:
                subjectType === "team"
                  ? "issue_access_grant_standard_team"
                  : "issue_access_grant_standard_agent",
            },
          );
        }
        return { primary, additionalGrants: additional };
      });
      const createdGrants = [result, ...additionalGrants].filter((entry) => entry.created);
      if (createdGrants.length > 0) {
        await logActivitiesBatch(
          db,
          createdGrants.map((createdEntry) => ({
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue_access_grant.created",
            entityType: "issue_access_grant",
            entityId: createdEntry.grant.id,
            details: {
              issueId: createdEntry.grant.issueId,
              subjectType: createdEntry.grant.subjectType,
              subjectId: createdEntry.grant.subjectId,
              source: createdEntry.grant.source,
            },
          })),
        );
      }
      const [enriched] = await enrichIssueAccessGrants(issue.companyId, [result.grant]);
      res.status(result.created ? 201 : 200).json(enriched);
    },
  );

  router.post(
    "/issues/:id/access-grants/:grantId/revoke",
    validate(revokeIssueAccessGrantSchema),
    async (req, res) => {
      const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
      if (!issue || !(await assertIssueReadAllowed(req, res, issue))) return;
      const managedIssue = await resolveManagedIssueForPrivacy(req, res, issue);
      if (!managedIssue) return;
      const [grant] = await db
        .update(issueAccessGrants)
        .set({ revokedAt: new Date() })
        .where(and(
          eq(issueAccessGrants.id, req.params.grantId as string),
          eq(issueAccessGrants.issueId, managedIssue.id),
          isNull(issueAccessGrants.revokedAt),
        ))
        .returning();
      if (!grant) {
        res.status(404).json({ error: "Issue access grant not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue_access_grant.revoked",
        entityType: "issue_access_grant",
        entityId: grant.id,
        details: { issueId: grant.issueId, subjectType: grant.subjectType, subjectId: grant.subjectId },
      });
      res.json(grant);
    },
  );
}
