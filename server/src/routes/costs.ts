import { importProviderDailyCosts } from "../services/provider-billing-import.js";
import { subscriptionPriceSchema, mergeSubscriptionsSchema } from "@paperclipai/shared";
import { subscriptionService } from "../services/subscriptions.js";
import { subscriptionCostReport } from "../services/subscription-report.js";
import {
  clearSubscriptionRefreshCooldown,
  isCompanySubscriptionRefreshCoolingDown,
  refreshCompanySubscriptions,
} from "../services/subscription-refresh.js";
import { canManageAiConnections } from "./ai-connections.js";
import { importProviderCostsSchema } from "@paperclipai/shared";
import { accountingIntegrityService } from "../services/accounting-integrity.js";
import { costDataQualityReport } from "../services/cost-data-quality.js";
import { billingReconciliationService } from "../services/billing-reconciliation.js";
import { adjustCostSchema, importBillingInvoiceSchema, repairAccountingSchema, retryAccountingSchema, settleRunAccountingSchema } from "@paperclipai/shared";
import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  createCostEventSchema,
  createFinanceEventSchema,
  normalizeIssueIdentifier,
  resolveBudgetIncidentSchema,
  updateBudgetSchema,
  upsertBudgetPolicySchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { budgetService, costService, financeService, companyService, agentService, issueService, heartbeatService, accessService } from "../services/index.js";
import { describeAgentUnpricedUsage } from "../services/budgets.js";
import { tryEmptyBudgetOverviewFastPath } from "../services/budget-overview-fast-path.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
import { fetchCompanyQuotaWindows } from "../services/quota-windows.js";
import { createIssueCostSummaryReadTiming } from "../services/issue-cost-summary-timing.js";
import { attentionHandledDetails, attentionHandledFor } from "../services/attention-receipts.js";
import { badRequest, forbidden } from "../errors.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

const reportDateSchema = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);

export function parseCostDateRange(query: Record<string, unknown>) {
  if (query.period !== undefined && query.period !== "all" && query.period !== "month") throw badRequest("invalid 'period'");
  if (query.period === "all") {
    if (query.from !== undefined || query.to !== undefined) throw badRequest("all-time period cannot have date bounds");
    return { allTime: true };
  }
  if (query.from !== undefined && !reportDateSchema.safeParse(query.from).success) throw badRequest("invalid 'from' date");
  if (query.to !== undefined && !reportDateSchema.safeParse(query.to).success) throw badRequest("invalid 'to' date");
  const fromRaw = query.from as string | undefined;
  const toRaw = query.to as string | undefined;
  const from = fromRaw ? new Date(fromRaw) : undefined;
  const to = toRaw ? new Date(toRaw) : undefined;
  if (from && isNaN(from.getTime())) throw badRequest("invalid 'from' date");
  if (to && isNaN(to.getTime())) throw badRequest("invalid 'to' date");
  if (from && to && from > to) throw badRequest("from must not be after to");
  return (from || to) ? { from, to } : undefined;
}

export function parseCostLimit(query: Record<string, unknown>) {
  const raw = query.limit;
  if (raw == null || raw === "") return 100;
  const limit = typeof raw === "number" || typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isInteger(limit) || limit <= 0 || limit > 500) {
    throw badRequest("invalid 'limit' value");
  }
  return limit;
}

const budgetOverviewScopeTypeSchema = z.enum(["company", "agent", "project", "team"]);
const budgetOverviewScopeIdSchema = z.string().uuid();

function parseBudgetOverviewScope(query: Record<string, unknown>) {
  if (query.scopeType === undefined && query.scopeId === undefined) return undefined;
  const parsedType = budgetOverviewScopeTypeSchema.safeParse(query.scopeType);
  const parsedId = budgetOverviewScopeIdSchema.safeParse(query.scopeId);
  if (!parsedType.success || !parsedId.success) {
    throw badRequest("invalid budget overview scope filter");
  }
  return { scopeType: parsedType.data, scopeId: parsedId.data };
}

