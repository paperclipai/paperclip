import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type {
  PluginEnvironmentSyncResult,
  PluginSyncFileMapping,
  PluginSyncOperation,
} from "@paperclipai/plugin-sdk";
import type { FoundryClient } from "./foundry-client.js";

const execFileAsync = promisify(execFile);

const PUBLISHED_DIGEST_FILE = ".paperclip-published";
const MAX_TAR_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Host-side lexical confinement for sandbox POSIX paths (defense-in-depth per
 * SANDBOX-REQUIREMENTS.md Surface 1).
 */
export function assertConfinedSandboxPath(allowedRoot: string, candidate: string, label: string): void {
  if (candidate.includes("\0")) {
    throw new Error(`Azure Foundry sync ${label} path contains NUL byte.`);
  }
  const normalizedRoot = path.posix.normalize(allowedRoot);
  const normalized = path.posix.normalize(candidate);
  if (
    !path.posix.isAbsolute(normalized) ||
    normalized === ".." ||
    normalized.includes("/../") ||
    normalized.endsWith("/..")
  ) {
    throw new Error(`Azure Foundry sync ${label} path is not a confined absolute path: ${candidate}`);
  }
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  if (normalized !== normalizedRoot && !normalized.startsWith(prefix)) {
    throw new Error(`Azure Foundry sync ${label} path escapes sandbox root ${normalizedRoot}: ${candidate}`);
  }
}

async function canonicalizeWithMissingTail(targetPath: string): Promise<string> {
  let probe = path.resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      await fs.lstat(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      trailing.unshift(path.basename(probe));
      probe = parent;
    }
  }
  const realProbe = await fs.realpath(probe).catch(() => probe);
  return path.join(realProbe, ...trailing);
}

/**
 * Host-side destination confinement (enforced outside the sandbox before writing
 * any bytes returned by sync_out).
 */
export async function assertConfinedHostPath(rootDir: string, candidate: string, label: string): Promise<string> {
  if (candidate.includes("\0")) {
    throw new Error(`Azure Foundry sync ${label} host path contains NUL byte.`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolved = path.resolve(candidate);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Azure Foundry sync ${label} host path escapes root ${resolvedRoot}: ${candidate}`);
  }
  const realRoot = await canonicalizeWithMissingTail(resolvedRoot);
  const finalResolved = await canonicalizeWithMissingTail(resolved);
  const realRel = path.relative(realRoot, finalResolved);
  if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error(`Azure Foundry sync ${label} host symlink escapes root ${resolvedRoot}: ${candidate}`);
  }
  return resolved;
}

/**
 * Validates every tar archive member path and symlink target on the host BEFORE
 * extracting a sandbox-produced archive (SANDBOX-REQUIREMENTS.md Surface 1).
 */
export async function validateHostTarArchive(archivePath: string, destDir: string): Promise<void> {
  const { stdout } = await execFileAsync("tar", ["-tvzf", archivePath], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const resolvedDest = path.resolve(destDir);

  for (const line of lines) {
    const typeChar = line[0];
    // Reject hard links, block/char devices, and FIFOs from untrusted sandboxes.
    if (typeChar === "h" || typeChar === "b" || typeChar === "c" || typeChar === "p") {
      throw new Error(`Refusing unsafe tar member type (${typeChar}) from sandbox archive.`);
    }

    // Extract path (and symlink target if `->` is present).
    // Standard `tar -tv` format has 8 whitespace-separated columns before the filename.
    const match = /^(?:\S+\s+){5}(?:\S+\s+\S+\s+|\S+\s+\S+\s+\S+\s+)(.+)$/.exec(line);
    const rawEntry = (match?.[1] ?? "").trim();
    if (!rawEntry) continue;

    let entryPath = rawEntry;
    let linkTarget: string | null = null;
    if (typeChar === "l") {
      const arrowIdx = rawEntry.indexOf(" -> ");
      if (arrowIdx < 0) {
        throw new Error(`Malformed symlink tar member: ${rawEntry}`);
      }
      entryPath = rawEntry.slice(0, arrowIdx);
      linkTarget = rawEntry.slice(arrowIdx + 4);
    }

    const cleanEntry = path.posix.normalize(entryPath);
    if (
      cleanEntry === "." ||
      cleanEntry === "./" ||
      cleanEntry === ""
    ) {
      continue;
    }
    if (
      path.posix.isAbsolute(cleanEntry) ||
      cleanEntry === ".." ||
      cleanEntry.startsWith("../") ||
      cleanEntry.includes("/../")
    ) {
      throw new Error(`Sandbox archive member escapes destination: ${entryPath}`);
    }

    const targetHostPath = path.resolve(resolvedDest, cleanEntry);
    const rel = path.relative(resolvedDest, targetHostPath);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Sandbox archive member escapes destination root: ${entryPath}`);
    }

    if (linkTarget !== null) {
      if (path.posix.isAbsolute(linkTarget) || path.isAbsolute(linkTarget)) {
        throw new Error(`Sandbox archive symlink uses forbidden absolute target: ${entryPath} -> ${linkTarget}`);
      }
      const resolvedLinkTarget = path.resolve(path.dirname(targetHostPath), linkTarget);
      const linkRel = path.relative(resolvedDest, resolvedLinkTarget);
      if (linkRel === ".." || linkRel.startsWith(`..${path.sep}`) || path.isAbsolute(linkRel)) {
        throw new Error(`Sandbox archive symlink escapes destination: ${entryPath} -> ${linkTarget}`);
      }
    }
  }
}

