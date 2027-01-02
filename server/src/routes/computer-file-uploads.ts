import { Router, type Request } from "express";
import { pipeline } from "node:stream/promises";
import type { Db } from "@paperclipai/db";
import { createComputerFileUploadSessionSchema } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { agentService, logActivity } from "../services/index.js";
import type { ComputerFileUploadService } from "../services/computer-file-upload.js";
import type { StorageService } from "../storage/types.js";
import {
  assertAuthenticated,
  assertBoard,
  assertCompanyAccess,
  getActorInfo,
  hasCompanyAccess,
} from "./authz.js";

function resolveLocalTransferBaseUrl(
  req: Request,
  publicBaseUrl?: string | (() => string | undefined),
): string {
  const configured = typeof publicBaseUrl === "function" ? publicBaseUrl() : publicBaseUrl;
  if (configured?.trim()) {
    return configured.trim().replace(/\/+$/, "");
  }
  const host = req.get("host");
  if (host) {
    return `${req.protocol}://${host}`;
  }
  return "http://127.0.0.1:3100";
}

export function computerTransferDownloadRoutes(
  uploadService: ComputerFileUploadService,
  storageService: StorageService,
) {
  const router = Router();

  // Short-lived signed-grant download endpoint used by the agent computer's
  // delivery script when the server is backed by local disk storage (no S3).
  router.get("/computer-transfers/:transferId/content", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const transferId = req.params.transferId as string;
    const match = /^Bearer ([A-Za-z0-9_-]{44,2048})$/.exec(req.get("Authorization") ?? "");
    const grant = match ? uploadService.verifyLocalDownloadGrant(transferId, match[1]!) : null;
    if (!grant) {
      res.status(404).end();
      return;
    }

    try {
      const transferStorage = uploadService.resolveTransferStorage?.(transferId) ?? storageService;
      const object = await transferStorage.getObject(grant.companyId, grant.objectKey);
      res.set("Content-Type", object.contentType ?? "application/octet-stream");
      if (object.contentLength !== undefined) {
        res.set("Content-Length", String(object.contentLength));
      }
      res.set("X-Content-Type-Options", "nosniff");
      await pipeline(object.stream, res);
    } catch {
      if (!res.headersSent) {
        res.status(404).end();
      } else {
        res.destroy();
      }
    }
  });

  return router;
}

export function computerFileUploadRoutes(
  db: Db,
  uploadService: ComputerFileUploadService,
  opts?: {
    publicBaseUrl?: string | (() => string | undefined);
  },
) {
  const router = Router();
  const agentsSvc = agentService(db);

  router.post(
    "/agents/:agentId/computer/files/upload-sessions",
    validate(createComputerFileUploadSessionSchema),
    async (req, res) => {
      assertAuthenticated(req);
      assertBoard(req);
      const agentId = req.params.agentId as string;
      const agent = await agentsSvc.getById(agentId);
      if (!agent || !hasCompanyAccess(req, agent.companyId)) {
        throw notFound("Agent not found");
      }
      assertCompanyAccess(req, agent.companyId);

      const session = await uploadService.createSession({
        companyId: agent.companyId,
        agent,
        createdByUserId: req.actor.userId ?? null,
        body: req.body,
      });
      res.status(201).json(session);
    },
  );

  router.put("/computer-transfers/:transferId/content", async (req, res) => {
    assertAuthenticated(req);
    assertBoard(req);
    const transferId = req.params.transferId as string;
    const session = uploadService.getSession(transferId);
    if (!session || !hasCompanyAccess(req, session.companyId)) {
      throw notFound("Upload transfer session not found");
    }
    assertCompanyAccess(req, session.companyId);

    const result = await uploadService.receiveLocalContent({
      transferId,
      companyId: session.companyId,
      stream: req,
    });
    res.status(200).json({
      ok: true,
      transferId: result.transferId,
      byteSize: result.byteSize,
    });
  });

  router.post(
    "/agents/:agentId/computer/files/upload-sessions/:transferId/commit",
    async (req, res) => {
      assertAuthenticated(req);
      assertBoard(req);
      const agentId = req.params.agentId as string;
      const transferId = req.params.transferId as string;
      const agent = await agentsSvc.getById(agentId);
      if (!agent || !hasCompanyAccess(req, agent.companyId)) {
        throw notFound("Agent not found");
      }
      assertCompanyAccess(req, agent.companyId);

      const { result, alreadyCommitted } = await uploadService.commitSession({
        companyId: agent.companyId,
        agent,
        transferId,
        localTransferBaseUrl: resolveLocalTransferBaseUrl(req, opts?.publicBaseUrl),
      });

      if (!alreadyCommitted) {
        const actor = getActorInfo(req);
        await logActivity(db, {
          companyId: agent.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          action: "agent.computer_file_uploaded",
          entityType: "agent",
          entityId: agent.id,
          details: {
            transferId: result.transferId,
            remotePath: result.remotePath,
            sizeBytes: result.sizeBytes,
            sha256: result.sha256,
          },
        });
      }

      res.status(200).json(result);
    },
  );

  return router;
}
