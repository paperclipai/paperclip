import { createHash } from "node:crypto";
import { basename } from "node:path";
import { and, eq } from "drizzle-orm";
import { assets, issueAttachments, type Db } from "@paperclipai/db";
import { MAX_BUFFERED_ATTACHMENT_BYTES } from "../../attachment-types.js";
import { badRequest, forbidden } from "../../errors.js";
import { getStorageService } from "../../storage/index.js";
import { completeBufferUpload } from "./buffer-file-upload.js";
import { authorizationService, type AuthorizationActor } from "../authorization.js";

const MAX_BYTES = MAX_BUFFERED_ATTACHMENT_BYTES;

export async function readBufferTaskAttachment(db: Db, input: {
  companyId: string;
  issueId: string;
  actor: AuthorizationActor;
  attachmentId: unknown;
  signal: AbortSignal;
}) {
  if (typeof input.attachmentId !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.attachmentId)) {
    throw badRequest("Buffer upload requires a valid task attachment ID.");
  }
  const assertAccess = async () => {
    const decision = await authorizationService(db).decide({
      actor: input.actor,
      action: "issue:read",
      resource: { type: "issue", companyId: input.companyId, issueId: input.issueId },
    });
    if (!decision.allowed) throw forbidden("Buffer upload attachment is unavailable to this agent.");
  };
  await assertAccess();
  const [asset] = await db.select({ objectKey: assets.objectKey, byteSize: assets.byteSize, sha256: assets.sha256, name: assets.originalFilename })
    .from(issueAttachments)
    .innerJoin(assets, and(eq(assets.id, issueAttachments.assetId), eq(assets.companyId, input.companyId)))
    .where(and(eq(issueAttachments.id, input.attachmentId), eq(issueAttachments.issueId, input.issueId),
      eq(issueAttachments.companyId, input.companyId))).limit(1);
  if (!asset) throw forbidden("Buffer upload attachment is unavailable to this agent.");
  if (!Number.isSafeInteger(asset.byteSize) || asset.byteSize < 1 || asset.byteSize > MAX_BYTES || !asset.name) {
    throw badRequest("Buffer upload requires a named, nonempty attachment within Paperclip's buffered attachment limit.");
  }
  input.signal.throwIfAborted();
  const stored = await getStorageService().getObject(input.companyId, asset.objectKey, { signal: input.signal });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stored.stream) {
      input.signal.throwIfAborted();
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > asset.byteSize) throw badRequest("Buffer upload attachment size changed.");
      chunks.push(bytes);
    }
  } finally {
    stored.stream.destroy();
  }
  const bytes = Buffer.concat(chunks, size);
  if (size !== asset.byteSize || createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
    throw badRequest("Buffer upload attachment failed its integrity check.");
  }
  await assertAccess();
  return { name: basename(asset.name), bytes };
}

export function isBufferTaskUpload(parameters: unknown): parameters is Record<string, unknown> {
  return !!parameters && typeof parameters === "object" && Object.hasOwn(parameters, "taskAttachmentId");
}

export async function prepareBufferTaskUpload(input: {
  db: Db;
  companyId: string;
  issueId: string | null;
  runId: string | null;
  agentId: string | null;
  actorType?: string;
  parameters: Record<string, unknown>;
  signal: AbortSignal;
}) {
  const { db, companyId, issueId, runId, agentId, actorType, parameters, signal } = input;
  if (!issueId || !runId || !agentId || (actorType && actorType !== "agent") ||
      ["url", "attachment", "file", "name"].some((key) => Object.hasOwn(parameters, key))) {
    throw badRequest("Provide only a task attachment and organization for this Buffer upload.", {
      code: "buffer_invalid_attachment_source",
    });
  }
  const { taskAttachmentId, ...args } = parameters;
  const file = await readBufferTaskAttachment(db, {
    companyId,
    issueId,
    actor: { type: "agent", companyId, agentId, runId },
    attachmentId: taskAttachmentId,
    signal,
  });
  return {
    arguments: { ...args, file: { name: file.name, size: file.bytes.length } },
    complete: (transfer: Omit<Parameters<typeof completeBufferUpload>[0], "bytes" | "signal">) =>
      completeBufferUpload({ ...transfer, bytes: file.bytes, signal }),
  };
}
