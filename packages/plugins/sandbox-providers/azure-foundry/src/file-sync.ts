import { execFile } from "node:child_process";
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
import {
  MAX_SYNC_ARCHIVE_BYTES,
  MAX_SYNC_BASE64_CHARS,
  MAX_SYNC_EXTRACT_BYTES,
  MAX_TAR_EXEC_BUFFER_BYTES,
  assertConfinedHostPath,
  assertConfinedSandboxPath,
  atomicWriteHostFile,
  materializeBoundedRawTarOnDisk,
  promoteExtractedTreeToHost,
  validateHostTarArchive,
  validateRawTarFileOnDisk,
  validateSyncOutHostTarget,
} from "./tar-validator.js";

export {
  MAX_SYNC_ARCHIVE_BYTES,
  MAX_SYNC_EXTRACT_BYTES,
  assertConfinedHostPath,
  assertConfinedSandboxPath,
  validateHostTarArchive,
};

const execFileAsync = promisify(execFile);
const PUBLISHED_DIGEST_FILE = ".paperclip-published";

async function createHostTarballBuffer(mapping: PluginSyncFileMapping): Promise<Buffer> {
  // Never embed .paperclip-published inside the tarball itself; the Go launcher
  // writes .paperclip-published only AFTER extraction and PostUploadCommands succeed.
  const entries = (await fs.readdir(mapping.sourcePath))
    .filter((entry) => entry !== PUBLISHED_DIGEST_FILE)
    .sort((a, b) => a.localeCompare(b));
  if (entries.length === 0) {
    return await new Promise<Buffer>((resolve, reject) => {
      zlib.gzip(Buffer.alloc(1024), (err, out) => (err ? reject(err) : resolve(out)));
    });
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncin-"));
  const archivePath = path.join(tmpDir, "bundle.tar.gz");
  try {
    const excludeArgs = ["._*", PUBLISHED_DIGEST_FILE, ...(mapping.exclude ?? [])].flatMap((ex) => [
      "--exclude",
      ex,
    ]);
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
      { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: MAX_TAR_EXEC_BUFFER_BYTES },
    );
    const stat = await fs.stat(archivePath);
    if (stat.size > MAX_SYNC_ARCHIVE_BYTES) {
      throw new Error(
        `Azure Foundry syncIn directory archive for ${mapping.sourcePath} (${stat.size} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
      );
    }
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
    let commandsExecutedOnLastUpload = false;

    for (const cmd of op.postUploadCommands ?? []) {
      if (cmd.cwd) {
        assertConfinedSandboxPath(input.sandboxRoot, cmd.cwd, "postUploadCommand cwd");
      }
    }

    for (let idx = 0; idx < op.files.length; idx += 1) {
      const mapping = op.files[idx]!;
      assertConfinedSandboxPath(input.sandboxRoot, mapping.targetPath, "syncIn target");
      const isLastMapping = idx === op.files.length - 1;
      const postUploadCommands = isLastMapping ? op.postUploadCommands : undefined;

      if (mapping.kind === "file") {
        const stat = await fs.stat(mapping.sourcePath);
        if (stat.size > MAX_SYNC_ARCHIVE_BYTES) {
          throw new Error(
            `Azure Foundry syncIn file ${mapping.sourcePath} (${stat.size} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
          );
        }
        const data = await fs.readFile(mapping.sourcePath);
        if (data.byteLength > MAX_SYNC_ARCHIVE_BYTES) {
          throw new Error(
            `Azure Foundry syncIn file ${mapping.sourcePath} (${data.byteLength} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
          );
        }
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
        if (postUploadCommands?.length) {
          commandsExecutedOnLastUpload = true;
        }
        filesTransferred += resp.result?.filesTransferred ?? 1;
        bytesTransferred += resp.result?.bytesTransferred ?? data.byteLength;
      } else {
        // Check for .paperclip-published SHA-256 digest to enable 0ms skip on unchanged
        // skill bundles. Never attach postUploadCommands to the probe itself so multi-file
        // operations always finish syncing every mapping before postUploadCommands run!
        const skillDigest = await readLocalSkillDigest(mapping.sourcePath);
        if (skillDigest) {
          const probeResp = await input.client.invoke<{
            skipped: boolean;
            cacheMiss?: boolean;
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
                digestProbe: true,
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
        if (postUploadCommands?.length) {
          commandsExecutedOnLastUpload = true;
        }
        filesTransferred += resp.result?.filesTransferred ?? 0;
        bytesTransferred += resp.result?.bytesTransferred ?? tarBuffer.byteLength;
      }
    }

    // Run postUploadCommands when op.files was empty OR when the final mapping skipped
    // re-uploading via digest hit after all preceding mappings finished syncing.
    if (!commandsExecutedOnLastUpload && op.postUploadCommands?.length) {
      const lastMapping = op.files[op.files.length - 1];
      const defaultCwd = lastMapping
        ? lastMapping.kind === "directory"
          ? lastMapping.targetPath
          : path.posix.dirname(lastMapping.targetPath)
        : input.sandboxRoot;
      for (const cmd of op.postUploadCommands) {
        const cwd = cmd.cwd ?? defaultCwd;
        assertConfinedSandboxPath(input.sandboxRoot, cwd, "postUploadCommand cwd");
        const execRes = await input.client.exec(
          input.sessionId,
          {
            command: "/bin/sh",
            args: ["-c", cmd.command],
            cwd,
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
  allowedHostRoot?: string;
  timeoutMs?: number;
}): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];

  for (const op of input.operations) {
    if (op.postUploadCommands?.length) {
      throw new Error("Azure Foundry syncOut operations cannot execute postUploadCommands.");
    }
    let filesTransferred = 0;
    let bytesTransferred = 0;

    for (const mapping of op.files) {
      assertConfinedSandboxPath(input.sandboxRoot, mapping.sourcePath, "syncOut source");
      const hostTarget = await validateSyncOutHostTarget(mapping.targetPath, input.allowedHostRoot);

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

      const b64 = resp.result?.contentBase64 ?? "";
      if (b64.length > MAX_SYNC_BASE64_CHARS) {
        throw new Error(
          `Azure Foundry syncOut payload for ${mapping.sourcePath} exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
        );
      }
      const raw = Buffer.from(b64, "base64");
      if (raw.byteLength > MAX_SYNC_ARCHIVE_BYTES) {
        throw new Error(
          `Azure Foundry syncOut payload for ${mapping.sourcePath} (${raw.byteLength} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
        );
      }

      if (mapping.kind === "file") {
        await atomicWriteHostFile(hostTarget, raw, mapping.mode);
        filesTransferred += 1;
        bytesTransferred += raw.byteLength;
      } else {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncout-"));
        const archivePath = path.join(tmpDir, "out.tar.gz");
        const extractDir = path.join(tmpDir, "extracted");
        try {
          await fs.writeFile(archivePath, raw, { mode: 0o600 });
          await fs.mkdir(extractDir, { recursive: true });
          const { rawTarPath, totalBytes } = await materializeBoundedRawTarOnDisk(
            archivePath,
            tmpDir,
            MAX_SYNC_EXTRACT_BYTES,
          );
          await validateRawTarFileOnDisk(rawTarPath, totalBytes, extractDir);
          await execFileAsync(
            "tar",
            ["-xf", rawTarPath, "-C", extractDir, "--no-same-owner", "--no-same-permissions"],
            { maxBuffer: MAX_TAR_EXEC_BUFFER_BYTES },
          );
          await promoteExtractedTreeToHost(extractDir, hostTarget);
          if (mapping.mode !== undefined) {
            await fs.chmod(hostTarget, mapping.mode & 0o777);
          }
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
