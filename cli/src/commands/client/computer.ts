import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { Command } from "commander";
import type {
  Agent,
  CommitComputerFileUploadResponse,
  CreateComputerFileUploadSessionResponse,
} from "@paperclipai/shared";
import { ApiRequestError } from "../../client/http.js";
import {
  addCommonClientOptions,
  apiPath,
  handleCommandError,
  printOutput,
  resolveCommandContext,
  type BaseClientOptions,
} from "./common.js";

export interface ComputerUploadOptions extends BaseClientOptions {
  gzip?: boolean;
  overwrite?: boolean;
}

interface PreparedUploadSource {
  uncompressedSizeBytes: number;
  uncompressedSha256: string;
  uploadFilePath: string;
  uploadSizeBytes: number;
  cleanup: () => Promise<void>;
}

async function prepareUploadSource(
  localPath: string,
  gzip: boolean,
): Promise<PreparedUploadSource> {
  const resolvedPath = path.resolve(localPath);
  let stat;
  try {
    stat = await fs.stat(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      throw new Error(`Local file not found: ${localPath}`);
    }
    throw err;
  }
  if (!stat.isFile()) {
    throw new Error(`Local path is not a regular file: ${localPath}`);
  }
  if (stat.size <= 0) {
    throw new Error(`Local file is empty: ${localPath}`);
  }

  const hash = createHash("sha256");

  if (!gzip) {
    await pipeline(
      createReadStream(resolvedPath),
      new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk as Buffer);
          callback();
        },
      }),
    );
    return {
      uncompressedSizeBytes: stat.size,
      uncompressedSha256: hash.digest("hex"),
      uploadFilePath: resolvedPath,
      uploadSizeBytes: stat.size,
      cleanup: async () => {},
    };
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-cli-upload-"));
  const gzipPath = path.join(tempDir, "payload.gz");
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    await pipeline(
      createReadStream(resolvedPath),
      new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk as Buffer);
          callback(null, chunk);
        },
      }),
      createGzip(),
      createWriteStream(gzipPath, { flags: "wx", mode: 0o600 }),
    );
    const gzipStat = await fs.stat(gzipPath);
    return {
      uncompressedSizeBytes: stat.size,
      uncompressedSha256: hash.digest("hex"),
      uploadFilePath: gzipPath,
      uploadSizeBytes: gzipStat.size,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function buildAbsoluteApiUrl(apiBase: string, relativePath: string): string {
  const url = new URL(apiBase);
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}${relativePath.startsWith("/") ? relativePath : `/${relativePath}`}`;
  return url.toString();
}

async function resolveAgentForUpload(
  api: ReturnType<typeof resolveCommandContext>["api"],
  agentRef: string,
  companyId: string | undefined,
): Promise<Agent> {
  const trimmedRef = agentRef.trim();
  if (!trimmedRef) {
    throw new Error("Agent ID or slug is required");
  }
  const basePath = apiPath`/api/agents/${trimmedRef}`;
  const query = companyId ? `?${new URLSearchParams({ companyId }).toString()}` : "";
  try {
    const agent = await api.get<Agent>(`${basePath}${query}`);
    if (!agent) {
      throw new Error(`Agent not found: ${agentRef}`);
    }
    return agent;
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 400 && !companyId) {
      throw new Error(
        `Could not resolve agent '${agentRef}' without a company ID. Pass --company-id or use the agent's UUID.`,
      );
    }
    throw err;
  }
}

