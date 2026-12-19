import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, companies, issues } from "@paperclipai/db";
import {
  AUTOMATION_CONVERSATION_ORIGIN_KIND,
  ONBOARDING_FIRST_TASK_ORIGIN_KIND,
  RESPONSIBILITY_AUTOMATION_EXCLUDED_ORIGIN_KINDS,
  RESPONSIBILITY_BAR_ORIGIN_KIND,
  RESPONSIBILITY_DASHBOARD_ORIGIN_KIND,
  RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND,
} from "@paperclipai/shared";
import { beforeEach, expect, it } from "vitest";
import { instanceSettingsService } from "../services/instance-settings.js";
import { REPEATABLE_LINEAGE_RULES, routineSuggestionService } from "../services/routine-suggestions.js";
import { captureClientQueries, explainGenericPlan, type CapturedQuery } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

const WEEKLY_OFFER = {
  title: "Weekly summary",
  instructions: "Summarize weekly changes.",
  cadence: { frequency: "weekly" as const, dayOfWeek: "monday" as const, time: "09:00" },
};

function countLineageQueries(queries: CapturedQuery[]) {
  return queries.filter(
    (entry) =>
      /with\s+recursive\s+lineage/i.test(entry.query) ||
      (/select\s+"origin_kind",\s*"parent_id"\s+from\s+"issues"/i.test(entry.query)),
  ).length;
}

