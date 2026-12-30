import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type multer from "multer";
import { MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import {
  createRecordUploadSpoolLimiter,
  type RecordUploadSpoolLease,
  type RecordUploadSpoolLimits,
} from "./record-upload-spool-limiter.js";

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

export function getAttachmentUploadSpoolLimits(): RecordUploadSpoolLimits {
  return {
    maxConcurrent: positiveIntEnv("PAPERCLIP_ATTACHMENT_UPLOAD_MAX_CONCURRENT", 64),
    maxPerCompany: positiveIntEnv("PAPERCLIP_ATTACHMENT_UPLOAD_COMPANY_MAX_CONCURRENT", 32),
    maxTotalBytes: positiveIntEnv(
      "PAPERCLIP_ATTACHMENT_UPLOAD_SPOOL_MAX_BYTES",
      Math.max(2 * 1024 * 1024 * 1024, MAX_ATTACHMENT_BYTES * 2),
    ),
  };
}

export const attachmentUploadSpoolLimiter = createRecordUploadSpoolLimiter(
  getAttachmentUploadSpoolLimits,
);

export type SpooledUploadedFile = Express.Multer.File & { sha256?: string };

export class SpoolLimitExceededError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Upload exceeds ${maxBytes} bytes`);
    this.name = "SpoolLimitExceededError";
    this.maxBytes = maxBytes;
  }
}

/**
 * Multer storage engine that streams an uploaded file straight to a temporary
 * file on disk while computing its SHA-256 digest and charging bytes against
 * the shared upload spool lease. Keeps server memory flat even for 1 GB
 * attachments.
 */
export function createDiskSpoolMulterStorage(
  uploadDir: string,
  spoolLease: RecordUploadSpoolLease,
): multer.StorageEngine {
  return {
    _handleFile(_req, file, callback) {
      const destPath = path.join(uploadDir, "upload.bin");
      const hash = createHash("sha256");
      let byteSize = 0;

      const meter = new Transform({
        transform(chunk, _encoding, next) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteSize += buf.length;
          try {
            spoolLease.recordBytes(buf.length);
          } catch (error) {
            next(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          hash.update(buf);
          next(null, buf);
        },
      });

      pipeline(file.stream, meter, createWriteStream(destPath, { flags: "wx", mode: 0o600 }))
        .then(() => {
          callback(null, {
            destination: uploadDir,
            filename: "upload.bin",
            path: destPath,
            size: byteSize,
            sha256: hash.digest("hex"),
          } as Partial<SpooledUploadedFile>);
        })
        .catch((error) => {
          rm(destPath, { force: true })
            .catch(() => undefined)
            .finally(() => callback(error instanceof Error ? error : new Error(String(error))));
        });
    },
    _removeFile(_req, file, callback) {
      const target = file.path;
      if (!target) {
        callback(null);
        return;
      }
      rm(target, { force: true })
        .then(() => callback(null))
        .catch((error) => callback(error instanceof Error ? error : new Error(String(error))));
    },
  };
}

/**
 * Stream a raw readable request body directly to a temporary file on disk,
 * enforcing `maxBytes` and the shared upload spool lease while computing the
 * SHA-256 digest.
 */
export async function spoolReadableToTempFile(
  stream: Readable,
  destPath: string,
  spoolLease: RecordUploadSpoolLease,
  maxBytes: number,
): Promise<{ path: string; byteSize: number; sha256: string }> {
  if (stream.errored) {
    throw stream.errored;
  }
  if (stream.readableAborted || (stream.destroyed && !stream.readableEnded)) {
    throw new Error("Request aborted");
  }

  const hash = createHash("sha256");
  let byteSize = 0;
  const out = createWriteStream(destPath, { flags: "wx", mode: 0o600 });
  const swallowCloseError = () => undefined;

  const closeOut = async () => {
    // Keep an error listener attached until the file descriptor closes so any
    // late open/write error during teardown cannot become an uncaught exception.
    out.off("error", swallowCloseError);
    out.on("error", swallowCloseError);
    out.destroy();
    await new Promise<void>((resolve) => {
      if (out.closed) resolve();
      else out.once("close", resolve);
    });
    out.off("error", swallowCloseError);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let ended = false;
      const cleanup = (keepOutErrorGuard: boolean) => {
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("error", onStreamError);
        stream.off("aborted", onAborted);
        stream.off("close", onClose);
        if (keepOutErrorGuard) {
          out.on("error", swallowCloseError);
        }
        out.off("error", onOutError);
        out.off("finish", onFinish);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup(true);
        // Pause without destroying `stream` so HTTP callers can still flush
        // a clean 413/429 response instead of resetting the TCP socket.
        stream.pause();
        reject(err);
      };
      const onStreamError = (err: Error) => fail(err);
      const onAborted = () => fail(new Error("Request aborted"));
      const onClose = () => {
        if (!ended) fail(new Error("Request aborted"));
      };
      const onOutError = (err: Error) => fail(err);
      const onFinish = () => {
        if (settled) return;
        settled = true;
        cleanup(false);
        resolve();
      };
      const onEnd = () => {
        ended = true;
        out.end();
      };
      const onData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        byteSize += buf.length;
        if (byteSize > maxBytes) {
          fail(new SpoolLimitExceededError(maxBytes));
          return;
        }
        try {
          spoolLease.recordBytes(buf.length);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        hash.update(buf);
        if (!out.write(buf)) {
          stream.pause();
          out.once("drain", () => {
            if (!settled) stream.resume();
          });
        }
      };

      out.on("error", onOutError);
      out.on("finish", onFinish);
      if (stream.readableEnded) {
        onEnd();
        return;
      }
      stream.on("error", onStreamError);
      stream.on("aborted", onAborted);
      stream.on("close", onClose);
      stream.on("data", onData);
      stream.on("end", onEnd);
    });
  } catch (error) {
    await closeOut();
    await rm(destPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    path: destPath,
    byteSize,
    sha256: hash.digest("hex"),
  };
}
