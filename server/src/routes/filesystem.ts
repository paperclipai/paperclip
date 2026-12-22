import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { directoryListingQuerySchema } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { listDirectories } from "../services/directory-browser.js";
import {
  MANAGED_SANDBOX_HOST_FOLDER_MESSAGE,
  managedSandboxFloorActive,
} from "../services/managed-sandbox-host-floor.js";
import { assertAuthenticated, assertInstanceAdmin } from "./authz.js";

export function filesystemRoutes(db: Db) {
  const router = Router();
  const instanceSettings = instanceSettingsService(db);

  router.get("/filesystem/directories", async (req, res) => {
    assertAuthenticated(req);
    assertInstanceAdmin(req);
    if (await managedSandboxFloorActive(instanceSettings)) {
      throw forbidden(MANAGED_SANDBOX_HOST_FOLDER_MESSAGE, { code: "host_folders_unavailable" });
    }
    const query = directoryListingQuerySchema.parse(req.query);
    res.setHeader("Cache-Control", "no-store");
    res.json(await listDirectories({ path: query.path, showHidden: query.showHidden }));
  });

  return router;
}
