import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import multer from "multer";
import { MAX_ATTACHMENT_BYTES, MAX_RECORD_ATTACHMENT_BYTES } from "../attachment-types.js";
import { HttpError } from "../errors.js";

export type SpooledUploadedFile = Express.Multer.File & { sha256?: string };

export function createSpoolStorage(
  uploadDir: string,
  spoolLease: RecordUploadSpoolLease,
  options?: {
    maxBytesForFile?: (file: Express.Multer.File) => number;
  },
): multer.StorageEngine {
  return {
    _handleFile(_req, file, callback) {
      const destPath = path.join(uploadDir, "upload.bin");
      const hash = createHash("sha256");
      const maxBytes = options?.maxBytesForFile?.(file);
      let byteSize = 0;

      const meter = new Transform({
        transform(chunk, _encoding, next) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteSize += buf.length;
          if (maxBytes !== undefined && byteSize > maxBytes) {
            next(new multer.MulterError("LIMIT_FILE_SIZE", file.fieldname));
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

const DEFAULT_RETRY_AFTER_SECONDS = 5;

export interface RecordUploadSpoolLease {
  readonly token: string;
  recordBytes(delta: number): void;
  release(): void;
}

export interface RecordUploadSpoolLimits {
  maxConcurrent: number;
  maxPerCompany: number;
  maxTotalBytes: number;
}

interface SharedSpoolSlot {
  companyId: string;
  refs: number;
  parentActive: boolean;
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

export function getRecordUploadSpoolLimits(): RecordUploadSpoolLimits {
  return {
    maxConcurrent: positiveIntEnv("PAPERCLIP_RECORD_UPLOAD_MAX_CONCURRENT", 8),
    maxPerCompany: positiveIntEnv("PAPERCLIP_RECORD_UPLOAD_COMPANY_MAX_CONCURRENT", 4),
    maxTotalBytes: positiveIntEnv(
      "PAPERCLIP_RECORD_UPLOAD_SPOOL_MAX_BYTES",
      Math.max(2 * 1024 * 1024 * 1024, MAX_RECORD_ATTACHMENT_BYTES * 2, MAX_ATTACHMENT_BYTES * 2),
    ),
  };
}

export function createRecordUploadSpoolLimiter(
  getLimits: () => RecordUploadSpoolLimits = getRecordUploadSpoolLimits,
) {
  let activeCount = 0;
  let activeBytes = 0;
  const activeByCompany = new Map<string, number>();
  const activeParents = new Map<string, SharedSpoolSlot>();

  function busyError(message: string): HttpError {
    return new HttpError(429, message, {
      code: "record_upload_spool_busy",
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
    });
  }

  function releaseSlotRef(slot: SharedSpoolSlot): void {
    slot.refs = Math.max(0, slot.refs - 1);
    if (slot.refs > 0) return;
    activeCount = Math.max(0, activeCount - 1);
    const remaining = (activeByCompany.get(slot.companyId) ?? 1) - 1;
    if (remaining <= 0) {
      activeByCompany.delete(slot.companyId);
    } else {
      activeByCompany.set(slot.companyId, remaining);
    }
  }

  return {
    acquire(companyId: string, parentLeaseToken?: string | null): RecordUploadSpoolLease {
      const limits = getLimits();
      const parentSlot =
        parentLeaseToken && typeof parentLeaseToken === "string"
          ? activeParents.get(parentLeaseToken)
          : undefined;
      const inheritsSlot = Boolean(
        parentSlot && parentSlot.parentActive && parentSlot.companyId === companyId,
      );

      if (!inheritsSlot) {
        const companyCount = activeByCompany.get(companyId) ?? 0;
        if (activeCount >= limits.maxConcurrent || companyCount >= limits.maxPerCompany) {
          throw busyError("Too many concurrent record uploads in progress; retry shortly");
        }
      }
      if (activeBytes >= limits.maxTotalBytes) {
        throw busyError("Record upload spool capacity is full; retry shortly");
      }

      const token = randomUUID();
      let slot: SharedSpoolSlot;
      if (inheritsSlot && parentSlot) {
        parentSlot.refs += 1;
        slot = parentSlot;
      } else {
        slot = { companyId, refs: 1, parentActive: true };
        activeCount += 1;
        activeByCompany.set(companyId, (activeByCompany.get(companyId) ?? 0) + 1);
        activeParents.set(token, slot);
      }

      let leasedBytes = 0;
      let released = false;

      return {
        token,
        recordBytes(delta: number) {
          if (released || delta <= 0) return;
          const currentLimits = getLimits();
          if (activeBytes + delta > currentLimits.maxTotalBytes) {
            throw busyError("Record upload spool capacity exceeded; retry shortly");
          }
          activeBytes += delta;
          leasedBytes += delta;
        },
        release() {
          if (released) return;
          released = true;
          activeBytes = Math.max(0, activeBytes - leasedBytes);
          leasedBytes = 0;
          if (!inheritsSlot) {
            slot.parentActive = false;
            activeParents.delete(token);
          }
          releaseSlotRef(slot);
        },
      };
    },
    snapshot() {
      return {
        activeCount,
        activeBytes,
        activeCompanies: activeByCompany.size,
      };
    },
  };
}

export const recordUploadSpoolLimiter = createRecordUploadSpoolLimiter();
