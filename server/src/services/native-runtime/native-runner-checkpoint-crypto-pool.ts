import { Worker } from "node:worker_threads";
import { badRequest } from "../../errors.js";
import { SecretProviderClientError, type StoredSecretVersionMaterial } from "../../secrets/types.js";
import { nativeRunnerCheckpointError } from "../../vendor/paperclip-runner/index.js";

/**
 * Off-thread AES-256-GCM + raw deflate/inflate + JSON envelope processing for
 * native runner checkpoints.
 *
 * Kept separate from `file-crypto-pool.ts` so multi-hundred-megabyte workspace
 * snapshot and provider-artifact jobs never head-of-line block checkpoint
 * saves or loads.
 */
export const CHECKPOINT_CRYPTO_WORKER_LIMIT = 2;

export interface CheckpointCryptoBinding {
  readonly companyId: string;
  readonly issueId: string;
  readonly runId: string;
}

export interface CheckpointDecryptPartInput {
  readonly part: string;
  readonly material: Record<string, unknown>;
}

export interface CheckpointDecryptPartsRequest {
  readonly key: Uint8Array;
  readonly binding: CheckpointCryptoBinding;
  readonly parts: readonly CheckpointDecryptPartInput[];
  readonly maxOutputLength: number;
}

export interface CheckpointEncryptPartInput {
  readonly part: string;
  readonly contents: string;
}

export interface CheckpointEncryptPartsRequest {
  readonly key: Uint8Array;
  readonly binding: CheckpointCryptoBinding;
  readonly parts: readonly CheckpointEncryptPartInput[];
  readonly minDeflateBytes: number;
}

export interface EncryptedCheckpointPartRow {
  companyId: string;
  issueId: string;
  runId: string;
  part: string;
  material: StoredSecretVersionMaterial;
}

type Job =
  | {
      kind: "decrypt";
      key: Uint8Array;
      binding: CheckpointCryptoBinding;
      parts: readonly CheckpointDecryptPartInput[];
      maxOutputLength: number;
    }
  | {
      kind: "encrypt";
      key: Uint8Array;
      binding: CheckpointCryptoBinding;
      parts: readonly CheckpointEncryptPartInput[];
      minDeflateBytes: number;
    };

type WorkerRequest = { id: number; job: Job };

type WorkerError =
  | { kind: "provider_unavailable"; message: string; badRequest?: boolean }
  | { kind: "binding_mismatch" }
  | { kind: "error"; name?: string; message: string; code?: string; errno?: number };

type WorkerReply = {
  id: number;
  result?: unknown;
  error?: WorkerError;
};

/**
 * Standalone worker program sent as source text; uses only its `require`
 * argument and JavaScript built-ins.
 */