async function streamUploadFile(input: {
  apiBase: string;
  apiKey: string | undefined;
  uploadUrl: string;
  uploadMethod: "PUT";
  uploadHeaders: Record<string, string>;
  filePath: string;
  byteLength: number;
}): Promise<void> {
  const isRelative = input.uploadUrl.startsWith("/");
  const targetUrl = isRelative
    ? buildAbsoluteApiUrl(input.apiBase, input.uploadUrl)
    : input.uploadUrl;

  const headers: Record<string, string> = {
    ...input.uploadHeaders,
    "content-length": String(input.byteLength),
  };

  // Only attach Paperclip API bearer credentials to same-server relative paths,
  // never to external presigned S3 URLs.
  if (isRelative && input.apiKey) {
    headers.authorization = `Bearer ${input.apiKey}`;
  }

  const fileStream = createReadStream(input.filePath);
  const webStream = Readable.toWeb(fileStream) as unknown as BodyInit;

  let response: Response;
  try {
    response = await fetch(targetUrl, {
      method: input.uploadMethod,
      headers,
      body: webStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
  } finally {
    fileStream.destroy();
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let message = `File upload failed with status ${response.status}`;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          message = parsed.error;
        }
      } catch {
        message = `${message}: ${text.trim().slice(0, 240)}`;
      }
    }
    throw new ApiRequestError(response.status, message);
  }
}

export async function runComputerUpload(
  agentRef: string,
  localPath: string,
  remotePath: string,
  opts: ComputerUploadOptions,
): Promise<CommitComputerFileUploadResponse> {
  const ctx = resolveCommandContext(opts);
  const useGzip = Boolean(opts.gzip);
  const overwrite = Boolean(opts.overwrite);

  const prepared = await prepareUploadSource(localPath, useGzip);
  try {
    const agent = await resolveAgentForUpload(ctx.api, agentRef, ctx.companyId);

    const session = await ctx.api.post<CreateComputerFileUploadSessionResponse>(
      apiPath`/api/agents/${agent.id}/computer/files/upload-sessions`,
      {
        remotePath,
        sizeBytes: prepared.uncompressedSizeBytes,
        ...(useGzip ? { transferSizeBytes: prepared.uploadSizeBytes } : {}),
        sha256: prepared.uncompressedSha256,
        contentEncoding: useGzip ? "gzip" : "identity",
        overwrite,
      },
    );
    if (!session) {
      throw new Error("Server returned an empty upload session response");
    }

    await streamUploadFile({
      apiBase: ctx.api.apiBase,
      apiKey: ctx.api.apiKey,
      uploadUrl: session.uploadUrl,
      uploadMethod: session.uploadMethod,
      uploadHeaders: session.uploadHeaders,
      filePath: prepared.uploadFilePath,
      byteLength: prepared.uploadSizeBytes,
    });

    const committed = await ctx.api.post<CommitComputerFileUploadResponse>(
      apiPath`/api/agents/${agent.id}/computer/files/upload-sessions/${session.transferId}/commit`,
      {},
    );
    if (!committed) {
      throw new Error("Server returned an empty commit response");
    }
    return committed;
  } finally {
    await prepared.cleanup();
  }
}

export function registerComputerCommands(program: Command): void {
  const computer = program
    .command("computer")
    .description("Paperclip Computer operations");

  addCommonClientOptions(
    computer
      .command("upload")
      .description("Upload a local file to an agent's Paperclip Computer")
      .argument("<agent>", "Agent ID or urlKey/slug")
      .argument("<local-path>", "Path to the local file to upload")
      .argument("<remote-path>", "Destination path relative to $HOME on the agent's computer")
      .option("--gzip", "Compress the file with gzip during transfer", false)
      .option("--overwrite", "Overwrite the destination file if it already exists", false)
      .action(
        async (
          agentRef: string,
          localPath: string,
          remotePath: string,
          opts: ComputerUploadOptions,
        ) => {
          try {
            const result = await runComputerUpload(agentRef, localPath, remotePath, opts);
            if (opts.json) {
              printOutput(result, { json: true });
            } else {
              console.log(
                `Uploaded ${result.remotePath} (${result.sizeBytes} bytes, sha256=${result.sha256})`,
              );
            }
          } catch (err) {
            handleCommandError(err);
          }
        },
      ),
    { includeCompany: true },
  );
}
