import type { Db } from "@paperclipai/db";
import type { Router } from "express";
import { eq } from "drizzle-orm";
import { companies } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { assertAuthenticated, assertBoard, hasCompanyAccess } from "./authz.js";
import type { createIssueChatInboxHelpers } from "./issue-chat-inbox-helpers.js";

type Ctx = {
  db: Db;
  handleInboxMineSnapshot: ReturnType<typeof createIssueChatInboxHelpers>["handleInboxMineSnapshot"];
  router: Router;
} & Record<string, any>;

export function registerIssueInboxRoutes(ctx: Ctx) {
  const { db, handleInboxMineSnapshot } = ctx;
  const router = ctx.router;
  /**
   * Google Workspace tool reviews carry the owner's Google data in their
   * previews; a Paperclip support session never receives them.
   */

  router.get("/companies/by-prefix/:companyPrefix/inbox/mine", async (req, res) => {
    assertAuthenticated(req);
    assertBoard(req);
    if (!req.actor.userId) throw new HttpError(401, "A signed-in user is required");
    if (Object.keys(req.query).length > 0) {
      res.status(400).json({ error: "The Mine snapshot does not accept query parameters" });
      return;
    }
    const normalizedPrefix = String(req.params.companyPrefix ?? "").trim().toUpperCase();
    if (!normalizedPrefix || normalizedPrefix.length > 32) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    const [company] = await db
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.issuePrefix, normalizedPrefix))
      .limit(1);
    if (!company || !hasCompanyAccess(req, company.id)) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    await handleInboxMineSnapshot(req, res, company.id);
  });

  router.get("/companies/:companyId/inbox/mine", async (req, res) => {
    await handleInboxMineSnapshot(req, res, req.params.companyId as string);
  });
}