function checkpointCryptoWorker(require: NodeJS.Require): void {
  const { parentPort } = require("node:worker_threads") as typeof import("node:worker_threads");
  const crypto = require("node:crypto") as typeof import("node:crypto");
  const zlib = require("node:zlib") as typeof import("node:zlib");

  const DEFLATE_MAGIC = Buffer.from([0x50, 0x43, 0x5a, 0x01]);
  const bytes = (value: Uint8Array) => Buffer.from(value.buffer, value.byteOffset, value.byteLength);

  class WorkerTaggedError extends Error {
    readonly payload: WorkerError;
    constructor(payload: WorkerError) {
      super(payload.kind === "binding_mismatch" ? "native_runner_checkpoint_binding_mismatch" : payload.message);
      this.payload = payload;
    }
  }

  const hasDeflateMagic = (raw: Buffer): boolean =>
    raw.length > DEFLATE_MAGIC.length
    && raw[0] === DEFLATE_MAGIC[0]
    && raw[1] === DEFLATE_MAGIC[1]
    && raw[2] === DEFLATE_MAGIC[2]
    && raw[3] === DEFLATE_MAGIC[3];

  const run = (job: Job): unknown => {
    const key = bytes(job.key);
    try {
      if (job.kind === "decrypt") {
        const results: Array<[string, string]> = new Array(job.parts.length);
        for (let i = 0; i < job.parts.length; i += 1) {
          const item = job.parts[i]!;
          const material = item.material;
          if (
            !material
            || typeof material !== "object"
            || material.scheme !== "local_encrypted_v1"
            || typeof material.iv !== "string"
            || typeof material.tag !== "string"
            || typeof material.ciphertext !== "string"
          ) {
            throw new WorkerTaggedError({
              kind: "provider_unavailable",
              message: "Invalid local_encrypted secret material",
              badRequest: true,
            });
          }

          let raw: Buffer;
          try {
            const iv = Buffer.from(material.iv, "base64");
            const tag = Buffer.from(material.tag, "base64");
            const ciphertext = Buffer.from(material.ciphertext, "base64");
            const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
            decipher.setAuthTag(tag);
            const decrypted = decipher.update(ciphertext);
            const final = decipher.final();
            raw = final.length === 0 ? decrypted : Buffer.concat([decrypted, final]);
          } catch (err) {
            const keyFingerprint = crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);
            throw new WorkerTaggedError({
              kind: "provider_unavailable",
              message:
                `Secret decryption failed (master key fingerprint: ${keyFingerprint}). `
                + `This usually means the master key does not match the key used to encrypt the secret. `
                + `Original error: ${err instanceof Error ? err.message : String(err)}`,
            });
          }

          const envelopeJson = hasDeflateMagic(raw)
            ? zlib.inflateRawSync(raw.subarray(DEFLATE_MAGIC.length), { maxOutputLength: job.maxOutputLength }).toString("utf8")
            : raw.toString("utf8");

          const envelope = JSON.parse(envelopeJson) as Record<string, unknown> | null;
          if (
            !envelope
            || typeof envelope !== "object"
            || envelope.companyId !== job.binding.companyId
            || envelope.issueId !== job.binding.issueId
            || envelope.runId !== job.binding.runId
            || envelope.part !== item.part
            || typeof envelope.contents !== "string"
          ) {
            throw new WorkerTaggedError({ kind: "binding_mismatch" });
          }

          results[i] = [item.part, envelope.contents];
        }
        return results;
      }

      const rows: EncryptedCheckpointPartRow[] = new Array(job.parts.length);
      for (let i = 0; i < job.parts.length; i += 1) {
        const item = job.parts[i]!;
        const plain = Buffer.from(
          JSON.stringify({
            companyId: job.binding.companyId,
            issueId: job.binding.issueId,
            runId: job.binding.runId,
            part: item.part,
            contents: item.contents,
          }),
          "utf8",
        );
        let encoded = plain;
        if (plain.length >= job.minDeflateBytes) {
          const deflated = zlib.deflateRawSync(plain);
          if (deflated.length + DEFLATE_MAGIC.length < plain.length) {
            encoded = Buffer.concat([DEFLATE_MAGIC, deflated]);
          }
        }
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        const encrypted = cipher.update(encoded);
        const final = cipher.final();
        const ciphertext = final.length === 0 ? encrypted : Buffer.concat([encrypted, final]);
        const tag = cipher.getAuthTag();
        rows[i] = {
          companyId: job.binding.companyId,
          issueId: job.binding.issueId,
          runId: job.binding.runId,
          part: item.part,
          material: {
            scheme: "local_encrypted_v1",
            iv: iv.toString("base64"),
            tag: tag.toString("base64"),
            ciphertext: ciphertext.toString("base64"),
          },
        };
      }
      return rows;
    } finally {
      key.fill(0);
    }
  };

  parentPort!.on("message", (request: WorkerRequest) => {
    try {
      const result = run(request.job);
      parentPort!.postMessage({ id: request.id, result } satisfies WorkerReply);
    } catch (error) {
      if (error instanceof WorkerTaggedError) {
        parentPort!.postMessage({ id: request.id, error: error.payload } satisfies WorkerReply);
        return;
      }
      const failure = error as NodeJS.ErrnoException;
      parentPort!.postMessage({
        id: request.id,
        error: {
          kind: "error",
          name: failure?.name,
          message: String(failure?.message ?? error),
          code: failure?.code,
          errno: failure?.errno,
        },
      } satisfies WorkerReply);
    }
  });
}

const WORKER_SOURCE = `const __name = value => value;\n(${checkpointCryptoWorker.toString()})(require);`;