async function createHostTarballBuffer(mapping: PluginSyncFileMapping): Promise<Buffer> {
  const entries = (await fs.readdir(mapping.sourcePath)).sort((a, b) => a.localeCompare(b));
  if (entries.length === 0) {
    return await new Promise<Buffer>((resolve, reject) => {
      zlib.gzip(Buffer.alloc(1024), (err, out) => (err ? reject(err) : resolve(out)));
    });
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncin-"));
  const archivePath = path.join(tmpDir, "bundle.tar.gz");
  try {
    const excludeArgs = ["._*", ...(mapping.exclude ?? [])].flatMap((ex) => ["--exclude", ex]);
    await execFileAsync(
      "tar",
      [
        "-cz",
        ...(mapping.followSymlinks ? ["-h"] : []),
        "-f",
        archivePath,
        "-C",
        mapping.sourcePath,
        ...excludeArgs,
        "--",
        ...entries,
      ],
      { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: MAX_TAR_BUFFER_BYTES },
    );
    return await fs.readFile(archivePath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readLocalSkillDigest(dirPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(dirPath, PUBLISHED_DIGEST_FILE), "utf8");
    const trimmed = raw.trim();
    return /^[a-f0-9]{64}$/i.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function atomicWriteHostFile(destPath: string, data: Buffer, mode?: number): Promise<void> {
  const dir = path.dirname(destPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.paperclip-foundry-out-${randomUUID()}`);
  const fileMode = mode !== undefined ? mode & 0o7777 : 0o600;
  try {
    // Write with restrictive mode BEFORE bytes land (SANDBOX-REQUIREMENTS.md).
    const handle = await fs.open(tmpPath, "wx", fileMode);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await fs.chmod(tmpPath, fileMode);
    await fs.rename(tmpPath, destPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function performFoundrySyncIn(input: {
  client: FoundryClient;
  sessionId: string;
  sandboxRoot: string;
  operations: PluginSyncOperation[];
  timeoutMs?: number;
}): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];

  for (const op of input.operations) {
    let filesTransferred = 0;
    let bytesTransferred = 0;

    for (let idx = 0; idx < op.files.length; idx += 1) {
      const mapping = op.files[idx]!;
      assertConfinedSandboxPath(input.sandboxRoot, mapping.targetPath, "syncIn target");
      const isLastMapping = idx === op.files.length - 1;
      const postUploadCommands = isLastMapping ? op.postUploadCommands : undefined;

      if (mapping.kind === "file") {
        const data = await fs.readFile(mapping.sourcePath);
        const resp = await input.client.invoke<{
          filesTransferred: number;
          bytesTransferred: number;
        }>(
          input.sessionId,
          {
            op: "sync_in",
            payload: {
              targetPath: mapping.targetPath,
              kind: "file",
              contentBase64: data.toString("base64"),
              ...(mapping.mode !== undefined ? { mode: mapping.mode } : {}),
              allowedRoot: input.sandboxRoot,
              ...(postUploadCommands?.length ? { postUploadCommands } : {}),
            },
          },
          { timeoutMs: input.timeoutMs, includeRestoreHint: true },
        );
        filesTransferred += resp.result?.filesTransferred ?? 1;
        bytesTransferred += resp.result?.bytesTransferred ?? data.byteLength;
      } else {
        // Check for .paperclip-published SHA-256 digest to enable 0ms skip on unchanged skill bundles!
        const skillDigest = await readLocalSkillDigest(mapping.sourcePath);
        if (skillDigest && (!postUploadCommands || postUploadCommands.length === 0)) {
          const probeResp = await input.client.invoke<{
            skipped: boolean;
            filesTransferred: number;
            bytesTransferred: number;
          }>(
            input.sessionId,
            {
              op: "sync_in",
              payload: {
                targetPath: mapping.targetPath,
                kind: "directory",
                skillDigest,
                allowedRoot: input.sandboxRoot,
              },
            },
            { timeoutMs: input.timeoutMs, includeRestoreHint: true },
          );
          if (probeResp.result?.skipped) {
            continue;
          }
        }

        const tarBuffer = await createHostTarballBuffer(mapping);
        const resp = await input.client.invoke<{
          skipped: boolean;
          filesTransferred: number;
          bytesTransferred: number;
        }>(
          input.sessionId,
          {
            op: "sync_in",
            payload: {
              targetPath: mapping.targetPath,
              kind: "directory",
              contentBase64: tarBuffer.toString("base64"),
              ...(skillDigest ? { skillDigest } : {}),
              allowedRoot: input.sandboxRoot,
              ...(postUploadCommands?.length ? { postUploadCommands } : {}),
            },
          },
          { timeoutMs: input.timeoutMs, includeRestoreHint: true },
        );
        filesTransferred += resp.result?.filesTransferred ?? 0;
        bytesTransferred += resp.result?.bytesTransferred ?? tarBuffer.byteLength;
      }
    }

    // If an operation had postUploadCommands but zero files, run them explicitly.
    if (op.files.length === 0 && op.postUploadCommands?.length) {
      for (const cmd of op.postUploadCommands) {
        if (cmd.cwd) assertConfinedSandboxPath(input.sandboxRoot, cmd.cwd, "postUploadCommand cwd");
        const execRes = await input.client.exec(
          input.sessionId,
          {
            command: "/bin/sh",
            args: ["-c", cmd.command],
            cwd: cmd.cwd ?? input.sandboxRoot,
            timeoutMs: cmd.timeoutMs ?? input.timeoutMs,
          },
          cmd.timeoutMs ?? input.timeoutMs,
        );
        if (execRes.result?.timedOut || (execRes.result?.exitCode ?? 1) !== 0) {
          throw new Error(
            `Azure Foundry postUploadCommand failed (exit=${execRes.result?.exitCode}): ${execRes.result?.stderr ?? ""}`,
          );
        }
      }
    }

    results.push({
      operationId: op.operationId,
      filesTransferred,
      bytesTransferred,
    });
  }

  return { operations: results };
}

export async function performFoundrySyncOut(input: {
  client: FoundryClient;
  sessionId: string;
  sandboxRoot: string;
  operations: PluginSyncOperation[];
  timeoutMs?: number;
}): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];

  for (const op of input.operations) {
    let filesTransferred = 0;
    let bytesTransferred = 0;

    for (const mapping of op.files) {
      assertConfinedSandboxPath(input.sandboxRoot, mapping.sourcePath, "syncOut source");
      const targetRoot = path.dirname(path.resolve(mapping.targetPath));
      const hostTarget = await assertConfinedHostPath(targetRoot, mapping.targetPath, "syncOut target");

      const resp = await input.client.invoke<{
        contentBase64: string;
        filesTransferred: number;
        bytesTransferred: number;
      }>(
        input.sessionId,
        {
          op: "sync_out",
          payload: {
            sourcePath: mapping.sourcePath,
            kind: mapping.kind,
            exclude: mapping.exclude,
            followSymlinks: mapping.followSymlinks,
            allowedRoot: input.sandboxRoot,
          },
        },
        { timeoutMs: input.timeoutMs, includeRestoreHint: true },
      );

      const raw = Buffer.from(resp.result?.contentBase64 ?? "", "base64");
      if (mapping.kind === "file") {
        await atomicWriteHostFile(hostTarget, raw, mapping.mode);
        filesTransferred += 1;
        bytesTransferred += raw.byteLength;
      } else {
        await fs.mkdir(hostTarget, { recursive: true });
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncout-"));
        const archivePath = path.join(tmpDir, "out.tar.gz");
        try {
          await fs.writeFile(archivePath, raw, { mode: 0o600 });
          // Boundary control: validate every archive member & symlink BEFORE extracting on host!
          await validateHostTarArchive(archivePath, hostTarget);
          await execFileAsync("tar", ["-xzf", archivePath, "-C", hostTarget], {
            maxBuffer: MAX_TAR_BUFFER_BYTES,
          });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
        filesTransferred += resp.result?.filesTransferred ?? 0;
        bytesTransferred += resp.result?.bytesTransferred ?? raw.byteLength;
      }
    }

    results.push({
      operationId: op.operationId,
      filesTransferred,
      bytesTransferred,
    });
  }

  return { operations: results };
}
