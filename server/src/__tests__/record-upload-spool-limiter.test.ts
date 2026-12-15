import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRecordUploadSpoolLimiter } from "../services/record-upload-spool-limiter.js";
import { openWorkspaceUploadFile } from "../services/native-runtime/runner-bridge-tools.js";

describe("createRecordUploadSpoolLimiter", () => {
  it("enforces global concurrency, per-company concurrency, and aggregate byte budgets", () => {
    const limiter = createRecordUploadSpoolLimiter(() => ({
      maxConcurrent: 3,
      maxPerCompany: 2,
      maxTotalBytes: 1000,
    }));

    const a1 = limiter.acquire("company-a");
    const a2 = limiter.acquire("company-a");
    expect(() => limiter.acquire("company-a")).toThrow(/Too many concurrent record uploads/);

    const b1 = limiter.acquire("company-b");
    expect(() => limiter.acquire("company-c")).toThrow(/Too many concurrent record uploads/);

    a1.recordBytes(600);
    b1.recordBytes(400);
    expect(() => a2.recordBytes(1)).toThrow(/spool capacity exceeded/);
    expect(limiter.snapshot()).toEqual({ activeCount: 3, activeBytes: 1000, activeCompanies: 2 });

    a1.release();
    a1.release(); // idempotent
    expect(limiter.snapshot()).toEqual({ activeCount: 2, activeBytes: 400, activeCompanies: 2 });

    a2.recordBytes(500);
    expect(limiter.snapshot()).toEqual({ activeCount: 2, activeBytes: 900, activeCompanies: 2 });

    a2.release();
    b1.release();
    expect(limiter.snapshot()).toEqual({ activeCount: 0, activeBytes: 0, activeCompanies: 0 });
  });

  it("shares the parent concurrency slot across loopback uploads even when limit is 1 while counting both copies' bytes", () => {
    const limiter = createRecordUploadSpoolLimiter(() => ({
      maxConcurrent: 1,
      maxPerCompany: 1,
      maxTotalBytes: 1000,
    }));

    const parent = limiter.acquire("company-a");
    parent.recordBytes(400);

    // Child lease with valid same-company parent token inherits the concurrency slot
    const child = limiter.acquire("company-a", parent.token);
    expect(limiter.snapshot()).toEqual({ activeCount: 1, activeBytes: 400, activeCompanies: 1 });

    // Both copies still count toward the aggregate byte budget
    child.recordBytes(400);
    expect(limiter.snapshot()).toEqual({ activeCount: 1, activeBytes: 800, activeCompanies: 1 });
    expect(() => child.recordBytes(201)).toThrow(/spool capacity exceeded/);

    // Spoofed or cross-company tokens cannot bypass concurrency limits
    expect(() => limiter.acquire("company-a", "forged-token")).toThrow(/Too many concurrent record uploads/);
    expect(() => limiter.acquire("company-b", parent.token)).toThrow(/Too many concurrent record uploads/);

    child.release();
    expect(limiter.snapshot()).toEqual({ activeCount: 1, activeBytes: 400, activeCompanies: 1 });
    parent.release();
    expect(limiter.snapshot()).toEqual({ activeCount: 0, activeBytes: 0, activeCompanies: 0 });
  });

  it("keeps the shared slot occupied when the parent releases before the child finishes", () => {
    const limiter = createRecordUploadSpoolLimiter(() => ({
      maxConcurrent: 1,
      maxPerCompany: 1,
      maxTotalBytes: 1000,
    }));

    const parent = limiter.acquire("company-a");
    parent.recordBytes(300);
    const child = limiter.acquire("company-a", parent.token);
    child.recordBytes(300);

    // Parent times out and releases while HTTP route child is still uploading
    parent.release();
    expect(limiter.snapshot()).toEqual({ activeCount: 1, activeBytes: 300, activeCompanies: 1 });
    expect(() => limiter.acquire("company-a")).toThrow(/Too many concurrent record uploads/);
    expect(() => limiter.acquire("company-a", parent.token)).toThrow(/Too many concurrent record uploads/);

    // Once the child also finishes, the slot is freed
    child.release();
    expect(limiter.snapshot()).toEqual({ activeCount: 0, activeBytes: 0, activeCompanies: 0 });
    const next = limiter.acquire("company-a");
    next.release();
  });
});

describe("openWorkspaceUploadFile", () => {
  it("opens files larger than 10 MiB for streaming up to maxBytes while rejecting symlinks", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-dot-stream-"));
    try {
      const workspace = path.join(root, "workspace");
      const outside = path.join(root, "outside.bin");
      await writeFile(outside, "secret");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(workspace, { recursive: true });
      const bigFile = path.join(workspace, "clip.mp4");
      await writeFile(bigFile, Buffer.alloc(11 * 1024 * 1024, 0x33));
      await symlink(outside, path.join(workspace, "link.mp4"));

      const opened = await openWorkspaceUploadFile(workspace, "clip.mp4", 20 * 1024 * 1024);
      try {
        expect(opened.byteSize).toBe(11 * 1024 * 1024);
      } finally {
        await opened.handle.close();
      }

      await expect(
        openWorkspaceUploadFile(workspace, "clip.mp4", 10 * 1024 * 1024),
      ).rejects.toThrow("runner_bridge_file_size_limit");

      await expect(
        openWorkspaceUploadFile(workspace, "link.mp4", 20 * 1024 * 1024),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
