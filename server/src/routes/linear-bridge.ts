import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { linearBridgeSyncSchema, linkLinearProjectSchema } from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { accessService } from "../services/index.js";
import { linearBridgeService, type LinearBridgeDeps } from "../services/linear-bridge/service.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

/**
 * Linear project bridge. Board users link a project by hand, read its status,
 * run a sync (or a dry run that writes nothing) and read which tasks mirror
 * which Linear issues. Agents can't link, unlink or sync.
 */
export function linearBridgeRoutes(db: Db, deps: LinearBridgeDeps = {}) {
  const router = Router();
  const svc = linearBridgeService(db, deps);
  const access = accessService(db);

  async function boardProject(req: Request) {
    const companyId = req.params.companyId as string;
    const projectId = req.params.projectId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    if (!z.string().uuid().safeParse(projectId).success) throw badRequest("projectId must be a UUID");
    const decision = await access.decide({
      actor: req.actor,
      action: "project:read",
      resource: { type: "project", companyId, projectId },
    });
    if (!decision.allowed) throw notFound("Project not found");
    return { companyId, projectId, userId: req.actor.type === "board" ? req.actor.userId ?? null : null };
  }

  router.get("/companies/:companyId/linear/projects", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    res.json(await svc.listLinearProjects(companyId));
  });

  router.get("/companies/:companyId/projects/:projectId/linear", async (req, res) => {
    const { companyId, projectId } = await boardProject(req);
    res.json({ link: await svc.getLink(companyId, projectId) });
  });

  router.put("/companies/:companyId/projects/:projectId/linear", async (req, res) => {
    const { companyId, projectId, userId } = await boardProject(req);
    const parsed = linkLinearProjectSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Send { linearProject: <Linear project URL or id> }");
    res.json({ link: await svc.link(companyId, projectId, parsed.data, userId) });
  });

  router.delete("/companies/:companyId/projects/:projectId/linear", async (req, res) => {
    const { companyId, projectId } = await boardProject(req);
    await svc.unlink(companyId, projectId);
    res.json({ link: null });
  });

  router.post("/companies/:companyId/projects/:projectId/linear/sync", async (req, res) => {
    const { companyId, projectId } = await boardProject(req);
    const parsed = linearBridgeSyncSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Send { dryRun?: boolean }");
    res.json(await svc.syncProject(companyId, projectId, { dryRun: parsed.data.dryRun }));
  });

  router.get("/companies/:companyId/projects/:projectId/linear/issues", async (req, res) => {
    const { companyId, projectId } = await boardProject(req);
    res.json(await svc.issueRefs(companyId, projectId));
  });

  router.get("/companies/:companyId/issues/:issueId/linear", async (req, res) => {
    const companyId = req.params.companyId as string;
    const issueId = req.params.issueId as string;
    assertCompanyAccess(req, companyId);
    if (!z.string().uuid().safeParse(issueId).success) throw badRequest("issueId must be a UUID");
    const ref = await svc.issueRef(companyId, issueId);
    if (!ref) {
      res.json({ ref: null });
      return;
    }
    const projectId = await svc.issueRefProjectId(companyId, issueId);
    const decision = projectId
      ? await access.decide({ actor: req.actor, action: "project:read", resource: { type: "project", companyId, projectId } })
      : { allowed: false };
    res.json({ ref: decision.allowed ? ref : null });
  });

  return router;
}
