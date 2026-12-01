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
  MAX_ACTIVITY_PAGE,
  parsePhoneEvent,
  PHONE_EVENT_TYPES,
  type PhoneEventType,
  smsInboxService,
  smsWebhookUrl,
} from "../services/external-inbox/sms.js";
import { assertBoard, assertCompanyAccess, assertInstanceAdmin } from "./authz.js";

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Path the webhook body parser is mounted on, ahead of the global JSON parser. */
export const SMS_WEBHOOK_MOUNT = "/api/external-inbox/webhooks";

/**
 * A notification forwarder (Message487) may attach a few small images
 * (base64) to a message. They are dropped, but the body has to fit so the
 * phone does not mark the message as failed for good.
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

const MESSAGE_TYPES: readonly PhoneEventType[] = ["sms_in", "sms_out"];

/**
 * Texts and calls from the phone. Three parts:
 *  - board routes to switch Texts on or off and mint the webhook URL;
 *  - the public webhook the phone's forwarder app (MacroDroid or Message487)
 *    POSTs to. It has no board session: the token in the path is the
 *    credential (see actorMiddleware);
 *  - read routes for recent phone activity, for the board user and agents:
 *    /phone-activity, and /texts, its alias for messages only.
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

  const activityQuery = z.object({
    q: z.string().trim().min(1).max(200).optional(),
    from: z.string().trim().min(1).max(200).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    before: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_ACTIVITY_PAGE).optional(),
    /** Comma-separated event types, e.g. "sms_in,call_missed". */
    type: z.string().trim().optional().transform((value, ctx) => {
      if (!value) return undefined;
      const types = value.split(",").map(part => part.trim().toLowerCase()).filter(Boolean);
      if (!types.every(t => (PHONE_EVENT_TYPES as readonly string[]).includes(t))) {
        ctx.addIssue({ code: "custom", message: "unknown type" });
        return z.NEVER;
      }
      return types as PhoneEventType[];
    }),
  });

  /**
   * Shared read for /phone-activity and /texts. Readable by the board user
   * (their own phone) and by agents in the company: an agent acting for a
   * user sees only that user's phone.
   */
  async function readActivity(req: Request, onlyTypes?: readonly PhoneEventType[]) {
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
    if (!parsed.success) {
      throw badRequest(`Invalid phone activity query: use q, from, since and before (ISO dates), limit (1-${MAX_ACTIVITY_PAGE}) and type (${PHONE_EVENT_TYPES.join(", ")})`);
    }
    const { q, from, since, before, limit, type } = parsed.data;
    const types = onlyTypes ? (type ? type.filter(t => onlyTypes.includes(t)) : [...onlyTypes]) : type;
    if (types && types.length === 0) return [];
    return svc.recentActivity({
      companyId,
      userId,
      types,
      q,
      from,
      since: since ? new Date(since) : undefined,
      before: before ? new Date(before) : undefined,
      limit,
    });
  }

  /** Recent phone activity (texts in and out, chat messages, calls in, out and missed) as context. */
  router.get("/companies/:companyId/phone-activity", async (req, res) => {
    const items = await readActivity(req);
    res.setHeader("Cache-Control", "no-store");
    res.json({ items, readOnly: true });
  });

  /** Alias of /phone-activity for messages only, in the shape /texts first shipped with. */
  router.get("/companies/:companyId/texts", async (req, res) => {
    const items = await readActivity(req, MESSAGE_TYPES);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      texts: items.map(item => ({
        id: item.id,
        phone: item.account,
        from: item.number ?? "",
        app: item.app,
        text: item.text ?? "",
        receivedAt: item.at,
        type: item.type,
        direction: item.direction,
      })),
      readOnly: true,
    });
  });

  router.post("/external-inbox/webhooks/sms/:token", async (req, res) => {
    const token = String(req.params.token ?? "");
    if (!allow(hashSmsToken(token))) throw tooManyRequests();
    const source = TOKEN_SHAPE.test(token) ? await svc.findSourceByToken(token) : null;
    // Same answer whether the token is malformed, unknown or switched off.
    if (!source) throw unauthorized();
    const eventId = forwarderEventId(req.body);
    const ack = { status: "accepted", ...(eventId ? { event_id: eventId } : {}) };
    // A forwarder's test ping proves the URL works; it is not a message.
    if (isForwarderTest(req.body)) {
      res.status(200).json({ ok: true, test: true, ...ack });
      return;
    }
    const parsed = parsePhoneEvent(req.body);
    if (!parsed.ok) throw badRequest(parsed.error);
    const created = await svc.receive(source, parsed.event);
    res.status(created ? 201 : 200).json({ ok: true, duplicate: !created, ...ack });
  });

  return router;
}
