import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { decisionBundles, decisions, decisionTargetIssues, issues, type Db } from "@paperclipai/db";
import type { AttentionReadTiming } from "./attention-read-timing.js";
import { extractDismissedUuidIds } from "./attention-summary-enrichment.js";
import {
  getDecisionPresenceCacheToken,
  isCompanyOpenDecisionsKnownEmpty,
  markCompanyOpenDecisionsEmpty,
} from "./decision-presence-cache.js";

export type DecisionLaneOptions = {
  readDb: Db;
  cacheDb?: Db;
  companyId: string;
  readCondition?: SQL<boolean>;
  summaryOnly: boolean;
  dismissals: ReadonlyMap<string, unknown>;
  includeAllSources: boolean;
  all?: boolean;
  openDecisionLimit: number;
  timing: AttentionReadTiming;
};

function decisionChangeHashExpr(
  summaryOnly: boolean,
  dismissals: ReadonlyMap<string, unknown>,
  hashSql: SQL<string>,
) {
  if (!summaryOnly) return hashSql;
  const dismissedIds = extractDismissedUuidIds(dismissals, "attention:decision:");
  if (dismissedIds.length === 0) return sql<string>`''`;
  return sql<string>`case when ${inArray(decisions.id, dismissedIds)} then ${hashSql} else '' end`;
}

export async function loadDecisionLane(options: DecisionLaneOptions) {
  const { readDb, companyId, readCondition, summaryOnly, dismissals, includeAllSources, all, openDecisionLimit, timing } = options;
  const cacheDb = options.cacheDb ?? readDb;
  if (!includeAllSources) {
    return { openDecisions: [], bundleRows: [] as Array<{ id: string; title: string }> };
  }
  return timing.time("lane_decisions", async () => {
    if (isCompanyOpenDecisionsKnownEmpty(cacheDb, companyId)) {
      return { openDecisions: [], bundleRows: [] as Array<{ id: string; title: string }> };
    }
    const cacheToken = getDecisionPresenceCacheToken(cacheDb);
    const targetPrivacyCondition = readCondition
      ? sql<boolean>`not exists (
          select 1 from ${decisionTargetIssues} dti
            inner join ${issues} on ${issues.id} = dti.issue_id and ${issues.companyId} = ${decisions.companyId}
            where dti.decision_id = ${decisions.id}
              and not coalesce(${readCondition}, false)
        )`
      : undefined;
    const openDecisionQuery = readDb
      .select({
        id: decisions.id,
        bundleId: decisions.bundleId,
        originAgentId: decisions.originAgentId,
        ruleKey: decisions.ruleKey,
        title: decisions.title,
        changeContent: decisionChangeHashExpr(
          summaryOnly,
          dismissals,
          sql<string>`md5(jsonb_build_object('title', ${decisions.title}, 'body', ${decisions.body}, 'options', ${decisions.options})::text)`,
        ),
        body: summaryOnly ? sql<string>`''` : decisions.body,
        status: decisions.status,
        expiresAt: decisions.expiresAt,
        originIssueId: decisions.originIssueId,
        createdAt: decisions.createdAt,
        updatedAt: decisions.updatedAt,
      })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), targetPrivacyCondition))
      .orderBy(desc(decisions.updatedAt), desc(decisions.id));
    const openDecisions = await (all ? openDecisionQuery : openDecisionQuery.limit(openDecisionLimit));
    if (openDecisions.length === 0 && !targetPrivacyCondition) {
      markCompanyOpenDecisionsEmpty(cacheDb, companyId, cacheToken);
    }
    const bundleIds = !summaryOnly
      ? [...new Set(openDecisions.map((decision) => decision.bundleId).filter((value): value is string => Boolean(value)))]
      : [];
    const bundleRows = bundleIds.length > 0
      ? await readDb
          .select({ id: decisionBundles.id, title: decisionBundles.title })
          .from(decisionBundles)
          .where(and(eq(decisionBundles.companyId, companyId), inArray(decisionBundles.id, bundleIds)))
      : [];
    return { openDecisions, bundleRows };
  });
}
