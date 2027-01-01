import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import {
  TOOL_TIMING_DEFAULT_SINCE_HOURS,
  TOOL_TIMING_MAX_SINCE_HOURS,
  toolTimingReportService,
} from "../services/tool-timing-report.js";

function sinceHoursParam(value: unknown): number {
  if (value === undefined || value === "") return TOOL_TIMING_DEFAULT_SINCE_HOURS;
  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > TOOL_TIMING_MAX_SINCE_HOURS) {
    throw badRequest(`sinceHours must be a number greater than 0 and at most ${TOOL_TIMING_MAX_SINCE_HOURS}`);
  }
  return parsed;
}

/** Read-only board report of native tool execution timing for one company. */
export function toolTimingRoutes(db: Db) {
  const router = Router();
  const service = toolTimingReportService(db);
  router.get("/companies/:companyId/telemetry/tool-timings", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    res.json(await service.report(companyId, { sinceHours: sinceHoursParam(req.query.sinceHours) }));
  });
  return router;
}
