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
    const changeContentExpr = decisionChangeHashExpr(
      summaryOnly,
      dismissals,
      sql<string>`md5(jsonb_build_object('title', ${decisions.title}, 'body', ${decisions.body}, 'options', ${decisions.options})::text)`,
    );
    const bodyExpr = summaryOnly ? sql<string>`''` : decisions.body;

    let openDecisions: Array<{
      id: string;
      bundleId: string | null;
      originAgentId: string;
      ruleKey: string | null;
      title: string;
      changeContent: string;
      body: string;
      status: string;
      expiresAt: Date;
      originIssueId: string;
      createdAt: Date;
      updatedAt: Date;
    }>;

    if (!targetPrivacyCondition) {
      const openDecisionQuery = readDb
        .select({
          id: decisions.id,
          bundleId: decisions.bundleId,
          originAgentId: decisions.originAgentId,
          ruleKey: decisions.ruleKey,
          title: decisions.title,
          changeContent: changeContentExpr,
          body: bodyExpr,
          status: decisions.status,
          expiresAt: decisions.expiresAt,
          originIssueId: decisions.originIssueId,
          createdAt: decisions.createdAt,
          updatedAt: decisions.updatedAt,
        })
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")))
        .orderBy(desc(decisions.updatedAt), desc(decisions.id));
      openDecisions = await (all ? openDecisionQuery : openDecisionQuery.limit(openDecisionLimit));
      if (openDecisions.length === 0) {
        markCompanyOpenDecisionsEmpty(cacheDb, companyId, cacheToken);
      }
    } else {
      const limitSql = all ? sql`` : sql`limit ${openDecisionLimit}`;
      const presenceRows = await readDb
        .select({
          companyHasOpen: sql<boolean>`"_presence"."company_has_open"`,
          id: sql<string | null>`"open_decisions"."id"`,
          bundleId: sql<string | null>`"open_decisions"."bundle_id"`,
          originAgentId: sql<string>`"open_decisions"."origin_agent_id"`,
          ruleKey: sql<string | null>`"open_decisions"."rule_key"`,
          title: sql<string>`"open_decisions"."title"`,
          changeContent: sql<string>`"open_decisions"."change_content"`,
          body: sql<string>`"open_decisions"."body"`,
          status: sql<string>`"open_decisions"."status"`,
          expiresAt: sql<Date>`"open_decisions"."expires_at"`.mapWith(decisions.expiresAt),
          originIssueId: sql<string>`"open_decisions"."origin_issue_id"`,
          createdAt: sql<Date>`"open_decisions"."created_at"`.mapWith(decisions.createdAt),
          updatedAt: sql<Date>`"open_decisions"."updated_at"`.mapWith(decisions.updatedAt),
        })
        .from(
          sql`(select exists(select 1 from ${decisions} where ${decisions.companyId} = ${companyId} and ${decisions.status} = 'open') as "company_has_open") as "_presence"`,
        )
        .leftJoin(
          sql`lateral (
            select
              ${decisions.id} as "id",
              ${decisions.bundleId} as "bundle_id",
              ${decisions.originAgentId} as "origin_agent_id",
              ${decisions.ruleKey} as "rule_key",
              ${decisions.title} as "title",
              ${changeContentExpr} as "change_content",
              ${bodyExpr} as "body",
              ${decisions.status} as "status",
              ${decisions.expiresAt} as "expires_at",
              ${decisions.originIssueId} as "origin_issue_id",
              ${decisions.createdAt} as "created_at",
              ${decisions.updatedAt} as "updated_at"
            from ${decisions}
            where ${decisions.companyId} = ${companyId}
              and ${decisions.status} = 'open'
              and ${targetPrivacyCondition}
            order by ${decisions.updatedAt} desc, ${decisions.id} desc
            ${limitSql}
          ) as "open_decisions"`,
          sql`"_presence"."company_has_open"`,
        );

      if (presenceRows.length === 1 && presenceRows[0]!.id == null) {
        if (presenceRows[0]!.companyHasOpen === false) {
          markCompanyOpenDecisionsEmpty(cacheDb, companyId, cacheToken);
        }
        return { openDecisions: [], bundleRows: [] as Array<{ id: string; title: string }> };
      }
      openDecisions = presenceRows
        .filter((row): row is typeof row & { id: string } => Boolean(row.id))
        .map(({ companyHasOpen: _companyHasOpen, ...decision }) => decision);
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
