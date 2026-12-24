import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  isVideoAttachmentContentType,
  MAX_ATTACHMENT_BYTES,
  MAX_BUFFERED_ATTACHMENT_BYTES,
  MAX_VIDEO_ATTACHMENT_BYTES,
} from "../../attachment-types.js";
import type { NativeRunnerAttachmentStager } from "./native-runner-file-handoff.js";

const REMOTE_STREAM_CHUNK_BYTES = 2 * 1024 * 1024;
const REMOTE_ATTACHMENT_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-m4v": ".m4v",
  "video/3gpp": ".3gp",
};

const STAGE = String.raw`
const fs = require('node:fs/promises');
const { constants: C } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const fail = () => { throw new Error('attachment_staging_failed'); };
const hashHandle = async (handle, expectedSize) => {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, expectedSize)));
  let offset = 0;
  while (offset < expectedSize) {
    const toRead = Math.min(buf.length, expectedSize - offset);
    const { bytesRead } = await handle.read(buf, 0, toRead, offset);
    if (!bytesRead) fail();
    hash.update(buf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest('hex');
};
(async () => {
  const i = JSON.parse(process.argv[1]);
  if (process.platform !== 'linux') fail();
  const dirs = [];
  let file, owned = false;
  try {
    let dir = await fs.open('/', C.O_RDONLY | C.O_DIRECTORY); dirs.push(dir);
    for (const part of i.root.split('/').filter(Boolean)) {
      dir = await fs.open('/proc/self/fd/' + dir.fd + '/' + part, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      dirs.push(dir);
    }
    for (const part of ['.paperclip-inbound', i.slot]) {
      const name = '/proc/self/fd/' + dir.fd + '/' + part;
      if (i.phase === 'stage' || i.phase === 'init') await fs.mkdir(name, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
      try { dir = await fs.open(name, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW); }
      catch (e) { if (i.phase === 'cleanup' && e.code === 'ENOENT') { process.stdout.write('{}'); return; } throw e; }
      dirs.push(dir);
    }
    const parent = '/proc/self/fd/' + dir.fd;
    const expected = path.join(i.root, '.paperclip-inbound', i.slot);
    const checkParent = async () => { if (await fs.realpath(parent) !== expected) fail(); };
    await checkParent();
    const target = parent + '/' + i.filename;
    if (i.phase === 'stage') {
      const chunks = []; let size = 0;
      for await (const chunk of process.stdin) { size += chunk.length; if (size > 4 * Math.ceil(i.size / 3)) fail(); chunks.push(chunk); }
      const encoded = Buffer.concat(chunks).toString();
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length !== i.size || bytes.toString('base64') !== encoded || createHash('sha256').update(bytes).digest('hex') !== i.sha256) fail();
      file = await fs.open(target, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      owned = true;
      await file.writeFile(bytes); await file.sync();
      if (await hashHandle(file, bytes.length) !== i.sha256) fail();
      const stat = await file.stat({ bigint: true });
      const at = await fs.lstat(target, { bigint: true });
      await checkParent();
      if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(i.size) || stat.dev !== at.dev || stat.ino !== at.ino) fail();
      process.stdout.write(JSON.stringify({ dev: String(stat.dev), ino: String(stat.ino) }));
      owned = false;
    } else if (i.phase === 'init') {
      file = await fs.open(target, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      owned = true;
      const stat = await file.stat({ bigint: true });
      const at = await fs.lstat(target, { bigint: true });
      await checkParent();
      if (!stat.isFile() || stat.nlink !== 1n || stat.size !== 0n || stat.dev !== at.dev || stat.ino !== at.ino) fail();
      process.stdout.write(JSON.stringify({ dev: String(stat.dev), ino: String(stat.ino) }));
      owned = false;
    } else if (i.phase === 'append') {
      const chunks = []; let size = 0;
      for await (const chunk of process.stdin) { size += chunk.length; if (size > 4 * Math.ceil(i.chunkSize / 3)) fail(); chunks.push(chunk); }
      const encoded = Buffer.concat(chunks).toString();
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length !== i.chunkSize || bytes.toString('base64') !== encoded || createHash('sha256').update(bytes).digest('hex') !== i.chunkSha256) fail();
      file = await fs.open(target, C.O_RDWR | C.O_NOFOLLOW);
      const stat = await file.stat({ bigint: true });
      const at = await fs.lstat(target, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || !i.identity || String(stat.dev) !== i.identity.dev || String(stat.ino) !== i.identity.ino || stat.dev !== at.dev || stat.ino !== at.ino || stat.size !== BigInt(i.offset)) fail();
      let written = 0;
      while (written < bytes.length) {
        const { bytesWritten } = await file.write(bytes, written, bytes.length - written, i.offset + written);
        if (!bytesWritten) fail();
        written += bytesWritten;
      }
      await checkParent();
      process.stdout.write(JSON.stringify({ dev: String(stat.dev), ino: String(stat.ino) }));
    } else if (i.phase === 'finalize') {
      file = await fs.open(target, C.O_RDWR | C.O_NOFOLLOW);
      await file.sync();
      const stat = await file.stat({ bigint: true });
      const at = await fs.lstat(target, { bigint: true });
      await checkParent();
      if (!stat.isFile() || stat.nlink !== 1n || !i.identity || String(stat.dev) !== i.identity.dev || String(stat.ino) !== i.identity.ino || stat.dev !== at.dev || stat.ino !== at.ino || stat.size !== BigInt(i.size)) fail();
      if (await hashHandle(file, i.size) !== i.sha256) fail();
      process.stdout.write(JSON.stringify({ dev: String(stat.dev), ino: String(stat.ino) }));
    } else if (i.phase === 'cleanup') {
      try { file = await fs.open(target, C.O_RDWR | C.O_NOFOLLOW | C.O_NONBLOCK); }
      catch (e) { if (e.code === 'ENOENT') { process.stdout.write('{}'); return; } throw e; }
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) fail();
      if (i.identity) {
        if (String(stat.dev) !== i.identity.dev || String(stat.ino) !== i.identity.ino) fail();
      } else if (stat.size !== 0n) {
        if (stat.size !== BigInt(i.size) || await hashHandle(file, i.size) !== i.sha256) fail();
      }
      await checkParent();
      await file.truncate(0); await file.sync();
      process.stdout.write('{}');
    } else fail();
  } finally {
    try { if (owned && file) { await file.truncate(0); await file.sync(); } }
    finally { if (file) await file.close(); for (const d of dirs.reverse()) await d.close(); }
  }
})().catch(() => { process.stderr.write('attachment_staging_failed'); process.exitCode = 1; });
`;

