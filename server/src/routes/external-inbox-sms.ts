import express, { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { badRequest, forbidden, HttpError, tooManyRequests, unauthorized } from "../errors.js";
import { trustedBoardMutationOrigin } from "../middleware/board-mutation-guard.js";
import { runtimePublicOrigin } from "../services/cloud-runtime-identity.js";
import {
  createSmsRateLimiter,
  forwarderEventId,
  hashSmsToken,
  isForwarderTest,
  MAX_TEXTS_PAGE,
  parseForwardedText,
  smsInboxService,
  smsWebhookUrl,
} from "../services/external-inbox/sms.js";
import { assertBoard, assertCompanyAccess, assertInstanceAdmin } from "./authz.js";

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Path the webhook body parser is mounted on, ahead of the global JSON parser. */
export const SMS_WEBHOOK_MOUNT = "/api/external-inbox/webhooks";

/**
 * A notification forwarder may attach a few small images (base64) to a
 * message. They are dropped, but the body has to fit so the phone does not
 * mark the message as failed for good.
 */
export const SMS_WEBHOOK_BODY_LIMIT = "1mb";

const smsJson = express.json({ limit: SMS_WEBHOOK_BODY_LIMIT, type: () => true });
/** Reads any content type as JSON, at most 1 MB, with plain 413/400 errors. */
export const smsWebhookBodyParser: RequestHandler = (req, res, next) => {
  smsJson(req, res, (err?: unknown) => {
    if (!err) return next();
    const tooLarge = (err as { status?: number }).status === 413;
    next(new HttpError(tooLarge ? 413 : 400, tooLarge ? "Message too large" : "Send the message as JSON"));
  });
};

const textsQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  from: z.string().trim().min(1).max(200).optional(),
  since: z.string().datetime({ offset: true }).optional(),
  before: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_TEXTS_PAGE).optional(),
});

/**
 * Texts for the inbox. Three parts:
 *  - board routes to switch Texts on or off and mint the webhook URL;
 *  - the public webhook the phone's forwarder app POSTs to. It has no board
 *    session: the token in the path is the credential (see actorMiddleware);
 *  - a read-only list the company's agents and board can read.
 * There is deliberately no route that sends, replies or forwards anything.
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

  // Read only. Board users and this company's agents may read; nobody can send.
  router.get("/companies/:companyId/texts", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const parsed = textsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("Invalid texts query: use q, from, since, before (ISO dates) and limit (1-200)");
    const { q, from, since, before, limit } = parsed.data;
    const texts = await svc.listTexts(companyId, {
      q,
      sender: from,
      since: since ? new Date(since) : undefined,
      before: before ? new Date(before) : undefined,
      limit,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ texts, readOnly: true });
  });

  router.post("/external-inbox/webhooks/sms/:token", async (req, res) => {
    const token = String(req.params.token ?? "");
    if (!allow(hashSmsToken(token))) throw tooManyRequests();
    const source = TOKEN_SHAPE.test(token) ? await svc.findSourceByToken(token) : null;
    // Same answer whether the token is malformed, unknown or switched off.
    if (!source) throw unauthorized();
    const eventId = forwarderEventId(req.body);
    const ack = { status: "accepted", ...(eventId ? { event_id: eventId } : {}) };
    // The forwarder's test ping proves the URL works; it is not a message.
    if (isForwarderTest(req.body)) {
      res.status(200).json({ ok: true, test: true, ...ack });
      return;
    }
    const text = parseForwardedText(req.body);
    if (!text) throw badRequest("Send JSON with a sender (from, or title) and a message (text)");
    const created = await svc.receive(source, text);
    res.status(created ? 201 : 200).json({ ok: true, duplicate: !created, ...ack });
  });

  return router;
}
