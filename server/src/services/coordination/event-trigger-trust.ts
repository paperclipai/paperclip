import { and, eq, inArray } from "drizzle-orm";
import { agents, projects, type Db } from "@paperclipai/db";
import type { SourceTrustMetadata } from "@paperclipai/shared";
import { isLowTrustQuarantined } from "../source-trust.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";

export interface RecordEventTriggerTrustCandidate {
  assigneeAgentId: string | null;
  projectId: string | null;
}

/**
 * Suppresses record_event routine triggers targeting standard-trust assignees
 * when the triggering record write is quarantined low-trust output.
 * Resolves trust using both agent-level and routine project-level policy.
 */
export async function filterRecordEventTriggersForTrustInTx<
  T extends RecordEventTriggerTrustCandidate,
>(params: {
  tx: Db;
  companyId: string;
  triggers: readonly T[];
  recordSourceTrust?: SourceTrustMetadata | null;
}): Promise<T[]> {
  const { tx, companyId, triggers, recordSourceTrust } = params;
  if (!isLowTrustQuarantined(recordSourceTrust) || triggers.length === 0) {
    return [...triggers];
  }

  const assigneeIds = [
    ...new Set(
      triggers
        .map((t) => t.assigneeAgentId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (assigneeIds.length === 0) return [];

  const projectIds = [
    ...new Set(
      triggers
        .map((t) => t.projectId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const [assigneeRows, projectRows] = await Promise.all([
    tx
      .select({
        id: agents.id,
        companyId: agents.companyId,
        permissions: agents.permissions,
      })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, assigneeIds))),
    projectIds.length > 0
      ? tx
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds)))
      : Promise.resolve([]),
  ]);

  const agentById = new Map(assigneeRows.map((a) => [a.id, a]));
  const projectById = new Map(projectRows.map((p) => [p.id, p]));

  return triggers.filter((item) => {
    if (!item.assigneeAgentId) return false;
    const agent = agentById.get(item.assigneeAgentId);
    if (!agent) return false;
    const project = item.projectId ? (projectById.get(item.projectId) ?? null) : null;
    return resolveCoreTrustPreset({ companyId, agent, project }).kind === "low_trust_review";
  });
}
