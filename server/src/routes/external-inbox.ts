import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { EXTERNAL_INBOX_ACTION_KINDS } from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { storeLinearKey } from "../services/external-inbox/linear.js";
import { externalInboxService, SYNCABLE_SOURCES } from "../services/external-inbox/service.js";
import { assertBoard, assertCompanyAccess, assertInstanceAdmin } from "./authz.js";

/**
 * Outside items in the inbox (Gmail, Calendar, Linear). Every route is for the
 * signed-in board user and touches only that user's own accounts and items.
 * Agents are refused: they never send, archive or answer on the user's behalf.
 */
export function externalInboxRoutes(db: Db) {
  const router = Router();
  const svc = externalInboxService(db);

  function boardUser(req: Request) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const userId = req.actor.userId;
    if (!userId) throw forbidden("Board user context required");
    return { companyId, userId };
  }

  router.get("/companies/:companyId/external-inbox/sources", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    res.json(await svc.listSources(companyId, userId));
  });

  const sourceSchema = z.object({
    source: z.enum(SYNCABLE_SOURCES),
    account: z.string().trim().min(1).max(320),
    enabled: z.boolean(),
    // Linear only: a pasted personal API key, saved to this Mac's Keychain and
    // never stored, logged or echoed back.
    apiKey: z.string().trim().min(1).max(500).optional(),
  }).strict().refine(body => body.apiKey === undefined || body.source === "linear", { path: ["apiKey"] });

  // Connecting an account reads that person's mail or issues with credentials
  // on this machine, so only the instance admin (the machine's owner) may do it.
  router.put("/companies/:companyId/external-inbox/sources", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    assertInstanceAdmin(req);
    const parsed = sourceSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid source");
    const { apiKey, ...input } = parsed.data;
    if (apiKey) await storeLinearKey(input.account, apiKey);
    res.json(await svc.setSource({ companyId, userId, ...input }));
  });

  router.post("/companies/:companyId/external-inbox/sync", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    const synced = await svc.syncEnabled({ companyId, userId });
    res.json({ synced, sources: await svc.listSources(companyId, userId) });
  });

  const actionSchema = z.object({
    action: z.enum(EXTERNAL_INBOX_ACTION_KINDS),
    body: z.string().max(20_000).optional(),
  }).strict();

  router.post("/companies/:companyId/external-inbox/items/:itemId/actions", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    const itemId = req.params.itemId as string;
    if (!z.string().uuid().safeParse(itemId).success) throw badRequest("itemId must be a UUID");
    const parsed = actionSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid action");
    res.json(await svc.runAction({ companyId, userId, itemId, request: parsed.data }));
  });

  return router;
}
