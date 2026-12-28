import type { Request, Router } from "express";
import { exportRecordDatabaseSchema } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import type { StorageService } from "../storage/types.js";
import type { RecordServiceActor, recordsService } from "../services/index.js";
import { assertCompanyAccess } from "./authz.js";

const MAX_CONCURRENT_EXPORTS_PER_ACTOR = 2;
const inFlightExportsByActor = new Map<string, number>();

function actorConcurrencyKey(companyId: string, actor: RecordServiceActor): string {
  const principal = actor.userId
    ? `user:${actor.userId}`
    : actor.agentId
      ? `agent:${actor.agentId}`
      : "anonymous";
  return `${companyId}:${principal}`;
}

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

      const concurrencyKey = actorConcurrencyKey(companyId, actor);
      const currentInFlight = inFlightExportsByActor.get(concurrencyKey) ?? 0;
      if (currentInFlight >= MAX_CONCURRENT_EXPORTS_PER_ACTOR) {
        throw new HttpError(
          429,
          "Too many concurrent database exports in progress. Please wait for an existing export to finish.",
        );
      }
      inFlightExportsByActor.set(concurrencyKey, currentInFlight + 1);

      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on("close", onClose);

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
        res.off("close", onClose);
        const remaining = (inFlightExportsByActor.get(concurrencyKey) ?? 1) - 1;
        if (remaining <= 0) {
          inFlightExportsByActor.delete(concurrencyKey);
        } else {
          inFlightExportsByActor.set(concurrencyKey, remaining);
        }
      }
    },
  );
}