export function createRemoteAttachmentStager(
  workspaceRoot: string,
  runner: Pick<CommandManagedRuntimeRunner, "execute">,
): NativeRunnerAttachmentStager & { close(): Promise<void> } {
  const cleanups = new Set<() => Promise<void>>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  const assertWorkspaceRoot = () => {
    if (!posix.isAbsolute(workspaceRoot) || posix.normalize(workspaceRoot) !== workspaceRoot
      || /[\u0000-\u001f\u007f\\]/u.test(workspaceRoot) || workspaceRoot === "/") {
      throw new Error("paperclip_runner_attachment_staging_path_denied");
    }
  };
  const write: NativeRunnerAttachmentStager = async ({ body, contentType }) => {
    if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
    assertWorkspaceRoot();
    if (body.length > MAX_BUFFERED_ATTACHMENT_BYTES) throw new Error("paperclip_runner_attachment_staging_path_denied");
    const slot = `remote-${randomUUID()}`;
    const filename = `content${REMOTE_ATTACHMENT_EXTENSIONS[contentType ?? ""] ?? ""}`;
    const sha256 = createHash("sha256").update(body).digest("hex");
    let identity: { dev: string; ino: string } | undefined;
    const run = async (phase: "stage" | "cleanup") => {
      const result = await runner.execute({
        command: "node", args: ["--input-type=commonjs", "-e", STAGE,
          JSON.stringify({ root: workspaceRoot, slot, filename, size: body.length, sha256, phase, identity })],
        cwd: workspaceRoot, env: { NODE_OPTIONS: "", NODE_PATH: "" },
        stdin: phase === "stage" ? body.toString("base64") : undefined,
        timeoutMs: 30_000, bypassSession: true,
      }).catch(() => { throw new Error("paperclip_runner_attachment_staging_failed"); });
      if (result.timedOut || result.exitCode !== 0) throw new Error("paperclip_runner_attachment_staging_failed");
      try { return JSON.parse(result.stdout) as { dev?: string; ino?: string }; }
      catch { throw new Error("paperclip_runner_attachment_staging_failed"); }
    };
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      await run("cleanup");
      cleaned = true;
      cleanups.delete(cleanup);
    };
    cleanups.add(cleanup);
    try {
      const result = await run("stage");
      if (typeof result.dev !== "string" || typeof result.ino !== "string"
        || !/^\d+$/.test(result.dev) || !/^\d+$/.test(result.ino)) throw new Error("paperclip_runner_attachment_staging_failed");
      identity = { dev: result.dev, ino: result.ino };
      if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
      return { workspaceRelativePath: `.paperclip-inbound/${slot}/${filename}`, cleanup };
    } catch {
      await cleanup();
      throw new Error("paperclip_runner_attachment_staging_failed");
    }
  };
  const writeStream = async ({
    stream,
    byteSize,
    sha256,
    contentType,
  }: {
    stream: Readable;
    byteSize: number;
    sha256: string;
    contentType?: string;
  }) => {
    if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
    assertWorkspaceRoot();
    const maxBytes = contentType && isVideoAttachmentContentType(contentType)
      ? MAX_VIDEO_ATTACHMENT_BYTES
      : MAX_ATTACHMENT_BYTES;
    if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > maxBytes) {
      throw new Error("paperclip_runner_attachment_staging_path_denied");
    }
    const normalizedSha256 = sha256.toLowerCase();
    const slot = `remote-${randomUUID()}`;
    const filename = `content${REMOTE_ATTACHMENT_EXTENSIONS[contentType ?? ""] ?? ""}`;
    let identity: { dev: string; ino: string } | undefined;
    const run = async (
      phase: "init" | "append" | "finalize" | "cleanup",
      extra?: { offset?: number; chunk?: Buffer },
    ) => {
      const chunk = extra?.chunk;
      const result = await runner.execute({
        command: "node",
        args: ["--input-type=commonjs", "-e", STAGE, JSON.stringify({
          root: workspaceRoot,
          slot,
          filename,
          size: byteSize,
          sha256: normalizedSha256,
          phase,
          identity,
          ...(chunk ? {
            offset: extra?.offset,
            chunkSize: chunk.length,
            chunkSha256: createHash("sha256").update(chunk).digest("hex"),
          } : {}),
        })],
        cwd: workspaceRoot,
        env: { NODE_OPTIONS: "", NODE_PATH: "" },
        stdin: chunk ? chunk.toString("base64") : undefined,
        timeoutMs: 30_000,
        bypassSession: true,
      }).catch(() => { throw new Error("paperclip_runner_attachment_staging_failed"); });
      if (result.timedOut || result.exitCode !== 0) throw new Error("paperclip_runner_attachment_staging_failed");
      try { return JSON.parse(result.stdout) as { dev?: string; ino?: string }; }
      catch { throw new Error("paperclip_runner_attachment_staging_failed"); }
    };
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      await run("cleanup");
      cleaned = true;
      cleanups.delete(cleanup);
    };
    cleanups.add(cleanup);
    try {
      const initResult = await run("init");
      if (typeof initResult.dev !== "string" || typeof initResult.ino !== "string"
        || !/^\d+$/.test(initResult.dev) || !/^\d+$/.test(initResult.ino)) {
        throw new Error("paperclip_runner_attachment_staging_failed");
      }
      identity = { dev: initResult.dev, ino: initResult.ino };
      const fullHash = createHash("sha256");
      let offset = 0;
      let pendingChunks: Buffer[] = [];
      let pendingBytes = 0;
      const flushChunk = async (chunk: Buffer) => {
        if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
        await run("append", { offset, chunk });
        fullHash.update(chunk);
        offset += chunk.length;
      };
      for await (const raw of stream) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (offset + pendingBytes + buf.length > byteSize) {
          throw new Error("paperclip_runner_attachment_staging_failed");
        }
        pendingChunks.push(buf);
        pendingBytes += buf.length;
        while (pendingBytes >= REMOTE_STREAM_CHUNK_BYTES) {
          const combined = Buffer.concat(pendingChunks);
          const slice = combined.subarray(0, REMOTE_STREAM_CHUNK_BYTES);
          const rest = combined.subarray(REMOTE_STREAM_CHUNK_BYTES);
          pendingChunks = rest.length > 0 ? [rest] : [];
          pendingBytes = rest.length;
          await flushChunk(slice);
        }
      }
      if (pendingBytes > 0) {
        await flushChunk(Buffer.concat(pendingChunks));
      }
      if (offset !== byteSize || fullHash.digest("hex") !== normalizedSha256) {
        throw new Error("paperclip_runner_attachment_staging_failed");
      }
      await run("finalize");
      if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
      return { workspaceRelativePath: `.paperclip-inbound/${slot}/${filename}`, cleanup };
    } catch (error) {
      await cleanup().catch(() => undefined);
      if (error instanceof Error && error.message === "paperclip_runner_attachment_staging_scope_closed") {
        throw error;
      }
      throw new Error("paperclip_runner_attachment_staging_failed");
    } finally {
      stream.destroy();
    }
  };
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise)).catch(() => undefined);
    return promise;
  };
  const stage: NativeRunnerAttachmentStager = Object.assign(
    (input: { body: Buffer; contentType?: string }) => track(write(input)),
    {
      stageStream: (input: { stream: Readable; byteSize: number; sha256: string; contentType?: string }) =>
        track(writeStream(input)),
    },
  );
  return Object.assign(stage, { close: async () => {
    closed = true;
    await Promise.allSettled([...pending]);
    const results = await Promise.allSettled([...cleanups].map(cleanup => cleanup()));
    if (results.some(result => result.status === "rejected")) throw new Error("paperclip_runner_attachment_staging_cleanup_failed");
  } });
}
