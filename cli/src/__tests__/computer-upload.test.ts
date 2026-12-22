import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runComputerUpload } from "../commands/client/computer.js";

const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

describe("paperclipai computer upload", () => {
  let tempDir: string;
  let apiServer: http.Server | null = null;
  let s3Server: http.Server | null = null;
  let apiBase: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-cli-computer-upload-test-"));
  });

  afterEach(async () => {
    for (const srv of [apiServer, s3Server]) {
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    apiServer = null;
    s3Server = null;
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it("resolves agent by slug, streams uncompressed file to local transfer URL, and commits", async () => {
    const payload = Buffer.from("sqlite-archive-contents-0123456789", "utf8");
    const localFile = path.join(tempDir, "archive.sqlite");
    await fs.writeFile(localFile, payload);

    let receivedUploadBytes = null as Buffer | null;
    let receivedUploadAuth: string | undefined;
    let receivedSessionBody = null as Record<string, unknown> | null;

    apiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/agents/data-analyst") {
        expect(url.searchParams.get("companyId")).toBe(COMPANY_ID);
        expect(req.headers.authorization).toBe("Bearer board-token-123");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: AGENT_ID, companyId: COMPANY_ID, name: "Data Analyst", urlKey: "data-analyst" }));
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/agents/${AGENT_ID}/computer/files/upload-sessions`) {
        receivedSessionBody = JSON.parse((await readBody(req)).toString("utf8"));
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            transferId: "transfer-1",
            uploadUrl: "/api/computer-transfers/transfer-1/content",
            uploadMethod: "PUT",
            uploadHeaders: { "content-type": "application/octet-stream" },
            uploadTarget: "local_stream",
            remotePath: "data/archive.sqlite",
            sizeBytes: payload.length,
            sha256: sha256Hex(payload),
            contentEncoding: "identity",
            overwrite: false,
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        );
        return;
      }
      if (req.method === "PUT" && url.pathname === "/api/computer-transfers/transfer-1/content") {
        receivedUploadAuth = req.headers.authorization;
        receivedUploadBytes = await readBody(req);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, transferId: "transfer-1", byteSize: receivedUploadBytes.length }));
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/agents/${AGENT_ID}/computer/files/upload-sessions/transfer-1/commit`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "committed",
            transferId: "transfer-1",
            remotePath: "data/archive.sqlite",
            sizeBytes: payload.length,
            sha256: sha256Hex(payload),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => apiServer!.listen(0, "127.0.0.1", () => resolve()));
    apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    const result = await runComputerUpload("data-analyst", localFile, "data/archive.sqlite", {
      apiBase,
      apiKey: "board-token-123",
      companyId: COMPANY_ID,
    });

    expect(result).toEqual({
      status: "committed",
      transferId: "transfer-1",
      remotePath: "data/archive.sqlite",
      sizeBytes: payload.length,
      sha256: sha256Hex(payload),
    });
    expect(receivedSessionBody).toEqual({
      remotePath: "data/archive.sqlite",
      sizeBytes: payload.length,
      sha256: sha256Hex(payload),
      contentEncoding: "identity",
      overwrite: false,
    });
    expect(receivedUploadAuth).toBe("Bearer board-token-123");
    expect(receivedUploadBytes?.equals(payload)).toBe(true);
  });

  it("compresses with --gzip and uploads to external presigned S3 URL without leaking Paperclip auth header", async () => {
    const uncompressed = Buffer.from("repeated-sqlite-row-".repeat(2000), "utf8");
    const expectedSha = sha256Hex(uncompressed);
    const localFile = path.join(tempDir, "large.sqlite");
    await fs.writeFile(localFile, uncompressed);

    let s3AuthHeader: string | undefined;
    let s3ReceivedBytes = null as Buffer | null;
    let sessionReqBody = null as Record<string, unknown> | null;

    s3Server = http.createServer(async (req, res) => {
      if (req.method === "PUT" && req.url?.startsWith("/bucket/staged-object")) {
        s3AuthHeader = req.headers.authorization;
        s3ReceivedBytes = await readBody(req);
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => s3Server!.listen(0, "127.0.0.1", () => resolve()));
    const s3Port = (s3Server.address() as AddressInfo).port;
    const presignedUrl = `http://127.0.0.1:${s3Port}/bucket/staged-object?X-Amz-Signature=deadbeef`;

    apiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === `/api/agents/${AGENT_ID}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: AGENT_ID, companyId: COMPANY_ID, name: "Analyst" }));
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/agents/${AGENT_ID}/computer/files/upload-sessions`) {
        sessionReqBody = JSON.parse((await readBody(req)).toString("utf8"));
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            transferId: "transfer-s3",
            uploadUrl: presignedUrl,
            uploadMethod: "PUT",
            uploadHeaders: { "content-type": "application/octet-stream" },
            uploadTarget: "s3_presigned",
            remotePath: "db/large.sqlite",
            sizeBytes: uncompressed.length,
            sha256: expectedSha,
            contentEncoding: "gzip",
            overwrite: true,
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/agents/${AGENT_ID}/computer/files/upload-sessions/transfer-s3/commit`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "committed",
            transferId: "transfer-s3",
            remotePath: "db/large.sqlite",
            sizeBytes: uncompressed.length,
            sha256: expectedSha,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => apiServer!.listen(0, "127.0.0.1", () => resolve()));
    apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    const result = await runComputerUpload(AGENT_ID, localFile, "db/large.sqlite", {
      apiBase,
      apiKey: "secret-board-token",
      gzip: true,
      overwrite: true,
    });

    expect(result.status).toBe("committed");
    expect(sessionReqBody).toMatchObject({
      remotePath: "db/large.sqlite",
      sizeBytes: uncompressed.length,
      sha256: expectedSha,
      contentEncoding: "gzip",
      overwrite: true,
    });
    expect(typeof sessionReqBody?.transferSizeBytes).toBe("number");
    expect((sessionReqBody?.transferSizeBytes as number) < uncompressed.length).toBe(true);

    // Paperclip bearer token must NOT be sent to presigned S3 URL
    expect(s3AuthHeader).toBeUndefined();
    expect(s3ReceivedBytes).not.toBeNull();
    expect(gunzipSync(s3ReceivedBytes!).equals(uncompressed)).toBe(true);
  });

  it("rejects missing or empty local files before contacting the API", async () => {
    await expect(
      runComputerUpload(AGENT_ID, path.join(tempDir, "missing.bin"), "data/missing.bin", {
        apiBase: "http://127.0.0.1:1",
      }),
    ).rejects.toThrow(/Local file not found/);

    const emptyFile = path.join(tempDir, "empty.bin");
    await fs.writeFile(emptyFile, Buffer.alloc(0));
    await expect(
      runComputerUpload(AGENT_ID, emptyFile, "data/empty.bin", {
        apiBase: "http://127.0.0.1:1",
      }),
    ).rejects.toThrow(/Local file is empty/);
  });
});
