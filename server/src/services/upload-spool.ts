import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type multer from "multer";
import type { RecordUploadSpoolLease } from "./record-upload-spool-limiter.js";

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
  const hash = createHash("sha256");
  let byteSize = 0;

  const meter = new Transform({
    transform(chunk, _encoding, next) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteSize += buf.length;
      if (byteSize > maxBytes) {
        next(new SpoolLimitExceededError(maxBytes));
        return;
      }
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

  try {
    await pipeline(stream, meter, createWriteStream(destPath, { flags: "wx", mode: 0o600 }));
  } catch (error) {
    await rm(destPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    path: destPath,
    byteSize,
    sha256: hash.digest("hex"),
  };
}
