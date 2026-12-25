import type { Db } from "@paperclipai/db";
import type { AcceptedPlanDecomposition } from "@paperclipai/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { documentRevisions, issuePlanDecompositions, issues } from "@paperclipai/db";

type Ctx = {
  db: Db;
  normalizeIssuePlanDecompositionChildIds: (value: unknown) => string[];
  serializeAcceptedPlanDecomposition: (
    decomposition: typeof issuePlanDecompositions.$inferSelect,
  ) => AcceptedPlanDecomposition;
} & Record<string, any>;

export function createIssueAcceptedPlanServiceMethods(ctx: Ctx) {
  const { db, normalizeIssuePlanDecompositionChildIds, serializeAcceptedPlanDecomposition } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    listAcceptedPlanDecompositions: async (sourceIssueId: string) => {
      const sourceIssue = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, sourceIssueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue) return [];

      const rows = await db
        .select({
          decomposition: issuePlanDecompositions,
          revisionNumber: documentRevisions.revisionNumber,
        })
        .from(issuePlanDecompositions)
        .leftJoin(
          documentRevisions,
          eq(
            documentRevisions.id,
            issuePlanDecompositions.acceptedPlanRevisionId,
          ),
        )
        .where(
          and(
            eq(issuePlanDecompositions.companyId, sourceIssue.companyId),
            eq(issuePlanDecompositions.sourceIssueId, sourceIssue.id),
          ),
        )
        .orderBy(desc(issuePlanDecompositions.createdAt));

      if (rows.length === 0) return [];

      const allChildIds = new Set<string>();
      for (const row of rows) {
        for (const childId of normalizeIssuePlanDecompositionChildIds(
          row.decomposition.childIssueIds,
        )) {
          allChildIds.add(childId);
        }
      }

      const childIssueRows =
        allChildIds.size > 0
          ? await db
              .select({
                id: issues.id,
                identifier: issues.identifier,
                title: issues.title,
                status: issues.status,
                priority: issues.priority,
                assigneeAgentId: issues.assigneeAgentId,
                assigneeUserId: issues.assigneeUserId,
              })
              .from(issues)
              .where(
                and(
                  eq(issues.companyId, sourceIssue.companyId),
                  inArray(issues.id, Array.from(allChildIds)),
                ),
              )
          : [];
      const childIssueMap = new Map(childIssueRows.map((row) => [row.id, row]));

      return rows.map((row) => {
        const decomposition = serializeAcceptedPlanDecomposition(
          row.decomposition,
        );
        const childIds = decomposition.childIssueIds;
        return {
          ...decomposition,
          acceptedPlanRevisionNumber: row.revisionNumber ?? null,
          childIssues: childIds
            .map((childId) => childIssueMap.get(childId) ?? null)
            .filter(
              (entry): entry is NonNullable<typeof entry> => entry !== null,
            ),
        };
      });
    },
  };
}
