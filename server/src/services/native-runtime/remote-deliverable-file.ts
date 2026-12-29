import { createHash } from "node:crypto";
import { open as openFile, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path, { posix } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";

import { MAX_BUFFERED_ATTACHMENT_BYTES } from "../../attachment-types.js";
import { badRequest, HttpError } from "../../errors.js";

export const MAX_REMOTE_DELIVERABLE_BYTES = MAX_BUFFERED_ATTACHMENT_BYTES;
export const REMOTE_FILE_STREAM_CHUNK_BYTES = 2 * 1024 * 1024;
const REMOTE_CHUNK_HEADER_OVERHEAD_BYTES = 1024;
const PREFIX = "paperclip_runner_file_handoff_";
const READ_TIMEOUT_MS = 10_000;
const CHUNK_READ_TIMEOUT_MS = 30_000;

/**
 * Computes a chunk size that fits inside `createNativeSshCommandRunner`'s
 * stdout limit (`4 * Math.ceil(MAX_REMOTE_DELIVERABLE_BYTES / 3)`), leaving
 * headroom for base64 expansion and the JSON metadata header line.
 */
export function defaultRemoteStreamChunkBytes(
  maxBytes: number,
  sshDeliverableLimitBytes = MAX_REMOTE_DELIVERABLE_BYTES,
): number {
  const sshMaxStdout = 4 * Math.ceil(Math.max(1, sshDeliverableLimitBytes) / 3);
  const maxRawForSsh = Math.max(
    1,
    Math.floor((Math.max(4, sshMaxStdout - REMOTE_CHUNK_HEADER_OVERHEAD_BYTES) * 3) / 4),
  );
  return Math.max(1, Math.min(REMOTE_FILE_STREAM_CHUNK_BYTES, maxRawForSsh, maxBytes));
}

export interface StreamedWorkspaceFile {
  filePath: string;
  filename: string;
  byteSize: number;
  sha256: string;
  cleanup: () => Promise<void>;
}

// Runs only in the server-bound remote workspace. No file is opened on the
// controller and no bytes are emitted until confinement and identity pass.
const READ_REMOTE_FILE = String.raw`
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const fail = code => { throw new Error('paperclip_runner_file_handoff_' + code); };

async function descriptorPath(fd) {
  if (process.platform !== 'darwin') return fs.realpath('/proc/self/fd/' + fd);
  const { spawnSync } = require('node:child_process');
  const lookup = spawnSync('/usr/bin/perl', ['-e', [
    'use strict; use warnings;',
    'use constant F_GETPATH => 50;',
    'open my $file, "<&=3" or die $!;',
    'my $path = chr(0) x 1024;',
    'defined fcntl($file, F_GETPATH, $path) or die $!;',
    'print unpack("Z*", $path);',
  ].join(' ')], { stdio: ['ignore', 'pipe', 'pipe', fd], env: {}, timeout: 2000, maxBuffer: 4096 });
  if (lookup.error || lookup.status !== 0 || !lookup.stdout?.length) throw new Error('Descriptor lookup failed');
  return new TextDecoder('utf-8', { fatal: true }).decode(lookup.stdout);
}
const same = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
};
async function noSymlinks(root, relative, missingCode) {
  let current = root;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch(error => {
      if (missingCode && error.code === 'ENOENT') fail(missingCode);
      throw error;
    });
    if (stat.isSymbolicLink()) fail('symlink_denied');
  }
}
(async () => {
  const input = JSON.parse(process.argv[1]);
  const root = await fs.realpath(input.workspaceRoot);
  if (!(await fs.stat(root)).isDirectory()) fail('path_denied');
  const relative = path.normalize(input.contentRef);
  const candidate = path.resolve(root, relative);
  if (!within(root, candidate)) fail('path_denied');
  await noSymlinks(root, relative, 'workspace_file_missing');
  const canonical = await fs.realpath(candidate);
  if (!within(root, canonical)) fail('path_denied');
  const pathBefore = await fs.lstat(canonical, { bigint: true });
  if (!pathBefore.isFile() || pathBefore.nlink !== 1n) fail('file_changed');
  const handle = await fs.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(input.byteSize) || !same(before, pathBefore)) fail('file_changed');
    const descriptor = await descriptorPath(handle.fd);
    if (!within(root, descriptor) || descriptor !== canonical) fail('path_denied');
    const body = Buffer.allocUnsafe(input.byteSize);
    let offset = 0;
    while (offset < body.length) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const overflow = await handle.read(Buffer.allocUnsafe(1), 0, 1, body.length);
    const after = await handle.stat({ bigint: true });
    const pathAfter = await fs.lstat(canonical, { bigint: true });
    const reopened = await fs.realpath(candidate);
    const rootAfter = await fs.realpath(input.workspaceRoot);
    await noSymlinks(root, relative);
    if (rootAfter !== root || descriptor !== reopened || after.nlink !== 1n || !same(before, after) ||
        pathAfter.isSymbolicLink() || !same(after, pathAfter) || offset !== input.byteSize || overflow.bytesRead) fail('file_changed');
    if (createHash('sha256').update(body).digest('hex') !== input.sha256) fail('hash_mismatch');
    await new Promise((resolve, reject) => process.stdout.write(body.toString('base64'), error => error ? reject(error) : resolve()));
  } finally { await handle.close(); }
})().catch(error => {
  const allowed = /^paperclip_runner_file_handoff_(path_denied|symlink_denied|file_changed|hash_mismatch|workspace_file_missing)$/;
  process.stderr.write(allowed.test(error.message) ? error.message : 'paperclip_runner_file_handoff_remote_read_failed');
  process.exitCode = 1;
});
`;

/** The caller supplies the authorized lease runner and remote workspace root. */
export async function readVerifiedRemoteWorkspaceFile(input: {
  runner: Pick<CommandManagedRuntimeRunner, "execute">;
  workspaceRoot: string;
  contentRef: string;
  byteSize: number;
  sha256: string;
}): Promise<Buffer> {
  const { workspaceRoot, contentRef, byteSize } = input;
  if (typeof workspaceRoot !== "string" || !posix.isAbsolute(workspaceRoot) || workspaceRoot.length > 4096 ||
      typeof contentRef !== "string" || !contentRef.trim() || contentRef.length > 2000 ||
      /[\u0000-\u001f\u007f]/u.test(workspaceRoot + contentRef) || posix.isAbsolute(contentRef) ||
      /^[a-z][a-z0-9+.-]*:/iu.test(contentRef) || contentRef.includes("\\")) {
    throw new Error(`${PREFIX}path_denied`);
  }
  const relative = posix.normalize(contentRef);
  if (relative === "." || relative === ".." || relative.startsWith("../")) throw new Error(`${PREFIX}path_denied`);
  if (!Number.isSafeInteger(byteSize) || byteSize <= 0 || byteSize > MAX_REMOTE_DELIVERABLE_BYTES) {
    throw new Error(`${PREFIX}size_denied`);
  }
  const sha256 = typeof input.sha256 === "string" ? input.sha256.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new Error(`${PREFIX}invalid_sha256`);
  const result = await input.runner.execute({
    command: "node",
    args: ["--input-type=commonjs", "-e", READ_REMOTE_FILE, JSON.stringify({ workspaceRoot, contentRef: relative, byteSize, sha256 })],
    cwd: workspaceRoot,
    env: { NODE_OPTIONS: "", NODE_PATH: "" },
    timeoutMs: READ_TIMEOUT_MS,
    bypassSession: true,
  }).catch(() => { throw new Error(`${PREFIX}remote_read_failed`); });
  if (result.timedOut) throw new Error(`${PREFIX}remote_read_timeout`);
  if (result.exitCode !== 0) {
    const code = [result.stderr.trim(), result.stdout.trim()].find((output) =>
      /^paperclip_runner_file_handoff_(path_denied|symlink_denied|file_changed|hash_mismatch|workspace_file_missing)$/u.test(output));
    if (code === `${PREFIX}workspace_file_missing`) {
      throw new Error(`${code}: Create or copy the file into get_workspace.cwd, then retry with a workspace-relative contentRef. AGENT_HOME is for personal instructions and memory.`);
    }
    throw new Error(code ?? `${PREFIX}remote_read_failed`);
  }
  const encoded = result.stdout;
  if (encoded.length !== 4 * Math.ceil(byteSize / 3)) throw new Error(`${PREFIX}size_denied`);
  const body = Buffer.from(encoded, "base64");
  if (body.length !== byteSize || body.toString("base64") !== encoded) throw new Error(`${PREFIX}size_denied`);
  if (createHash("sha256").update(body).digest("hex") !== sha256) throw new Error(`${PREFIX}hash_mismatch`);
  return body;
}

const REMOTE_CHUNK_PREFIX = "remote_workspace_file_";

const READ_REMOTE_FILE_CHUNK = String.raw`
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const fail = code => { throw new Error('remote_workspace_file_' + code); };
const identity = s => ({
  dev: s.dev.toString(),
  ino: s.ino.toString(),
  size: s.size.toString(),
  mtimeNs: s.mtimeNs.toString(),
  ctimeNs: s.ctimeNs.toString(),
});
const sameIdentity = (a, b) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
};
async function noSymlinks(root, relative, missingCode) {
  let current = root;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch(error => {
      if (missingCode && error.code === 'ENOENT') fail(missingCode);
      throw error;
    });
    if (stat.isSymbolicLink()) fail('symlink_denied');
  }
}
(async () => {
  const input = JSON.parse(process.argv[1]);
  const root = await fs.realpath(input.workspaceRoot);
  if (!(await fs.stat(root)).isDirectory()) fail('path_denied');
  const relative = path.normalize(input.relativePath);
  const candidate = path.resolve(root, relative);
  if (!within(root, candidate)) fail('path_denied');
  await noSymlinks(root, relative, 'missing');
  const canonical = await fs.realpath(candidate);
  if (!within(root, canonical)) fail('path_denied');
  const pathBefore = await fs.lstat(canonical, { bigint: true });
  if (!pathBefore.isFile() || pathBefore.nlink !== 1n) fail('changed');
  const handle = await fs.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    const beforeId = identity(before);
    const pathBeforeId = identity(pathBefore);
    if (!before.isFile() || before.nlink !== 1n || !sameIdentity(beforeId, pathBeforeId)) fail('changed');
    if (input.expectedIdentity && !sameIdentity(beforeId, input.expectedIdentity)) fail('changed');
    if (process.platform === 'linux') {
      const descriptor = await fs.realpath('/proc/self/fd/' + handle.fd);
      if (!within(root, descriptor) || descriptor !== canonical) fail('path_denied');
    }
    const totalSize = Number(before.size);
    if (!Number.isSafeInteger(totalSize) || totalSize <= 0) fail('empty');
    if (totalSize > input.maxBytes) fail('too_large');
    const offset = input.offset;
    const toRead = Math.max(0, Math.min(input.chunkBytes, totalSize - offset));
    const chunk = Buffer.allocUnsafe(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const { bytesRead } = await handle.read(chunk, readTotal, toRead - readTotal, offset + readTotal);
      if (!bytesRead) break;
      readTotal += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const pathAfter = await fs.lstat(canonical, { bigint: true });
    const reopened = await fs.realpath(candidate);
    const rootAfter = await fs.realpath(input.workspaceRoot);
    await noSymlinks(root, relative);
    if (rootAfter !== root || canonical !== reopened || after.nlink !== 1n ||
        !sameIdentity(beforeId, identity(after)) || pathAfter.isSymbolicLink() ||
        !sameIdentity(beforeId, identity(pathAfter)) || readTotal !== toRead) fail('changed');
    const header = JSON.stringify({ size: totalSize, identity: beforeId, chunkBytes: readTotal });
    await new Promise((resolve, reject) =>
      process.stdout.write(header + '\n' + chunk.subarray(0, readTotal).toString('base64'), error => error ? reject(error) : resolve()));
  } finally { await handle.close(); }
})().catch(error => {
  const allowed = /^remote_workspace_file_(path_denied|symlink_denied|changed|missing|empty|too_large)$/;
  process.stderr.write(allowed.test(error.message) ? error.message : 'remote_workspace_file_read_failed');
  process.exitCode = 1;
});
`;

interface RemoteFileIdentity {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

function resolveRemoteWorkspaceRelativePath(workspaceRoot: string, filePath: string): string {
  if (
    typeof workspaceRoot !== "string" ||
    !posix.isAbsolute(workspaceRoot) ||
    workspaceRoot.length > 4096 ||
    typeof filePath !== "string" ||
    !filePath.trim() ||
    filePath.length > 4096 ||
    /[\u0000-\u001f\u007f]/u.test(workspaceRoot + filePath) ||
    /^[a-z][a-z0-9+.-]*:/iu.test(filePath) ||
    filePath.includes("\\")
  ) {
    throw badRequest("Remote workspace file path is invalid", { code: "remote_workspace_file_path_denied" });
  }
  const normalizedRoot = posix.normalize(workspaceRoot).replace(/\/+$/u, "") || "/";
  const trimmed = filePath.trim();
  const candidate = posix.isAbsolute(trimmed)
    ? posix.relative(normalizedRoot, posix.normalize(trimmed))
    : posix.normalize(trimmed);
  if (!candidate || candidate === "." || candidate === ".." || candidate.startsWith("../") || posix.isAbsolute(candidate)) {
    throw badRequest("Remote workspace file path must stay inside the task workspace", {
      code: "remote_workspace_file_path_denied",
    });
  }
  return candidate;
}

function remoteFileError(code: string): HttpError {
  switch (code) {
    case `${REMOTE_CHUNK_PREFIX}missing`:
      return badRequest("Remote workspace file was not found in the task workspace", { code });
    case `${REMOTE_CHUNK_PREFIX}path_denied`:
      return badRequest("Remote workspace file path must stay inside the task workspace", { code });
    case `${REMOTE_CHUNK_PREFIX}symlink_denied`:
      return badRequest("Remote workspace file cannot traverse symlinks", { code });
    case `${REMOTE_CHUNK_PREFIX}too_large`:
      return new HttpError(422, "Remote workspace file exceeds the upload size limit", { code });
    case `${REMOTE_CHUNK_PREFIX}empty`:
      return new HttpError(422, "Remote workspace file is empty", { code });
    case `${REMOTE_CHUNK_PREFIX}changed`:
      return new HttpError(409, "Remote workspace file changed while reading; retry the upload", { code });
    case `${REMOTE_CHUNK_PREFIX}read_timeout`:
      return new HttpError(504, "Timed out reading remote workspace file", { code });
    default:
      return new HttpError(502, "Failed to read remote workspace file", { code: `${REMOTE_CHUNK_PREFIX}read_failed` });
  }
}

/**
 * Streams a workspace-confined file from a remote command runner into a private
 * local temp file using bounded chunks (constant memory up to 1 GB).
 */
export async function streamRemoteWorkspaceFileToTemp(input: {
  runner: Pick<CommandManagedRuntimeRunner, "execute">;
  workspaceRoot: string;
  filePath: string;
  maxBytes: number;
  chunkBytes?: number;
  onBytesWritten?: (delta: number) => void;
}): Promise<StreamedWorkspaceFile> {
  const relativePath = resolveRemoteWorkspaceRelativePath(input.workspaceRoot, input.filePath);
  const maxBytes = input.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw badRequest("Invalid maximum upload size", { code: "remote_workspace_file_too_large" });
  }
  const chunkBytes = Math.max(
    1,
    Math.min(input.chunkBytes ?? defaultRemoteStreamChunkBytes(maxBytes), maxBytes),
  );
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-upload-"));
  const tempFile = path.join(tempDir, "payload.bin");
  const cleanup = async () => {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  };

  let handle: Awaited<ReturnType<typeof openFile>> | undefined;
  try {
    handle = await openFile(tempFile, "wx", 0o600);
    const hash = createHash("sha256");
    let offset = 0;
    let totalSize: number | null = null;
    let expectedIdentity: RemoteFileIdentity | null = null;

    while (totalSize === null || offset < totalSize) {
      const result = await input.runner.execute({
        command: "node",
        args: [
          "--input-type=commonjs",
          "-e",
          READ_REMOTE_FILE_CHUNK,
          JSON.stringify({
            workspaceRoot: input.workspaceRoot,
            relativePath,
            offset,
            chunkBytes,
            maxBytes,
            expectedIdentity,
          }),
        ],
        cwd: input.workspaceRoot,
        env: { NODE_OPTIONS: "", NODE_PATH: "" },
        timeoutMs: CHUNK_READ_TIMEOUT_MS,
        bypassSession: true,
      }).catch(() => {
        throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_failed`);
      });

      if (result.timedOut) throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_timeout`);
      if (result.exitCode !== 0) {
        const code = [result.stderr.trim(), result.stdout.trim()].find((output) =>
          /^remote_workspace_file_(path_denied|symlink_denied|changed|missing|empty|too_large|read_failed)$/u.test(output),
        );
        throw remoteFileError(code ?? `${REMOTE_CHUNK_PREFIX}read_failed`);
      }

      const newlineIdx = result.stdout.indexOf("\n");
      if (newlineIdx <= 0) throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_failed`);
      let meta: { size?: unknown; identity?: RemoteFileIdentity; chunkBytes?: unknown };
      try {
        meta = JSON.parse(result.stdout.slice(0, newlineIdx)) as typeof meta;
      } catch {
        throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_failed`);
      }
      if (
        typeof meta.size !== "number" ||
        !Number.isSafeInteger(meta.size) ||
        meta.size <= 0 ||
        meta.size > maxBytes ||
        typeof meta.chunkBytes !== "number" ||
        !Number.isSafeInteger(meta.chunkBytes) ||
        meta.chunkBytes <= 0 ||
        !meta.identity
      ) {
        throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_failed`);
      }

      if (totalSize === null) {
        totalSize = meta.size;
        expectedIdentity = meta.identity;
      } else if (meta.size !== totalSize) {
        throw remoteFileError(`${REMOTE_CHUNK_PREFIX}changed`);
      }

      const encoded = result.stdout.slice(newlineIdx + 1);
      if (encoded.length !== 4 * Math.ceil(meta.chunkBytes / 3)) {
        throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_failed`);
      }
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.length !== meta.chunkBytes || bytes.toString("base64") !== encoded) {
        throw remoteFileError(`${REMOTE_CHUNK_PREFIX}read_failed`);
      }

      let written = 0;
      while (written < bytes.length) {
        const res = await handle.write(bytes, written, bytes.length - written, offset + written);
        written += res.bytesWritten;
      }
      input.onBytesWritten?.(bytes.length);
      hash.update(bytes);
      offset += bytes.length;
    }

    await handle.close();
    handle = undefined;
    return {
      filePath: tempFile,
      filename: posix.basename(relativePath),
      byteSize: offset,
      sha256: hash.digest("hex"),
      cleanup,
    };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await cleanup();
    throw error;
  }
}

/**
 * Reads a bounded workspace-confined file from a remote command runner for
 * general `call_api` multipart uploads.
 */
export async function readRemoteWorkspaceApiFile(input: {
  runner: Pick<CommandManagedRuntimeRunner, "execute">;
  workspaceRoot: string;
  filePath: string;
  maxBytes: number;
}): Promise<Buffer> {
  const streamed = await streamRemoteWorkspaceFileToTemp(input);
  try {
    return await readFile(streamed.filePath);
  } finally {
    await streamed.cleanup();
  }
}
