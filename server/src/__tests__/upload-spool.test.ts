import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createRecordUploadSpoolLimiter } from "../services/record-upload-spool-limiter.js";
import { SpoolLimitExceededError, spoolReadableToTempFile } from "../services/upload-spool.js";

describe("spoolReadableToTempFile", () => {
  it("streams bytes to disk, computes exact size and sha256, and meters the spool lease", async () => {
    const limiter = createRecordUploadSpoolLimiter(() => ({
      maxConcurrent: 2,
      maxPerCompany: 2,
      maxTotalBytes: 1024,
    }));
    const lease = limiter.acquire("company-1");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-spool-test-"));
    try {
      const payload = Buffer.from("hello streamed attachment");
      const dest = path.join(tempDir, "upload.bin");
      const result = await spoolReadableToTempFile(
        Readable.from([payload.subarray(0, 6), payload.subarray(6)]),
        dest,
        lease,
        1024,
      );

      expect(result.path).toBe(dest);
      expect(result.byteSize).toBe(payload.length);
      expect(result.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
      expect(await readFile(dest)).toEqual(payload);
    } finally {
      lease.release();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects with SpoolLimitExceededError and removes the partial file when maxBytes is exceeded", async () => {
    const limiter = createRecordUploadSpoolLimiter(() => ({
      maxConcurrent: 2,
      maxPerCompany: 2,
      maxTotalBytes: 1024,
    }));
    const lease = limiter.acquire("company-1");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-spool-test-"));
    try {
      const dest = path.join(tempDir, "upload.bin");
      const source = new PassThrough();
      const pending = spoolReadableToTempFile(source, dest, lease, 15);
      source.write(Buffer.alloc(10, 0x61));
      source.write(Buffer.alloc(10, 0x62));
      await expect(pending).rejects.toBeInstanceOf(SpoolLimitExceededError);
      expect(source.destroyed).toBe(false);
      await expect(stat(dest)).rejects.toThrow();
    } finally {
      lease.release();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects immediately when the request stream was already destroyed before spooling", async () => {
    const limiter = createRecordUploadSpoolLimiter(() => ({
      maxConcurrent: 2,
      maxPerCompany: 2,
      maxTotalBytes: 1024,
    }));
    const lease = limiter.acquire("company-1");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-spool-test-"));
    try {
      const dest = path.join(tempDir, "upload.bin");
      const source = new PassThrough();
      source.destroy();
      await expect(spoolReadableToTempFile(source, dest, lease, 1024)).rejects.toThrow(
        "Request aborted",
      );
      await expect(stat(dest)).rejects.toThrow();
    } finally {
      lease.release();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
