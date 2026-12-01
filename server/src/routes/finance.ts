import { Router, type Request } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { CREDIT_BUREAUS, FINANCE_PROVIDERS, MERCURY_KINDS } from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { agentMayReadFinance } from "../services/finance-access.js";
import { financeService, MAX_TRANSACTION_PAGE, type FinanceDeps } from "../services/finance-sources/service.js";
import { assertBoard, assertCompanyAccess, assertInstanceAdmin } from "./authz.js";

/**
 * Finance: read-only balances, transactions and credit scores.
 *
 * Board routes connect a source (paste a SimpleFIN Setup Token or a Mercury
 * read-only token, or link Mercury to a token kept in Infisical), sync, and
 * disconnect. Disconnecting forgets the
 * credential and the synced data in Paperclip only; it changes nothing at
 * any institution.
 *
 * Read routes (accounts, transactions, credit-scores) are for the board and
 * for agents the board granted Finance (permissions.canReadFinance).
 *
 * There is deliberately no route that pays, transfers, moves money or
 * changes anything at an institution, and the provider clients have no such
 * call. finance-routes.test.ts pins the route list.
 */
export function financeRoutes(db: Db, deps: FinanceDeps = {}) {
  const router = Router();
  const svc = financeService(db, deps);

  function boardUser(req: Request) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const userId = req.actor.userId;
    if (!userId) throw forbidden("Board user context required");
    return { companyId, userId };
  }

  /** The board, or an agent of this company with Finance switched on. */
  async function financeReader(req: Request) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type === "agent") {
      const agentId = req.actor.agentId;
      const [agent] = agentId
        ? await db.select({ permissions: agents.permissions }).from(agents)
          .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
        : [];
      if (!agent || !agentMayReadFinance(agent.permissions)) {
        throw forbidden("This agent hasn't been granted Finance. The board can switch it on in the agent's Permissions.");
      }
      return companyId;
    }
    assertBoard(req);
    return companyId;
  }

  router.get("/companies/:companyId/finance/connections", async (req, res) => {
    const { companyId } = boardUser(req);
    res.setHeader("Cache-Control", "no-store");
    res.json({ connections: await svc.listConnections(companyId), readOnly: true });
  });

  const simplefinSchema = z.object({ setupToken: z.string().trim().min(10).max(4000) }).strict();

  // Connecting reads a person's bank data with credentials stored on this
  // machine, so only the instance admin (the machine's owner) may do it.
  router.put("/companies/:companyId/finance/simplefin", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    assertInstanceAdmin(req);
    const parsed = simplefinSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Paste the SimpleFIN Setup Token");
    const connection = await svc.connectSimplefin({ companyId, userId, setupToken: parsed.data.setupToken })
      .catch(error => { throw badRequestFrom(error); });
    res.setHeader("Cache-Control", "no-store");
    res.json({ connection });
  });

  const mercuryKind = z.enum(MERCURY_KINDS).optional();
  const mercurySchema = z.object({ apiKey: z.string().trim().min(10).max(500), which: mercuryKind }).strict();

  router.put("/companies/:companyId/finance/mercury", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    assertInstanceAdmin(req);
    const parsed = mercurySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Paste the Mercury read-only API token");
    const connection = await svc.connectMercury({ companyId, userId, apiKey: parsed.data.apiKey, kind: parsed.data.which })
      .catch(error => { throw badRequestFrom(error); });
    res.setHeader("Cache-Control", "no-store");
    res.json({ connection });
  });

  // Names of Infisical secrets to link Mercury to. Names and paths only.
  router.get("/companies/:companyId/finance/mercury/infisical", async (req, res) => {
    boardUser(req);
    assertInstanceAdmin(req);
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : undefined;
    const options = await svc.listInfisicalSecrets(q || undefined).catch(error => { throw badRequestFrom(error); });
    res.setHeader("Cache-Control", "no-store");
    res.json(options);
  });

  const mercuryInfisicalSchema = z.object({ externalRef: z.string().trim().min(12).max(1000), which: mercuryKind }).strict();

  // Links Mercury to a token kept in Infisical: Paperclip stores the reference, not the value.
  router.put("/companies/:companyId/finance/mercury/infisical", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    assertInstanceAdmin(req);
    const parsed = mercuryInfisicalSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Pick the Mercury token in Infisical");
    const connection = await svc.linkMercuryFromInfisical({ companyId, userId, externalRef: parsed.data.externalRef, kind: parsed.data.which })
      .catch(error => { throw badRequestFrom(error); });
    res.setHeader("Cache-Control", "no-store");
    res.json({ connection });
  });

  const providerParam = z.enum(FINANCE_PROVIDERS);

  router.delete("/companies/:companyId/finance/:provider", async (req, res) => {
    const { companyId } = boardUser(req);
    assertInstanceAdmin(req);
    const provider = providerParam.safeParse(req.params.provider);
    if (!provider.success) throw badRequest(`provider must be one of ${FINANCE_PROVIDERS.join(", ")}`);
    res.json({ connections: await svc.disconnect(companyId, provider.data) });
  });

  const syncSchema = z.object({ provider: providerParam.optional() }).strict();

  router.post("/companies/:companyId/finance/sync", async (req, res) => {
    const { companyId } = boardUser(req);
    const parsed = syncSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest(`provider must be one of ${FINANCE_PROVIDERS.join(", ")}`);
    res.json({ connections: await svc.syncNow(companyId, parsed.data.provider) });
  });

  router.get("/companies/:companyId/finance/accounts", async (req, res) => {
    const companyId = await financeReader(req);
    res.setHeader("Cache-Control", "no-store");
    res.json({ accounts: await svc.listAccounts(companyId), readOnly: true });
  });

  const transactionsQuery = z.object({
    account: z.string().uuid().optional(),
    since: z.string().datetime({ offset: true }).optional(),
    before: z.string().datetime({ offset: true }).optional(),
    q: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_TRANSACTION_PAGE).optional(),
  }).strict();

  router.get("/companies/:companyId/finance/transactions", async (req, res) => {
    const companyId = await financeReader(req);
    const parsed = transactionsQuery.safeParse(req.query);
    if (!parsed.success) {
      throw badRequest(`Invalid transactions query: use account (an account id), since and before (ISO dates), q and limit (1-${MAX_TRANSACTION_PAGE})`);
    }
    const { account, since, before, q, limit } = parsed.data;
    const transactions = await svc.listTransactions({
      companyId,
      accountId: account,
      since: since ? new Date(since) : undefined,
      before: before ? new Date(before) : undefined,
      q,
      limit,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ transactions, readOnly: true });
  });

  const creditQuery = z.object({
    bureau: z.enum(CREDIT_BUREAUS).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }).strict();

  router.get("/companies/:companyId/finance/credit-scores", async (req, res) => {
    const companyId = await financeReader(req);
    const parsed = creditQuery.safeParse(req.query);
    if (!parsed.success) throw badRequest(`Invalid credit score query: use bureau (${CREDIT_BUREAUS.join(", ")}), since (ISO date) and limit (1-200)`);
    const { bureau, since, limit } = parsed.data;
    res.setHeader("Cache-Control", "no-store");
    res.json({ ...await svc.creditScoreSummary(companyId, { bureau, since: since ? new Date(since) : undefined, limit }), readOnly: true });
  });

  return router;
}

/** Provider and token errors are written for the person pasting; they never contain the credential. */
function badRequestFrom(error: unknown) {
  if (error && typeof error === "object" && "status" in error) return error;
  return badRequest(error instanceof Error ? error.message : "Couldn't connect");
}