export function costRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const budgetHooks = {
    cancelWorkForScope: heartbeat.cancelBudgetScopeWork,
  };
  const costs = costService(db, budgetHooks);
  const finance = financeService(db);
  const budgets = budgetService(db, budgetHooks);
  const companies = companyService(db);
  const agents = agentService(db);
  const issues = issueService(db);
  const access = accessService(db);

  const costReadInFlight = new Map<string, Promise<unknown>>();

  function costReadActorKey(req: Parameters<typeof assertCompanyAccess>[0]) {
    if (req.actor.type === "agent") {
      return `agent:${req.actor.agentId ?? "unknown"}`;
    }
    return `board:${getActorInfo(req).actorId}`;
  }

  function costReadRangeKey(range: ReturnType<typeof parseCostDateRange>) {
    if (!range) return "default";
    if ("allTime" in range && range.allTime) return "all";
    return `${range.from?.toISOString() ?? ""}:${range.to?.toISOString() ?? ""}`;
  }

  function coalesceCostRead<T>(
    endpoint: "by-provider" | "by-biller" | "subscriptions",
    companyId: string,
    req: Parameters<typeof assertCompanyAccess>[0],
    range: ReturnType<typeof parseCostDateRange>,
    load: () => Promise<T>,
    variant = "",
  ): Promise<T> {
    const key = `${endpoint}\0${companyId}\0${costReadActorKey(req)}\0${costReadRangeKey(range)}\0${variant}`;
    const existing = costReadInFlight.get(key);
    if (existing) return existing as Promise<T>;
    const pending = load().finally(() => {
      if (costReadInFlight.get(key) === pending) {
        costReadInFlight.delete(key);
      }
    });
    costReadInFlight.set(key, pending);
    return pending;
  }

  function costReaderActor(req: Parameters<typeof assertCompanyAccess>[0], companyId: string) {
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    return { userId: getActorInfo(req).actorId,
      readOnly: req.actor.memberships?.some(member => member.companyId === companyId && member.membershipRole === "viewer") ?? false };
  }

  async function subscriptionActor(req: Parameters<typeof assertCompanyAccess>[0], companyId: string) {
    return { ...costReaderActor(req, companyId), canManage: await canManageAiConnections(db, req, companyId) };
  }

  /** An estimate changes recorded spend without a provider receipt. Only a
   * company owner may approve one. */
  function isCompanyOwner(req: Parameters<typeof assertCompanyAccess>[0], companyId: string) {
    const membership = req.actor.memberships?.find(item => item.companyId === companyId);
    return req.actor.source === "local_implicit" || req.actor.isInstanceAdmin === true
      || (membership?.status === "active" && membership.membershipRole === "owner");
  }
  function settlementRunId(req: Parameters<typeof assertCompanyAccess>[0], companyId: string, readOnly: boolean) {
    if (readOnly || !isCompanyOwner(req, companyId)) throw forbidden("Only a company owner can settle a run's cost with an estimate.");
    const runId = z.string().uuid().safeParse(req.params.runId);
    if (!runId.success) throw badRequest("Invalid run ID");
    return runId.data;
  }
  const settlementService = () =>
    accountingIntegrityService(db, budgetHooks, heartbeat.recoverLegacyAccountingReceipt, heartbeat.isRunExecutionLive);

  router.get("/companies/:companyId/costs/data-quality", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = costReaderActor(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    res.json({ ...await costDataQualityReport(db, companyId, !actor.readOnly, parseCostDateRange(req.query)),
      canSettle: !actor.readOnly && isCompanyOwner(req, companyId) });
  });
  router.get("/companies/:companyId/costs/runs/:runId/settlement", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = costReaderActor(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    res.json(await settlementService().settlementPreview(companyId, settlementRunId(req, companyId, actor.readOnly)));
  });
  router.post("/companies/:companyId/costs/runs/:runId/settlement", validate(settleRunAccountingSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = costReaderActor(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    res.json(await settlementService().settle(companyId, settlementRunId(req, companyId, actor.readOnly), req.body, actor.userId));
  });
  router.post("/companies/:companyId/costs/retry-accounting", validate(retryAccountingSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = costReaderActor(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    if (actor.readOnly) throw forbidden("Viewers cannot retry cost recording");
    res.json(await accountingIntegrityService(db, budgetHooks, heartbeat.recoverLegacyAccountingReceipt).retry(companyId, req.body.runId, actor.userId));
  });

  router.get("/companies/:companyId/costs/subscriptions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const reader = costReaderActor(req, companyId);
    const [canManage, allowed] = await Promise.all([
      canManageAiConnections(db, req, companyId),
      assertCompanyCostReadAllowed(req, res, companyId),
    ]);
    if (!allowed) return;
    const range = parseCostDateRange(req.query);
    res.json(await coalesceCostRead(
      "subscriptions",
      companyId,
      req,
      range,
      () => subscriptionCostReport(db, companyId, { ...reader, canManage }, range),
      `${canManage ? "1" : "0"}:${reader.readOnly ? "1" : "0"}`,
    ));
  });
  router.post("/companies/:companyId/costs/subscriptions/refresh", async (req, res) => {
    const companyId = req.params.companyId as string;
    const reader = costReaderActor(req, companyId);
    const [canManage, allowed] = await Promise.all([
      canManageAiConnections(db, req, companyId),
      assertCompanyCostReadAllowed(req, res, companyId),
    ]);
    if (!allowed) return;
    const actor = { ...reader, canManage };
    if (actor.readOnly) throw forbidden("Viewers cannot refresh subscription accounts");
    const force = req.body?.force === true || req.body?.manual === true;
    if (!force && isCompanySubscriptionRefreshCoolingDown(db, companyId, actor.userId)) {
      res.status(202).json({ status: "skipped" });
      return;
    }
    void (force
      ? refreshCompanySubscriptions(db, companyId, actor.userId, { force: true })
      : refreshCompanySubscriptions(db, companyId, actor.userId));
    res.status(202).json({ status: "accepted" });
  });
  router.patch("/companies/:companyId/costs/subscriptions/:subscriptionId", validate(subscriptionPriceSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = await subscriptionActor(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const id = z.string().uuid().safeParse(req.params.subscriptionId);
    if (!id.success) throw badRequest("Invalid subscription ID");
    const updated = await subscriptionService(db).updatePrice(companyId, id.data, req.body, actor);
    clearSubscriptionRefreshCooldown(db, companyId);
    res.json(updated);
  });
  router.post("/companies/:companyId/costs/subscriptions/:subscriptionId/link", validate(mergeSubscriptionsSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = await subscriptionActor(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const id = z.string().uuid().safeParse(req.params.subscriptionId);
    if (!id.success) throw badRequest("Invalid subscription ID");
    const merged = await subscriptionService(db).merge(companyId, id.data, req.body.targetId, req.body.expectedRevision, req.body.targetRevision, actor);
    clearSubscriptionRefreshCooldown(db, companyId);
    res.json(merged);
  });

  async function resolveIssueByRef(rawId: string) {
    const identifier = normalizeIssueIdentifier(rawId);
    if (identifier) {
      return issues.getByIdentifier(identifier);
    }
    return issues.getById(rawId);
  }

  async function assertCompanyCostReadAllowed(req: Parameters<typeof assertCompanyAccess>[0], res: any, companyId: string) {
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (decision.allowed) return true;
    res.status(403).json({ error: "Costs are outside this actor's authorization boundary" });
    return false;
  }

  async function assertIssueCostReadAllowed(req: Parameters<typeof assertCompanyAccess>[0], res: any, issue: {
    id: string;
    companyId: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    status: string;
  }) {
    const decision = await access.decide({
      actor: req.actor,
      action: "issue:read",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        status: issue.status,
      },
    });
    if (decision.allowed) return true;
    res.status(403).json({ error: "Issue costs are outside this actor's authorization boundary" });
    return false;
  }

  router.post("/companies/:companyId/cost-events", validate(createCostEventSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    if (req.actor.type === "agent" && req.actor.agentId !== req.body.agentId) {
      res.status(403).json({ error: "Agent can only report its own costs" });
      return;
    }

    const actor = getActorInfo(req);
    const event = await costs.createEvent(companyId, {
      ...req.body,
      occurredAt: new Date(req.body.occurredAt),
    }, { actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId });

    res.status(201).json(event);
  });

  router.post("/companies/:companyId/finance-events", validate(createFinanceEventSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);

    const actor = getActorInfo(req);
    const event = await finance.createEvent(companyId, {
      ...req.body,
      occurredAt: new Date(req.body.occurredAt),
    }, { actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId });

    res.status(201).json(event);
  });

  router.get("/companies/:companyId/costs/summary", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const summary = await costs.summary(companyId, range);
    res.json(summary);
  });

  router.get("/issues/:id/cost-summary", async (req, res) => {
    const rawId = req.params.id as string;
    const excludeRoot = req.query.excludeRoot === "true" || req.query.excludeRoot === "1";
    const timing = createIssueCostSummaryReadTiming({
      "cost_summary.exclude_root": excludeRoot,
    });
    await timing.run(async () => {
      const issue = await timing.time("lookup", () =>
        getAccessibleResource(req, res, resolveIssueByRef(rawId), "Issue not found"),
      );
      if (!issue) return;
      const allowed = await timing.time("access", () => assertIssueCostReadAllowed(req, res, issue));
      if (!allowed) return;
      const summary = await costs.issueTreeSummary(issue.companyId, issue.id, { excludeRoot });
      timing.setAttributes({
        "cost_summary.issue_count": summary.issueCount,
        "cost_summary.run_count": summary.runCount,
      });
      res.append("Server-Timing", timing.header());
      res.json(summary);
    });
  });

  router.get("/companies/:companyId/costs/by-user", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    res.json(await costs.byUser(companyId, range));
  });

  router.get("/companies/:companyId/costs/by-agent", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await costs.byAgent(companyId, range);
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/by-agent-model", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await costs.byAgentModel(companyId, range);
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/by-provider", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await coalesceCostRead("by-provider", companyId, req, range, () => costs.byProvider(companyId, range));
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/by-biller", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await coalesceCostRead("by-biller", companyId, req, range, () => costs.byBiller(companyId, range));
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/finance-summary", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const summary = await finance.summary(companyId, range);
    res.json(summary);
  });

  router.get("/companies/:companyId/costs/finance-by-biller", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await finance.byBiller(companyId, range);
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/finance-by-kind", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await finance.byKind(companyId, range);
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/finance-events", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const limit = parseCostLimit(req.query);
    const rows = await finance.list(companyId, range, limit);
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/window-spend", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const rows = await costs.windowSpend(companyId);
    res.json(rows);
  });

  router.get("/companies/:companyId/costs/quota-windows", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    // validate companyId resolves to a real company so the "__none__" sentinel
    // and any forged ids are rejected before we touch provider credentials
    const company = await companies.getById(companyId);
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    const results = await fetchCompanyQuotaWindows(db, companyId, getActorInfo(req).actorId);
    res.json(results);
  });

  router.get("/companies/:companyId/budgets/overview", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const scope = parseBudgetOverviewScope(req.query);
    const overview =
      (await tryEmptyBudgetOverviewFastPath(db, companyId, scope)) ??
      (await budgets.overview(companyId, scope));
    res.json(overview);
  });

  router.get("/companies/:companyId/budgets/agents/:agentId/unpriced-usage", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const agent = await getAccessibleResource(req, res, agents.getById(req.params.agentId as string), "Agent not found");
    if (!agent) return;
    if (agent.companyId !== companyId) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    res.json(await describeAgentUnpricedUsage(db, companyId, agent.id));
  });

  router.post(
    "/companies/:companyId/budgets/policies",
    validate(upsertBudgetPolicySchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const summary = await budgets.upsertPolicy(companyId, req.body, req.actor.userId ?? "board");
      res.json(summary);
    },
  );

  router.post(
    "/companies/:companyId/budget-incidents/:incidentId/resolve",
    validate(resolveBudgetIncidentSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      const incidentId = req.params.incidentId as string;
      assertCompanyAccess(req, companyId);
      const actorUserId = req.actor.userId ?? "board";
      // A hard stop is the budget owner's card. When someone else raises or
      // keeps the limit, read that before the incident closes, so the owner
      // gets "Kept paused by @x" or "Limit raised by @x", the verbs of the
      // card's buttons and of Decision history (PAP-749 plan §6; PAP-767).
      const handledFor = await attentionHandledFor(
        db, companyId, { sourceKind: "budget_alert", sourceId: incidentId }, req.actor.userId,
      );
      const incident = await budgets.resolveIncident(companyId, incidentId, req.body, actorUserId, req.actor.source ?? null, {
        activityDetails: attentionHandledDetails(handledFor, req.body.action === "keep_paused" ? "kept_paused" : "limit_raised"),
      });
      res.json(incident);
    },
  );

  router.get("/companies/:companyId/costs/by-project", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertCompanyCostReadAllowed(req, res, companyId))) return;
    const range = parseCostDateRange(req.query);
    const rows = await costs.byProject(companyId, range);
    res.json(rows);
  });

  router.patch("/companies/:companyId/budgets", validate(updateBudgetSchema), async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    await budgets.upsertPolicy(
      companyId,
      {
        scopeType: "company",
        scopeId: companyId,
        amount: req.body.budgetMonthlyCents,
        isActive: req.body.budgetMonthlyCents > 0,
        windowKind: "calendar_month_utc",
      },
      req.actor.userId ?? "board",
    );

    res.json(await companies.getById(companyId));
  });

  router.patch("/agents/:agentId/budgets", validate(updateBudgetSchema), async (req, res) => {
    const agentId = req.params.agentId as string;
    const agent = await getAccessibleResource(req, res, agents.getById(agentId), "Agent not found");
    if (!agent) return;

    assertBoard(req);

    await budgets.upsertPolicy(
      agent.companyId,
      {
        scopeType: "agent",
        scopeId: agent.id,
        amount: req.body.budgetMonthlyCents,
        isActive: req.body.budgetMonthlyCents > 0,
        windowKind: "calendar_month_utc",
      },
      req.actor.type === "board" ? req.actor.userId ?? "board" : null,
    );

    res.json(await agents.getById(agentId));
  });

  const integrity = accountingIntegrityService(db, budgetHooks, heartbeat.recoverLegacyAccountingReceipt);
  const billing = billingReconciliationService(db, budgetHooks);
  // Operational accounting evidence and repairs are board-only. These payloads
  // can contain company-wide billing identifiers even for an agent's own run.
  router.use("/companies/:companyId/accounting", (req, _res, next) => {
    assertCompanyAccess(req, req.params.companyId as string); assertBoard(req); next();
  });
  router.post("/companies/:companyId/accounting/provider-costs/import", (req, _res, next) => {
    // Unlike ledger inspection, this operation discloses a stored credential
    // to a provider. Ordinary company membership does not authorize that use.
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const membership = req.actor.memberships?.find((item) => item.companyId === companyId);
    if (req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin
      && !(membership?.status === "active" && ["owner", "admin"].includes(String(membership.membershipRole)))) {
      throw forbidden("Company admin access required to import provider billing.");
    }
    next();
  }, validate(importProviderCostsSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const result = await importProviderDailyCosts(db, companyId, req.body, getActorInfo(req).actorId);
    res.json(result);
  });

  router.get("/companies/:companyId/accounting/health", async (req, res) => res.json(await integrity.health(req.params.companyId as string)));
  router.get("/companies/:companyId/accounting/inspect", async (req, res) => res.json(await integrity.inspect(req.params.companyId as string)));
  router.post("/companies/:companyId/accounting/repair", validate(repairAccountingSchema), async (req, res) =>
    res.json(await integrity.repair(req.params.companyId as string, req.body.fingerprint, req.body.reason, getActorInfo(req).actorId)));
  router.post("/companies/:companyId/accounting/retry", validate(retryAccountingSchema), async (req, res) =>
    res.json(await integrity.retry(req.params.companyId as string, req.body.runId, getActorInfo(req).actorId)));
  router.get("/companies/:companyId/accounting/invoices", async (req, res) => res.json(await billing.list(req.params.companyId as string)));
  router.post("/companies/:companyId/accounting/invoices", validate(importBillingInvoiceSchema), async (req, res) =>
    res.status(201).json(await billing.importInvoice(req.params.companyId as string, req.body, getActorInfo(req).actorId)));
  router.get("/companies/:companyId/accounting/invoices/:invoiceId", async (req, res) =>
    res.json(await billing.reconcile(req.params.companyId as string, req.params.invoiceId as string)));
  router.get("/companies/:companyId/accounting/events/:eventId/adjustments", async (req, res) =>
    res.json(await billing.adjustments(req.params.companyId as string, req.params.eventId as string)));
  router.post("/companies/:companyId/accounting/events/:eventId/adjustments", validate(adjustCostSchema), async (req, res) =>
    res.status(201).json(await billing.adjust(req.params.companyId as string, req.params.eventId as string, req.body, getActorInfo(req).actorId)));

  return router;
}
