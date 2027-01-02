import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileCryptoPoolLoad } from "../../storage/file-crypto-pool.js";
import {
  fileDigest,
  MAX_NATIVE_PROVIDER_ARTIFACT_BYTES,
} from "./native-provider-artifact-files.js";

const sha256 = (bytes: Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("native provider artifact fileDigest", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pc-provider-artifact-files-"));
  });

  afterEach(async () => {
    expect(fileCryptoPoolLoad()).toEqual({ running: 0, waiting: 0 });
    await rm(root, { recursive: true, force: true });
  });

  it("digests files off-thread with identical SHA-256 and byte size while keeping the event loop responsive", async () => {
    const payload = randomBytes(8 * 1024 * 1024 + 137);
    const filePath = join(root, "binary.bin");
    await writeFile(filePath, payload);

    let immediateTicks = 0;
    let active = true;
    const tick = () => {
      if (!active) return;
      immediateTicks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    try {
      const actual = await fileDigest(filePath);
      expect(actual).toEqual({
        sha256: sha256(payload),
        byteSize: payload.length,
      });
    } finally {
      active = false;
    }
    expect(immediateTicks).toBeGreaterThanOrEqual(1);
  });

  it("rejects symlinks, directories, oversized files, and aborted signals", async () => {
    const target = join(root, "target.bin");
    await writeFile(target, "hello");
    const link = join(root, "link.bin");
    await symlink(target, link);

    await expect(fileDigest(link)).rejects.toThrow(
      "native_provider_artifacts_file_unsafe",
    );
    await expect(fileDigest(root)).rejects.toThrow(
      "native_provider_artifacts_file_unsafe",
    );

    const oversized = join(root, "oversized.bin");
    const handle = await open(oversized, "wx", 0o600);
    try {
      await handle.truncate(MAX_NATIVE_PROVIDER_ARTIFACT_BYTES + 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    await expect(fileDigest(oversized)).rejects.toThrow(
      "native_provider_artifacts_size_limit",
    );

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(fileDigest(target, controller.signal)).rejects.toThrow(
      "cancelled",
    );
  });
});
