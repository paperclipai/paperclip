import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  copyLocalEncryptedCipherKey,
  createLocalEncryptedCipher,
} from "../../secrets/local-encrypted-provider.js";
import { SecretProviderClientError } from "../../secrets/types.js";
import {
  decryptNativeRunnerCheckpointPart,
  decryptNativeRunnerCheckpointParts,
  encryptNativeRunnerCheckpointParts,
} from "./native-runner-checkpoint.js";
import {
  checkpointCryptoPoolLoad,
  decryptCheckpointPartsOffThread,
} from "./native-runner-checkpoint-crypto-pool.js";

const DEFLATE_MAGIC = Buffer.from([0x50, 0x43, 0x5a, 0x01]);

describe("native runner checkpoint off-thread crypto pool", () => {
  const originalKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;

  beforeAll(() => {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY ??= randomBytes(32).toString("base64");
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    } else {
      process.env.PAPERCLIP_SECRETS_MASTER_KEY = originalKey;
    }
    process.env.PAPERCLIP_SECRETS_MASTER_KEY ??= randomBytes(32).toString("base64");
    expect(checkpointCryptoPoolLoad()).toEqual({ running: 0, waiting: 0 });
  });

  const makeBinding = () => ({
    companyId: randomUUID(),
    issueId: randomUUID(),
    runId: randomUUID(),
  });

  it("round-trips small, compressible, incompressible, and legacy uncompressed parts with identical wire format", async () => {
    const binding = makeBinding();
    const small = "{}";
    const compressible = JSON.stringify({ payload: "checkpoint-segment-".repeat(2_000) });
    const incompressible = randomBytes(512).toString("base64");

    const records = new Map<string, string>([
      ["header", small],
      ["command:1", compressible],
      ["event:1", incompressible],
    ]);

    const encrypted = await encryptNativeRunnerCheckpointParts(binding, records);
    expect(encrypted).toHaveLength(3);

    const readCipher = createLocalEncryptedCipher("read");

    // Verify wire compatibility with synchronous local_encrypted decryption + inflate.
    const compressedRow = encrypted.find(row => row.part === "command:1")!;
    const rawCompressed = readCipher.decryptBytes(compressedRow.material);
    expect(rawCompressed.subarray(0, 4).equals(DEFLATE_MAGIC)).toBe(true);
    const parsedEnvelope = JSON.parse(
      inflateRawSync(rawCompressed.subarray(4)).toString("utf8"),
    ) as Record<string, unknown>;
    expect(parsedEnvelope).toEqual({
      companyId: binding.companyId,
      issueId: binding.issueId,
      runId: binding.runId,
      part: "command:1",
      contents: compressible,
    });

    // Also include a legacy uncompressed part written directly via cipher.encrypt.
    const writeCipher = createLocalEncryptedCipher("write");
    const legacyRow = {
      part: "event:2",
      material: writeCipher.encrypt(
        JSON.stringify({
          companyId: binding.companyId,
          issueId: binding.issueId,
          runId: binding.runId,
          part: "event:2",
          contents: "legacy-uncompressed",
        }),
      ),
    };

    const decrypted = await decryptNativeRunnerCheckpointParts(readCipher, binding, [
      ...encrypted,
      legacyRow,
    ]);
    expect(decrypted.get("header")).toBe(small);
    expect(decrypted.get("command:1")).toBe(compressible);
    expect(decrypted.get("event:1")).toBe(incompressible);
    expect(decrypted.get("event:2")).toBe("legacy-uncompressed");

    const single = await decryptNativeRunnerCheckpointPart(
      readCipher,
      binding,
      "command:1",
      compressedRow.material,
    );
    expect(single).toBe(compressible);
  });

  it("preserves exact error classes and messages for invalid material, wrong key, tampering, binding mismatch, and corrupt deflate", async () => {
    const binding = makeBinding();
    const readCipher = createLocalEncryptedCipher("read");
    const writeCipher = createLocalEncryptedCipher("write");

    await expect(
      decryptNativeRunnerCheckpointPart(readCipher, binding, "header", { scheme: "bad" }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof SecretProviderClientError
        && error.code === "provider_unavailable"
        && error.provider === "local_encrypted"
        && error.message.includes("Invalid local_encrypted secret material")
      );
    });

    const encrypted = await encryptNativeRunnerCheckpointParts(
      binding,
      new Map([["header", "{\"ok\":true}"]]),
    );
    const row = encrypted[0]!;

    // Tampered tag -> SecretProviderClientError with matching key fingerprint.
    const key = copyLocalEncryptedCipherKey(readCipher)!;
    const expectedFingerprint = createHash("sha256").update(key).digest("hex").slice(0, 12);
    key.fill(0);
    const tamperedMaterial = {
      ...row.material,
      tag: randomBytes(16).toString("base64"),
    };
    await expect(
      decryptNativeRunnerCheckpointPart(readCipher, binding, "header", tamperedMaterial),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof SecretProviderClientError
        && error.code === "provider_unavailable"
        && error.message.includes(`master key fingerprint: ${expectedFingerprint}`)
      );
    });

    // Binding mismatch (different runId).
    await expect(
      decryptNativeRunnerCheckpointPart(
        readCipher,
        { ...binding, runId: randomUUID() },
        "header",
        row.material,
      ),
    ).rejects.toThrow("native_runner_checkpoint_binding_mismatch");

    // Corrupt deflate payload with valid AES-GCM authentication.
    const badDeflateMaterial = writeCipher.encryptBytes(
      Buffer.concat([DEFLATE_MAGIC, Buffer.from("not-valid-deflate")]),
    );
    await expect(
      decryptNativeRunnerCheckpointPart(readCipher, binding, "header", badDeflateMaterial),
    ).rejects.toThrow();

    // Oversized inflate payload exceeds maxOutputLength.
    const huge = deflateRawSync(Buffer.alloc(256 * 1024, 0x61));
    const hugeMaterial = writeCipher.encryptBytes(Buffer.concat([DEFLATE_MAGIC, huge]));
    const poolKey = copyLocalEncryptedCipherKey(readCipher)!;
    const keptKey = Buffer.from(poolKey);
    try {
      await expect(
        decryptCheckpointPartsOffThread({
          key: poolKey,
          binding,
          parts: [{ part: "header", material: hugeMaterial }],
          maxOutputLength: 1024,
        }),
      ).rejects.toThrow();
      // Caller's key buffer stays intact for the caller to zeroize.
      expect(Buffer.from(poolKey).equals(keptKey)).toBe(true);
    } finally {
      poolKey.fill(0);
    }

    // Invalid JSON inside authenticated envelope -> SyntaxError.
    const invalidJsonMaterial = writeCipher.encrypt("{not-json");
    await expect(
      decryptNativeRunnerCheckpointPart(readCipher, binding, "header", invalidJsonMaterial),
    ).rejects.toBeInstanceOf(SyntaxError);
  });

  it("falls back cleanly when given a custom cipher without an internal master key", async () => {
    const binding = makeBinding();
    const realCipher = createLocalEncryptedCipher("write");
    const envelope = JSON.stringify({
      companyId: binding.companyId,
      issueId: binding.issueId,
      runId: binding.runId,
      part: "header",
      contents: "{\"fallback\":true}",
    });
    const material = realCipher.encrypt(envelope);
    const customCipher = {
      encrypt: realCipher.encrypt,
      encryptBytes: realCipher.encryptBytes,
      decrypt: realCipher.decrypt,
      decryptBytes: realCipher.decryptBytes,
    } as ReturnType<typeof createLocalEncryptedCipher>;

    const result = await decryptNativeRunnerCheckpointParts(customCipher, binding, [
      { part: "header", material },
    ]);
    expect(result.get("header")).toBe("{\"fallback\":true}");
  });

  it("keeps the main event loop responsive separately during public encrypt and decrypt calls", async () => {
    const binding = makeBinding();
    const records = new Map<string, string>();
    for (let i = 0; i < 40; i += 1) {
      records.set(`event:${i}`, JSON.stringify({ i, body: `segment-${i}-`.repeat(6_000) }));
    }

    const countImmediatesDuring = async <T>(fn: () => Promise<T>): Promise<{ result: T; ticks: number }> => {
      let ticks = 0;
      let active = true;
      const tick = () => {
        if (!active) return;
        ticks += 1;
        setImmediate(tick);
      };
      setImmediate(tick);
      try {
        const result = await fn();
        return { result, ticks };
      } finally {
        active = false;
      }
    };

    const { result: encrypted, ticks: encryptTicks } = await countImmediatesDuring(() =>
      encryptNativeRunnerCheckpointParts(binding, records),
    );
    expect(encrypted).toHaveLength(40);
    expect(encryptTicks).toBeGreaterThanOrEqual(2);

    const { result: decrypted, ticks: decryptTicks } = await countImmediatesDuring(() =>
      decryptNativeRunnerCheckpointParts(createLocalEncryptedCipher("read"), binding, encrypted),
    );
    expect(decrypted.size).toBe(40);
    expect(decrypted.get("event:39")).toBe(records.get("event:39"));
    expect(decryptTicks).toBeGreaterThanOrEqual(2);
  });
});
