import { randomUUID } from "node:crypto";
import { MAX_RECORD_ATTACHMENT_BYTES } from "../attachment-types.js";
import { HttpError } from "../errors.js";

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
      Math.max(2 * 1024 * 1024 * 1024, MAX_RECORD_ATTACHMENT_BYTES * 2),
    ),
  };
}

export function createRecordUploadSpoolLimiter(
  getLimits: () => RecordUploadSpoolLimits = getRecordUploadSpoolLimits,
) {
  let activeCount = 0;
  let activeBytes = 0;
  const activeByCompany = new Map<string, number>();
  const activeParents = new Map<string, { companyId: string }>();

  function busyError(message: string): HttpError {
    return new HttpError(429, message, {
      code: "record_upload_spool_busy",
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
    });
  }

  return {
    acquire(companyId: string, parentLeaseToken?: string | null): RecordUploadSpoolLease {
      const limits = getLimits();
      const parent =
        parentLeaseToken && typeof parentLeaseToken === "string"
          ? activeParents.get(parentLeaseToken)
          : undefined;
      const inheritsSlot = Boolean(parent && parent.companyId === companyId);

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
      if (!inheritsSlot) {
        activeCount += 1;
        activeByCompany.set(companyId, (activeByCompany.get(companyId) ?? 0) + 1);
        activeParents.set(token, { companyId });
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
            activeParents.delete(token);
            activeCount = Math.max(0, activeCount - 1);
            const remaining = (activeByCompany.get(companyId) ?? 1) - 1;
            if (remaining <= 0) {
              activeByCompany.delete(companyId);
            } else {
              activeByCompany.set(companyId, remaining);
            }
          }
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
