import { Router } from "express";
import type { RuntimePerfTelemetry } from "../services/runtime-perf-telemetry.js";
import { assertInstanceAdmin } from "./authz.js";

export function runtimePerfDiagnosticsRoutes(telemetry: RuntimePerfTelemetry) {
  const router = Router();

  router.get("/diagnostics/perf/runtime", async (req, res, next) => {
    try {
      assertInstanceAdmin(req);
      const snapshot = await telemetry.collectDiagnosticsSnapshot();
      res.set("Cache-Control", "no-store");
      res.json(snapshot);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
