import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { linearFeedbackService } from "../services/linear-feedback.js";

const attachmentSchema = z.object({
  name: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(1).max(120),
  dataBase64: z.string().min(1).max(8 * 1024 * 1024),
});

const feedbackSchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  pageUrl: z.string().trim().max(4_000).default(""),
  pageTitle: z.string().trim().max(500).optional(),
  userAgent: z.string().trim().max(1_000).optional(),
  viewport: z.string().trim().max(40).optional(),
  attachments: z.array(attachmentSchema).max(8).default([]),
});

function requireBoardUser(req: Request, res: Response) {
  if (req.actor.type !== "board" || !req.actor.userId) {
    res.status(403).json({ error: "Board authentication required" });
    return null;
  }
  return req.actor.userId;
}

/** POST /api/feedback: save the note, then file it as an issue in Linear. */
export function feedbackRoutes(db: Db) {
  const router = Router();
  const svc = linearFeedbackService(db);

  router.post("/feedback", async (req, res) => {
    const userId = requireBoardUser(req, res);
    if (!userId) return;
    const parsed = feedbackSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid feedback" });
      return;
    }
    const result = await svc.submit({ ...parsed.data, userId });
    res.status(result.status === "filed" ? 201 : 202).json(result);
  });

  return router;
}