describeEmbeddedPostgres("routine suggestions recursive lineage performance and parity", () => {
  const ctx = useEmbeddedPostgres("routine-suggestions-lineage-perf-");

  beforeEach(async () => {
    await instanceSettingsService(ctx.db).updateExperimental({ enableResponsibilities: true });
  });

  async function seedCompanyAndAgent() {
    const [company] = await ctx.db
      .insert(companies)
      .values({ name: "Lineage Co", issuePrefix: `L${randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 6).toUpperCase()}` })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId: company!.id, name: "Runner", role: "general", status: "idle", adapterType: "codex_local", adapterConfig: { model: "gpt-5.4" } })
      .returning();
    return { company: company!, agent: agent! };
  }

  async function addIssue(companyId: string, agentId: string, opts: { originKind?: string; parentId?: string | null } = {}) {
    const [issue] = await ctx.db
      .insert(issues)
      .values({
        companyId, title: "Task", status: "done", priority: "medium", assigneeAgentId: agentId,
        originKind: opts.originKind ?? "manual", parentId: opts.parentId ?? null,
      })
      .returning();
    return issue!;
  }

  it("uses 0 ancestor queries for root tasks or immediate first-rule matches, and 1 recursive CTE for deep hierarchies", async () => {
    const { company, agent } = await seedCompanyAndAgent();
    const svc = routineSuggestionService(ctx.db);

    const root = await addIssue(company.id, agent.id);
    const rootAuto = await captureClientQueries(ctx.db, () =>
      svc.assertCanBeAutomated({ id: root.id, companyId: company.id }),
    );
    expect(countLineageQueries(rootAuto.queries)).toBe(0);
    expect(rootAuto.queries).toHaveLength(2);

    const rootOffer = await captureClientQueries(ctx.db, () =>
      svc.offer({ id: root.id, companyId: company.id }, WEEKLY_OFFER, { agentId: agent.id, runId: null }),
    );
    expect(countLineageQueries(rootOffer.queries)).toBe(0);

    const routineChild = await addIssue(company.id, agent.id, {
      originKind: "routine_execution",
      parentId: root.id,
    });
    const immediateAuto = await captureClientQueries(ctx.db, async () => {
      await expect(svc.assertCanBeAutomated({ id: routineChild.id, companyId: company.id })).rejects.toMatchObject({
        status: 422,
        message: "This task already comes from a routine",
        details: { code: "routine_suggestion_routine_task" },
      });
    });
    expect(countLineageQueries(immediateAuto.queries)).toBe(0);
    expect(immediateAuto.queries).toHaveLength(2);

    const p1 = await addIssue(company.id, agent.id);
    const p2 = await addIssue(company.id, agent.id, { parentId: p1.id });
    const p3 = await addIssue(company.id, agent.id, { parentId: p2.id });
    const leaf = await addIssue(company.id, agent.id, { parentId: p3.id });

    const deepAuto = await captureClientQueries(ctx.db, () =>
      svc.assertCanBeAutomated({ id: leaf.id, companyId: company.id }),
    );
    expect(countLineageQueries(deepAuto.queries)).toBe(1);
    expect(deepAuto.queries).toHaveLength(3);
    const cteQuery = deepAuto.queries.find((entry) => /with\s+recursive\s+lineage/i.test(entry.query))!;
    expect(cteQuery.query).not.toMatch(/i\.id::text/i);
    const planNodes = await explainGenericPlan(ctx.db, cteQuery, { disableSeqScan: true });
    const issueScans = planNodes.filter((node) => node.relation === "issues");
    expect(issueScans.length).toBeGreaterThanOrEqual(2);
    expect(
      issueScans.every(
        (node) => node.type === "Index Scan" || node.type === "Bitmap Index Scan" || node.type === "Bitmap Heap Scan",
      ),
    ).toBe(true);
    expect(
      planNodes.some(
        (node) =>
          (node.type === "Index Scan" || node.type === "Bitmap Index Scan") &&
          (node.index === "issues_company_id_uq" || node.index === "issues_pkey"),
      ),
    ).toBe(true);
    expect(planNodes.some((node) => node.type === "Seq Scan")).toBe(false);

    const batchRes = await captureClientQueries(ctx.db, () =>
      svc.unrepeatableIssueIds(company.id, [p1.id, p2.id, p3.id, leaf.id]),
    );
    expect(batchRes.queries).toHaveLength(1);
    const batchQuery = batchRes.queries[0]!;
    expect(batchQuery.params.some((param) => Array.isArray(param) && param.length === 4)).toBe(true);
    const batchPlan = await explainGenericPlan(ctx.db, batchQuery, { disableSeqScan: true });
    expect(batchPlan.some((node) => node.type === "Seq Scan")).toBe(false);

    const [otherAgent] = await ctx.db
      .insert(agents)
      .values({ companyId: company.id, name: "Other", role: "general", status: "idle", adapterType: "codex_local", adapterConfig: {} })
      .returning();
    const deepOfferForbidden = await captureClientQueries(ctx.db, async () => {
      await expect(
        svc.offer({ id: leaf.id, companyId: company.id }, WEEKLY_OFFER, { agentId: otherAgent!.id, runId: null }),
      ).rejects.toMatchObject({ status: 403, message: "Only the agent assigned to the task can offer a routine for it" });
    });
    expect(countLineageQueries(deepOfferForbidden.queries)).toBe(1);
  });

  it("handles parent cycles safely and scopes lineage traversal to the issue company", async () => {
    const { company, agent } = await seedCompanyAndAgent();
    const { company: otherCompany, agent: otherAgent } = await seedCompanyAndAgent();
    const svc = routineSuggestionService(ctx.db);

    const selfCycle = await addIssue(company.id, agent.id);
    await ctx.db.update(issues).set({ parentId: selfCycle.id }).where(eq(issues.id, selfCycle.id));
    const selfRes = await captureClientQueries(ctx.db, () =>
      svc.assertCanBeAutomated({ id: selfCycle.id, companyId: company.id }),
    );
    expect(countLineageQueries(selfRes.queries)).toBe(0);

    const a = await addIssue(company.id, agent.id);
    const b = await addIssue(company.id, agent.id, {
      originKind: RESPONSIBILITY_BAR_ORIGIN_KIND,
      parentId: a.id,
    });
    await ctx.db.update(issues).set({ parentId: b.id }).where(eq(issues.id, a.id));
    const cycleRes = await captureClientQueries(ctx.db, async () => {
      await expect(svc.assertCanBeAutomated({ id: a.id, companyId: company.id })).rejects.toMatchObject({
        status: 422,
        message: "A bar conversation cannot become a routine",
        details: { code: "routine_from_task_bar_conversation" },
      });
    });
    expect(countLineageQueries(cycleRes.queries)).toBe(1);
    expect(await svc.unrepeatableIssueIds(company.id, [a.id, selfCycle.id])).toEqual(new Set([a.id]));

    const foreignRoutine = await addIssue(otherCompany.id, otherAgent.id, { originKind: "routine_execution" });
    const crossCompanyChild = await addIssue(company.id, agent.id, { parentId: foreignRoutine.id });
    const crossRes = await captureClientQueries(ctx.db, () =>
      svc.assertCanBeAutomated({ id: crossCompanyChild.id, companyId: company.id }),
    );
    expect(countLineageQueries(crossRes.queries)).toBe(1);
    expect(await svc.unrepeatableIssueIds(company.id, ["not-a-uuid"])).toEqual(new Set());

    const chainIds = Array.from({ length: 65 }, () => randomUUID());
    await ctx.db.insert(issues).values(
      chainIds.map((id, idx) => ({
        id, companyId: company.id, title: `Hop ${idx}`, status: "done", priority: "medium",
        assigneeAgentId: agent.id, originKind: idx === 0 ? "routine_execution" : "manual", parentId: idx === 0 ? null : chainIds[idx - 1]!,
      })),
    );
    const depth64LeafId = chainIds[64]!;
    expect(await svc.unrepeatableIssueIds(company.id, [depth64LeafId])).toEqual(new Set([depth64LeafId]));
    await expect(svc.assertCanBeAutomated({ id: depth64LeafId, companyId: company.id })).rejects.toMatchObject({
      status: 422, message: "This task already comes from a routine", details: { code: "routine_suggestion_routine_task" },
    });
  });

  it("preserves exact 422 error messages and precedence across all disallowed lineage rules", async () => {
    expect(REPEATABLE_LINEAGE_RULES.map((rule) => rule.originKind)).toEqual([
      ...RESPONSIBILITY_AUTOMATION_EXCLUDED_ORIGIN_KINDS,
    ]);
    const { company, agent } = await seedCompanyAndAgent();
    const svc = routineSuggestionService(ctx.db);

    const repeatableCases = [
      ["routine_execution", "This task already comes from a routine", "routine_suggestion_routine_task"],
      [ONBOARDING_FIRST_TASK_ORIGIN_KIND, "The onboarding task cannot become a routine", "routine_suggestion_onboarding_task"],
      [RESPONSIBILITY_BAR_ORIGIN_KIND, "A bar conversation cannot become a routine", "routine_from_task_bar_conversation"],
      [AUTOMATION_CONVERSATION_ORIGIN_KIND, "An automation conversation cannot itself be automated", "routine_from_task_automation_conversation"],
      [RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND, "A request for a status update cannot become a routine", "routine_from_task_status_update"],
      [RESPONSIBILITY_DASHBOARD_ORIGIN_KIND, "A dashboard conversation cannot become a routine", "routine_from_task_dashboard_conversation"],
    ] as const;

    const ancestors = new Map<string, { id: string }>();
    for (const [originKind, message, code] of repeatableCases) {
      const ancestor = await addIssue(company.id, agent.id, { originKind });
      ancestors.set(originKind, ancestor);
      const child = await addIssue(company.id, agent.id, { parentId: ancestor.id });
      await expect(svc.assertCanBeAutomated({ id: child.id, companyId: company.id })).rejects.toMatchObject({
        status: 422,
        message,
        details: { code },
      });
    }

    const routineRoot = await addIssue(company.id, agent.id, { originKind: "routine_execution" });
    const barMid = await addIssue(company.id, agent.id, { originKind: RESPONSIBILITY_BAR_ORIGIN_KIND, parentId: routineRoot.id });
    const dashboardLeaf = await addIssue(company.id, agent.id, { originKind: RESPONSIBILITY_DASHBOARD_ORIGIN_KIND, parentId: barMid.id });
    await expect(svc.assertCanBeAutomated({ id: dashboardLeaf.id, companyId: company.id })).rejects.toMatchObject({
      status: 422,
      message: "This task already comes from a routine",
      details: { code: "routine_suggestion_routine_task" },
    });

    const offerCases = [
      ["routine_execution", "This task already comes from a routine", "routine_suggestion_routine_task"],
      [ONBOARDING_FIRST_TASK_ORIGIN_KIND, "Routines are not offered for the onboarding task", "routine_suggestion_onboarding_task"],
      [RESPONSIBILITY_STATUS_UPDATE_ORIGIN_KIND, "Routines are not offered for a status update request", "routine_suggestion_status_update"],
      [RESPONSIBILITY_DASHBOARD_ORIGIN_KIND, "Routines are not offered for a dashboard conversation", "routine_suggestion_dashboard_conversation"],
    ] as const;

    for (const [originKind, message, code] of offerCases) {
      const ancestor = ancestors.get(originKind) ?? (await addIssue(company.id, agent.id, { originKind }));
      const child = await addIssue(company.id, agent.id, { parentId: ancestor.id });
      await expect(
        svc.offer({ id: child.id, companyId: company.id }, WEEKLY_OFFER, { agentId: agent.id, runId: null }),
      ).rejects.toMatchObject({
        status: 422,
        message,
        details: { code },
      });
    }

    const onboardingAncestor = ancestors.get(ONBOARDING_FIRST_TASK_ORIGIN_KIND)!;
    const dashboardChild = await addIssue(company.id, agent.id, { originKind: RESPONSIBILITY_DASHBOARD_ORIGIN_KIND, parentId: onboardingAncestor.id });
    await expect(
      svc.offer({ id: dashboardChild.id, companyId: company.id }, WEEKLY_OFFER, { agentId: agent.id, runId: null }),
    ).rejects.toMatchObject({ status: 422, message: "Routines are not offered for the onboarding task", details: { code: "routine_suggestion_onboarding_task" } });
  });
});
