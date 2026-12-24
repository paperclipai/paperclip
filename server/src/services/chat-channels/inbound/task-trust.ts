import { issueAccessGrants, issues, teamMembers, teams } from "@paperclipai/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { LOW_TRUST_PR_PROPOSE_TOOL_CLASS, LOW_TRUST_REVIEW_PRESET, LOW_TRUST_REVIEW_PRESET_VERSION, LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION } from "@paperclipai/shared";
import {
  areAgentsPositivelyLowTrust,
  findStandardTrustAgentMembersForPrivateChannel,
  findStandardTrustAgentMembersForPrivateProject,
  findStandardTrustAgentReadersForIssue,
} from "../../low-trust-privacy.js";
import type { DbOrTransaction, EndpointRow } from "../runtime-types.js";

function policyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function applyChatTaskReviewContainment(taskTx: DbOrTransaction, endpoint: EndpointRow, issue: typeof issues.$inferSelect): Promise<void> {
  const reviewPreset = {
    id: LOW_TRUST_REVIEW_PRESET,
    version: LOW_TRUST_REVIEW_PRESET_VERSION,
    rawOutputDisposition: LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
  } as const;
  const now = new Date();
  const privacyRootIssueId = issue.privacyRootIssueId ?? issue.id;
  await taskTx
    .update(issues)
    .set({
      visibility: "private",
      privacyRootIssueId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [],
        ...issue.executionPolicy,
        reviewPreset,
        authorizationPolicy: {
          ...policyRecord(issue.executionPolicy?.authorizationPolicy),
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          reviewPreset,
          trustBoundary: {
            mode: LOW_TRUST_REVIEW_PRESET,
            companyId: endpoint.companyId,
            rootIssueId: issue.id,
            issueIds: [issue.id],
            allowedAgentIds: [endpoint.assignedAgentId],
            allowedToolClasses: [
              "git.read",
              LOW_TRUST_PR_PROPOSE_TOOL_CLASS,
              "github.pr.read",
              "tests.local",
            ],
            ...policyRecord(policyRecord(issue.executionPolicy?.authorizationPolicy)?.trustBoundary),
          },
        },
      },
      updatedAt: now,
    })
    .where(
      and(
        eq(issues.id, issue.id),
        eq(issues.companyId, endpoint.companyId),
      ),
    );

  // Ensure no standard-trust agent (other than the endpoint's own contained
  // assigned agent) can read this contained guest task via direct grants,
  // mixed-trust team grants, or private project/channel membership.
  const standardReaders = await findStandardTrustAgentReadersForIssue(
    taskTx as unknown as Parameters<typeof findStandardTrustAgentReadersForIssue>[0],
    endpoint.companyId,
    {
      id: issue.id,
      companyId: endpoint.companyId,
      visibility: "private",
      privacyRootIssueId,
      privacyParentIssueId: issue.privacyParentIssueId,
      projectId: issue.projectId,
      channelId: issue.channelId,
      assigneeAgentId: issue.assigneeAgentId,
    },
    { excludeAgentId: endpoint.assignedAgentId },
  );
  if (standardReaders.length === 0) return;

  const activeGrants = await taskTx
    .select({
      id: issueAccessGrants.id,
      subjectType: issueAccessGrants.subjectType,
      subjectId: issueAccessGrants.subjectId,
    })
    .from(issueAccessGrants)
    .where(
      and(
        eq(issueAccessGrants.issueId, issue.id),
        inArray(issueAccessGrants.subjectType, ["agent", "team"]),
        isNull(issueAccessGrants.revokedAt),
      ),
    );
  const directAgentIds = activeGrants
    .filter((row) => row.subjectType === "agent" && row.subjectId !== endpoint.assignedAgentId)
    .map((row) => row.subjectId);
  const teamIds = activeGrants
    .filter((row) => row.subjectType === "team")
    .map((row) => row.subjectId);
  const teamAgentRows =
    teamIds.length > 0
      ? await taskTx
          .select({
            teamId: teamMembers.teamId,
            subjectId: teamMembers.subjectId,
          })
          .from(teamMembers)
          .innerJoin(
            teams,
            and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
          )
          .where(
            and(
              eq(teamMembers.companyId, endpoint.companyId),
              inArray(teamMembers.teamId, teamIds),
              eq(teamMembers.subjectType, "agent"),
              isNull(teams.archivedAt),
            ),
          )
      : [];
  const allAgentIds = [
    ...new Set([
      ...directAgentIds,
      ...teamAgentRows
        .map((row) => row.subjectId)
        .filter((agentId) => agentId !== endpoint.assignedAgentId),
    ]),
  ];
  const lowTrustMap = await areAgentsPositivelyLowTrust(
    taskTx as unknown as Parameters<typeof areAgentsPositivelyLowTrust>[0],
    endpoint.companyId,
    allAgentIds,
  );
  const mixedTeamIds = new Set(
    teamAgentRows
      .filter((row) => row.subjectId !== endpoint.assignedAgentId && !lowTrustMap.get(row.subjectId))
      .map((row) => row.teamId),
  );
  const grantIdsToRevoke = activeGrants
    .filter((row) => {
      if (row.subjectType === "agent") {
        return row.subjectId !== endpoint.assignedAgentId && !lowTrustMap.get(row.subjectId);
      }
      return mixedTeamIds.has(row.subjectId);
    })
    .map((row) => row.id);
  if (grantIdsToRevoke.length > 0) {
    await taskTx
      .update(issueAccessGrants)
      .set({ revokedAt: now })
      .where(inArray(issueAccessGrants.id, grantIdsToRevoke));
  }

  const clearPatch: { projectId?: null; channelId?: null } = {};
  if (issue.projectId) {
    const projectReaders = await findStandardTrustAgentMembersForPrivateProject(
      taskTx as unknown as Parameters<typeof findStandardTrustAgentMembersForPrivateProject>[0],
      endpoint.companyId,
      issue.projectId,
    );
    if (projectReaders.some((agentId) => agentId !== endpoint.assignedAgentId)) {
      clearPatch.projectId = null;
    }
  }
  if (issue.channelId) {
    const channelReaders = await findStandardTrustAgentMembersForPrivateChannel(
      taskTx as unknown as Parameters<typeof findStandardTrustAgentMembersForPrivateChannel>[0],
      endpoint.companyId,
      issue.channelId,
    );
    if (channelReaders.some((agentId) => agentId !== endpoint.assignedAgentId)) {
      clearPatch.channelId = null;
    }
  }
  if (Object.keys(clearPatch).length > 0) {
    await taskTx
      .update(issues)
      .set({ ...clearPatch, updatedAt: now })
      .where(and(eq(issues.id, issue.id), eq(issues.companyId, endpoint.companyId)));
  }
}