type Pending = {
  id: number;
  job: Job;
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
};

const queue: Pending[] = [];
const idle: Worker[] = [];
const running = new Map<Worker, Pending>();
let nextId = 0;

function eraseKey(job: Job) {
  if (job.key.byteLength > 0) job.key.fill(0);
}

function reconstructError(error: WorkerError): Error {
  if (error.kind === "binding_mismatch") {
    return nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
  }
  if (error.kind === "provider_unavailable") {
    const cause = error.badRequest ? badRequest(error.message) : new Error(error.message);
    return new SecretProviderClientError({
      code: "provider_unavailable",
      provider: "local_encrypted",
      operation: "resolveVersion",
      message: error.message,
      cause,
    });
  }
  const reconstructed = error.name === "SyntaxError" ? new SyntaxError(error.message) : new Error(error.message);
  if (error.name) reconstructed.name = error.name;
  if (error.code !== undefined) (reconstructed as NodeJS.ErrnoException).code = error.code;
  if (error.errno !== undefined) (reconstructed as NodeJS.ErrnoException).errno = error.errno;
  return reconstructed;
}

function release(worker: Worker, healthy: boolean) {
  running.delete(worker);
  if (healthy) {
    worker.unref();
    idle.push(worker);
  } else {
    void worker.terminate();
  }
  dispatch();
}

function spawn(): Worker {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
  });
  const fail = (error: Error) => {
    const index = idle.indexOf(worker);
    if (index >= 0) idle.splice(index, 1);
    const pending = running.get(worker);
    if (!pending && index < 0) return;
    if (pending) {
      eraseKey(pending.job);
      pending.reject(error);
    }
    release(worker, false);
  };
  worker.on("message", (reply: WorkerReply) => {
    const pending = running.get(worker);
    if (!pending || pending.id !== reply.id) return;
    eraseKey(pending.job);
    if (reply.error) pending.reject(reconstructError(reply.error));
    else pending.resolve(reply.result);
    release(worker, true);
  });
  worker.on("error", fail);
  worker.on("exit", () => fail(new Error("checkpoint_crypto_worker_exited")));
  return worker;
}

function dispatch() {
  while (queue.length && (idle.length || running.size < CHECKPOINT_CRYPTO_WORKER_LIMIT)) {
    const pending = queue.shift()!;
    let worker: Worker;
    try {
      worker = idle.pop() ?? spawn();
    } catch (error) {
      eraseKey(pending.job);
      pending.reject(error);
      continue;
    }
    worker.ref();
    running.set(worker, pending);
    try {
      worker.postMessage(
        { id: pending.id, job: pending.job } satisfies WorkerRequest,
        [pending.job.key.buffer as ArrayBuffer],
      );
    } catch (error) {
      eraseKey(pending.job);
      pending.reject(error);
      release(worker, false);
    }
  }
}

function submit<T>(job: Job): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push({ id: nextId++, job, resolve: resolve as (result: unknown) => void, reject });
    dispatch();
  });
}

const exact = (value: Uint8Array) => new Uint8Array(value);

/** Jobs running and waiting right now. */
export function checkpointCryptoPoolLoad() {
  return { running: running.size, waiting: queue.length };
}

/** The worker erases its copy of `key`; the caller's stays the caller's to erase. */
export function decryptCheckpointPartsOffThread(
  request: CheckpointDecryptPartsRequest,
): Promise<Array<[string, string]>> {
  if (request.parts.length === 0) return Promise.resolve([]);
  return submit({
    kind: "decrypt",
    key: exact(request.key),
    binding: request.binding,
    parts: request.parts,
    maxOutputLength: request.maxOutputLength,
  });
}

/** The worker erases its copy of `key`; the caller's stays the caller's to erase. */
export function encryptCheckpointPartsOffThread(
  request: CheckpointEncryptPartsRequest,
): Promise<EncryptedCheckpointPartRow[]> {
  if (request.parts.length === 0) return Promise.resolve([]);
  return submit({
    kind: "encrypt",
    key: exact(request.key),
    binding: request.binding,
    parts: request.parts,
    minDeflateBytes: request.minDeflateBytes,
  });
}
