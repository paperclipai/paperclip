import type { Request, Router } from "express";
import { exportRecordDatabaseSchema } from "@paperclipai/shared";
import type { StorageService } from "../storage/types.js";
import type { RecordServiceActor, recordsService } from "../services/index.js";
import { assertCompanyAccess } from "./authz.js";

function buildContentDispositionAttachment(filename: string): string {
  const asciiFallback = filename
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_")
    .trim() || "database-export";
  const rfc5987 = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

export function registerRecordExportRoutes(params: {
  router: Router;
  service: ReturnType<typeof recordsService>;
  storage?: StorageService;
  resolveRecordActor: (req: Request, companyId: string) => Promise<RecordServiceActor>;
}) {
  const { router, service, storage, resolveRecordActor } = params;

  router.post(
    "/companies/:companyId/record-databases/:dbRef/export",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const dbRef = req.params.dbRef as string;
      assertCompanyAccess(req, companyId);
      const body = exportRecordDatabaseSchema.parse(req.body ?? {});
      const actor = await resolveRecordActor(req, companyId);

      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      req.on("close", onClose);

      try {
        const result = await service.exportDatabase(companyId, dbRef, body, {
          actor,
          storage,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted || res.writableEnded) return;
        res.setHeader("Content-Type", result.contentType);
        res.setHeader(
          "Content-Disposition",
          buildContentDispositionAttachment(result.filename),
        );
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Export-Record-Count", String(result.recordCount));
        res.setHeader("X-Export-Skipped-Attachments", String(result.skippedAttachments));
        res.status(200).send(result.body);
      } finally {
        req.off("close", onClose);
      }
    },
  );
}
