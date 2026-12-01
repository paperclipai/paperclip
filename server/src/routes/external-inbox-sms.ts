import express, { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { badRequest, forbidden, HttpError, tooManyRequests, unauthorized } from "../errors.js";
import { trustedBoardMutationOrigin } from "../middleware/board-mutation-guard.js";
import { runtimePublicOrigin } from "../services/cloud-runtime-identity.js";
import {
  createSmsRateLimiter,
  hashSmsToken,
  parsePhoneEvent,
  smsInboxService,
  smsWebhookUrl,
} from "../services/external-inbox/sms.js";
import { assertBoard, assertCompanyAccess, assertInstanceAdmin } from "./authz.js";

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Path the webhook body parser is mounted on, ahead of the global JSON parser. */
export const SMS_WEBHOOK_MOUNT = "/api/external-inbox/webhooks";

const smsJson = express.json({ limit: "16kb", type: () => true });
/** Reads any content type as JSON, at most 16 KB, with plain 413/400 errors. */
export const smsWebhookBodyParser: RequestHandler = (req, res, next) => {
  smsJson(req, res, (err?: unknown) => {
    if (!err) return next();
    const tooLarge = (err as { status?: number }).status === 413;
    next(new HttpError(tooLarge ? 413 : 400, tooLarge ? "Text too large" : "Send the text as JSON"));
  });
};

/**
 * Texts and calls from the phone. Three parts:
 *  - board routes to switch Texts on or off and mint the webhook URL;
 *  - the public webhook the phone's forwarder app POSTs to. It has no board
 *    session: the token in the path is the credential (see actorMiddleware);
 *  - a read route for recent phone activity, for the board user and agents.
 * Never log the token or the message body.
 */
export function externalInboxSmsRoutes(db: Db, options: { rateLimit?: ReturnType<typeof createSmsRateLimiter> } = {}) {
  const router = Router();
  const svc = smsInboxService(db);
  const allow = options.rateLimit ?? createSmsRateLimiter();

  function boardUser(req: Request) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const userId = req.actor.userId;
    if (!userId) throw forbidden("Board user context required");
    return { companyId, userId };
  }

  router.get("/companies/:companyId/external-inbox/sms", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    res.json((await svc.listSources(companyId, userId)).filter(s => s.source === "sms"));
  });

  const setSchema = z.object({
    account: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
    regenerate: z.boolean().optional(),
  }).strict();

  router.put("/companies/:companyId/external-inbox/sms", async (req, res) => {
    const { companyId, userId } = boardUser(req);
    assertInstanceAdmin(req);
    const parsed = setSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid Texts source");
    const { source, token } = await svc.setSmsSource({ companyId, userId, ...parsed.data });
    const origin = runtimePublicOrigin() ?? trustedBoardMutationOrigin(req) ?? `${req.protocol}://${req.get("host")}`;
    res.setHeader("Cache-Control", "no-store");
    res.json({ source, webhookUrl: token ? smsWebhookUrl(origin, token) : null });
  });

  const activityQuery = z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    since: z.string().datetime({ offset: true }).optional(),
  });

  /**
   * Recent phone activity (texts in and out, calls in, out and missed) as
   * context. Readable by the board user (their own phone) and by agents in
   * the company: an agent acting for a user sees only that user's phone.
   */
  router.get("/companies/:companyId/phone-activity", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    let userId: string | null = null;
    if (req.actor.type === "agent") userId = req.actor.onBehalfOfUserId?.trim() || null;
    else {
      assertBoard(req);
      userId = req.actor.userId ?? null;
      if (!userId) throw forbidden("Board user context required");
    }
    const parsed = activityQuery.safeParse(req.query);
    if (!parsed.success) throw badRequest("limit must be 1-200 and since an ISO date");
    const items = await svc.recentActivity({
      companyId,
      userId,
      limit: parsed.data.limit,
      since: parsed.data.since ? new Date(parsed.data.since) : undefined,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ items });
  });

  router.post("/external-inbox/webhooks/sms/:token", async (req, res) => {
    const token = String(req.params.token ?? "");
    if (!allow(hashSmsToken(token))) throw tooManyRequests();
    const source = TOKEN_SHAPE.test(token) ? await svc.findSourceByToken(token) : null;
    // Same answer whether the token is malformed, unknown or switched off.
    if (!source) throw unauthorized();
    const parsed = parsePhoneEvent(req.body);
    if (!parsed.ok) throw badRequest(parsed.error);
    const created = await svc.receive(source, parsed.event);
    res.status(created ? 201 : 200).json({ ok: true, duplicate: !created });
  });

  return router;
}
