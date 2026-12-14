import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Environment } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageService } from "../storage/types.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
  listBoundCompanyIds: vi.fn(async () => [] as string[]),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(async () => ({ defaultEnvironmentId: null as string | null })),
}));

const mockPluginForAgentEnvironment = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  logActivity: mockLogActivity,
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("../services/plugin-environment-driver.js", () => ({
  pluginForAgentEnvironment: mockPluginForAgentEnvironment,
}));

import {
  computerFileUploadRoutes,
  computerTransferDownloadRoutes,
} from "../routes/computer-file-uploads.js";
import {
  createComputerFileUploadService,
  normalizeComputerRemotePath,
} from "../services/computer-file-upload.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const ENV_ID = "44444444-4444-4444-8444-444444444444";
const PLUGIN_ID = "55555555-5555-4555-8555-555555555555";

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeComputerEnvironment(): Environment {
  return {
    id: ENV_ID,
    name: "Paperclip Computer",
    description: null,
    driver: "plugin",
    status: "active",
    config: {
      pluginKey: "paperclip-computer",
      driverKey: "computer",
      driverConfig: {},
    },
    envVars: {},
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function runNodeScriptInHome(
  homeDir: string,
  command: string,
  args: string[] | undefined,
  stdin: string | undefined,
): Promise<{ exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args ?? [],
      {
        env: { ...process.env, HOME: homeDir },
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error && typeof (error as NodeJS.ErrnoException & { code?: number | string }).code !== "number") {
          reject(error);
          return;
        }
        const exitCode = error
          ? Number((error as NodeJS.ErrnoException & { code?: number }).code ?? 1)
          : 0;
        resolve({ exitCode, timedOut: false, stdout, stderr });
      },
    );
    if (stdin !== undefined) {
      child.stdin?.end(stdin);
    } else {
      child.stdin?.end();
    }
  });
}

describe("normalizeComputerRemotePath", () => {
  it("normalizes relative and ~/ paths under $HOME", () => {
    expect(normalizeComputerRemotePath("data/archive.sqlite")).toBe("data/archive.sqlite");
    expect(normalizeComputerRemotePath("~/data/archive.sqlite")).toBe("data/archive.sqlite");
    expect(normalizeComputerRemotePath("./data/archive.sqlite")).toBe("data/archive.sqlite");
    expect(normalizeComputerRemotePath("file.bin")).toBe("file.bin");
  });

  it("rejects path traversal, absolute paths, and malformed paths", () => {
    const invalid = [
      "",
      "   ",
      "~",
      "~other/file.txt",
      "/etc/passwd",
      "/home/agent/file.txt",
      "../secret.txt",
      "data/../../secret.txt",
      "data/./file.txt",
      "data//file.txt",
      "data/",
      "file:///etc/passwd",
      "data\\file.txt",
      "data/bad\0name.txt",
      "data/bad\nname.txt",
    ];
    for (const candidate of invalid) {
      expect(() => normalizeComputerRemotePath(candidate), `expected reject for ${JSON.stringify(candidate)}`).toThrow();
    }
  });
});

describe("computer file upload routes", () => {
  let tempRoot: string;
  let storageDir: string;
  let computerHomeDir: string;
  let storageService: StorageService;
  let server: http.Server | null = null;
  let baseUrl: string;
  let currentActor: Record<string, unknown>;
  let acquireRunLeaseMock: ReturnType<typeof vi.fn>;
  let releaseRunLeaseMock: ReturnType<typeof vi.fn>;
  let executeMock: ReturnType<typeof vi.fn>;

  async function startTestServer(opts?: {
    storage?: StorageService;
    maxBytes?: number;
    maxActiveSessionsPerCompany?: number;
    sessionTtlMs?: number;
    now?: () => number;
  }) {
    const app = express();
    const activeStorage = opts?.storage ?? storageService;
    const isRawTransferPut = (req: express.Request) =>
      req.method === "PUT" && /^\/api\/computer-transfers\/[^/]+\/content$/.test(req.path);
    app.use((req, res, next) =>
      isRawTransferPut(req) ? next() : express.json()(req, res, next),
    );

    const uploadService = createComputerFileUploadService({
      db: {} as never,
      storageService: activeStorage,
      environmentRuntime: {
        acquireRunLease: acquireRunLeaseMock as never,
        execute: executeMock as never,
        getDriver: (() => ({
          releaseRunLease: releaseRunLeaseMock,
        })) as never,
      },
      pluginWorkerManager: {
        isRunning: () => true,
        getWorker: () => ({
          supportedMethods: [
            "environmentAcquireLease",
            "environmentExecute",
            "environmentReleaseLease",
          ],
        }),
      } as never,
      maxBytes: opts?.maxBytes ?? 1024 * 1024,
      maxActiveSessionsPerCompany: opts?.maxActiveSessionsPerCompany,
      sessionTtlMs: opts?.sessionTtlMs,
      now: opts?.now,
      downloadGrantSecret: "test-computer-upload-secret-0123456789abcdef",
    });

    app.use("/api", computerTransferDownloadRoutes(uploadService, activeStorage));
    app.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = currentActor;
      next();
    });
    app.use("/api", computerFileUploadRoutes({} as never, uploadService));
    app.use(errorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    return { app, uploadService, baseUrl };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-computer-upload-test-"));
    storageDir = path.join(tempRoot, "storage");
    computerHomeDir = path.join(tempRoot, "computer-home");
    await fs.mkdir(storageDir, { recursive: true });
    await fs.mkdir(computerHomeDir, { recursive: true });

    storageService = createStorageService(createLocalDiskStorageProvider(storageDir));
    currentActor = {
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    };

    mockAgentService.getById.mockResolvedValue({
      id: AGENT_ID,
      companyId: COMPANY_ID,
      defaultEnvironmentId: ENV_ID,
    });
    mockEnvironmentService.getById.mockResolvedValue(makeComputerEnvironment());
    mockEnvironmentService.listBoundCompanyIds.mockResolvedValue([]);
    mockInstanceSettingsService.get.mockResolvedValue({ defaultEnvironmentId: null });
    mockPluginForAgentEnvironment.mockResolvedValue({
      id: PLUGIN_ID,
      pluginKey: "paperclip-computer",
      status: "ready",
    });

    acquireRunLeaseMock = vi.fn(async () => ({
      environment: makeComputerEnvironment(),
      lease: {
        id: "lease-1",
        companyId: COMPANY_ID,
        environmentId: ENV_ID,
        providerLeaseId: "provider-lease-1",
        status: "active",
        metadata: {},
      },
      leaseContext: {
        executionWorkspaceId: null,
        executionWorkspaceMode: null,
      },
    }));
    releaseRunLeaseMock = vi.fn(async () => undefined);
    executeMock = vi.fn(async (input: { command: string; args?: string[]; stdin?: string }) =>
      runNodeScriptInHome(computerHomeDir, input.command, input.args, input.stdin),
    );
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("uploads an uncompressed file end-to-end, verifies sha256, logs activity, cleans up staging, and commits idempotently", async () => {
    await startTestServer();
    const payload = Buffer.from("SQLite format 3\0test-database-payload-1234567890", "utf8");
    const expectedSha = sha256Hex(payload);

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "~/data/archive.sqlite",
        sizeBytes: payload.length,
        sha256: expectedSha,
        contentEncoding: "identity",
        overwrite: false,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.uploadTarget).toBe("local_stream");
    expect(createRes.body.remotePath).toBe("data/archive.sqlite");
    expect(createRes.body.uploadUrl).toBe(`/api/computer-transfers/${createRes.body.transferId}/content`);

    const putRes = await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload);
    expect(putRes.status).toBe(200);
    expect(putRes.body.byteSize).toBe(payload.length);

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitRes.status).toBe(200);
    expect(commitRes.body).toEqual({
      status: "committed",
      transferId: createRes.body.transferId,
      remotePath: "data/archive.sqlite",
      sizeBytes: payload.length,
      sha256: expectedSha,
    });

    const installed = await fs.readFile(path.join(computerHomeDir, "data/archive.sqlite"));
    expect(installed.equals(payload)).toBe(true);

    // Lease acquired and released
    expect(acquireRunLeaseMock).toHaveBeenCalledTimes(1);
    expect(releaseRunLeaseMock).toHaveBeenCalledTimes(1);

    // Activity logged once
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: COMPANY_ID,
        action: "agent.computer_file_uploaded",
        entityType: "agent",
        entityId: AGENT_ID,
      }),
    );

    // Staged object cleaned up
    const objectKey = `${COMPANY_ID}/computer-uploads/${createRes.body.transferId}/payload.bin`;
    const head = await storageService.headObject(COMPANY_ID, objectKey);
    expect(head.exists).toBe(false);

    // Idempotent second commit returns cached result without re-executing or re-logging
    const commitAgain = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitAgain.status).toBe(200);
    expect(commitAgain.body).toEqual(commitRes.body);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
  });

  it("decompresses gzip-encoded uploads inside the computer and verifies uncompressed sha256", async () => {
    await startTestServer();
    const uncompressed = Buffer.from("a".repeat(32_768) + "end-marker", "utf8");
    const compressed = gzipSync(uncompressed);
    const expectedSha = sha256Hex(uncompressed);

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "backups/db.sqlite",
        sizeBytes: uncompressed.length,
        transferSizeBytes: compressed.length,
        sha256: expectedSha,
        contentEncoding: "gzip",
        overwrite: false,
      });
    expect(createRes.status).toBe(201);

    const putRes = await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(compressed);
    expect(putRes.status).toBe(200);

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitRes.status).toBe(200);
    expect(commitRes.body.sizeBytes).toBe(uncompressed.length);
    expect(commitRes.body.sha256).toBe(expectedSha);

    const installed = await fs.readFile(path.join(computerHomeDir, "backups/db.sqlite"));
    expect(installed.equals(uncompressed)).toBe(true);
  });

  it("mints S3 presigned PUT and GET URLs when storage supports presigning and cleans up staged object", async () => {
    const deleteObject = vi.fn(async () => undefined);
    const headObject = vi.fn(async () => ({ exists: true, contentLength: 11 }));
    const presignPutObject = vi.fn(async (_companyId: string, objectKey: string) => ({
      url: `https://example-bucket.s3.us-east-1.amazonaws.com/${objectKey}?X-Amz-Signature=putsig`,
      method: "PUT" as const,
      headers: { "content-type": "application/octet-stream" },
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    }));
    const presignGetObject = vi.fn(async (_companyId: string, objectKey: string) => ({
      url: `https://example-bucket.s3.us-east-1.amazonaws.com/${objectKey}?X-Amz-Signature=getsig`,
      method: "GET" as const,
      headers: {},
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    }));

    const s3StorageMock: StorageService = {
      provider: "s3",
      putFile: vi.fn(),
      getObject: vi.fn(),
      headObject,
      deleteObject,
      presignPutObject,
      presignGetObject,
    };

    const payload = Buffer.from("hello-world", "utf8");
    const expectedSha = sha256Hex(payload);

    executeMock = vi.fn(async (input: { stdin?: string }) => {
      const parsed = JSON.parse(input.stdin ?? "{}") as { downloadUrl: string; remotePath: string };
      expect(parsed.downloadUrl).toContain("X-Amz-Signature=getsig");
      return {
        exitCode: 0,
        timedOut: false,
        stdout: JSON.stringify({
          ok: true,
          remotePath: parsed.remotePath,
          sizeBytes: payload.length,
          sha256: expectedSha,
        }),
        stderr: "",
      };
    });

    await startTestServer({ storage: s3StorageMock });

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "s3-data/file.bin",
        sizeBytes: payload.length,
        sha256: expectedSha,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.uploadTarget).toBe("s3_presigned");
    expect(createRes.body.uploadUrl).toContain("X-Amz-Signature=putsig");
    expect(presignPutObject).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.stringMatching(/\/payload\.bin$/),
      expect.objectContaining({
        contentType: "application/octet-stream",
        contentLength: payload.length,
      }),
    );

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitRes.status).toBe(200);
    expect(presignGetObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.stringMatching(/\/payload\.bin$/),
      { allVersions: true },
    );
  });

  it("denies unauthenticated, agent, and cross-company actors", async () => {
    await startTestServer();
    const body = {
      remotePath: "data/test.bin",
      sizeBytes: 4,
      sha256: sha256Hex("test"),
    };

    currentActor = { type: "none" };
    const unauth = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body);
    expect(unauth.status).toBe(401);

    currentActor = { type: "agent", agentId: AGENT_ID, companyId: COMPANY_ID };
    const agentRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body);
    expect(agentRes.status).toBe(403);

    currentActor = {
      type: "board",
      userId: "user-2",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [OTHER_COMPANY_ID],
    };
    const crossCompany = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body);
    // Cross-company actor receives the same 404 as an unknown agent UUID (no existence oracle)
    expect(crossCompany.status).toBe(404);
    expect(crossCompany.body).toEqual({ error: "Agent not found" });

    mockAgentService.getById.mockResolvedValueOnce(null);
    const missingAgent = await request(baseUrl)
      .post(`/api/agents/99999999-9999-4999-8999-999999999999/computer/files/upload-sessions`)
      .send(body);
    expect(missingAgent.status).toBe(404);
    expect(missingAgent.body).toEqual(crossCompany.body);

    // Download endpoint rejects unauthenticated / invalid bearer tokens
    const badDownload = await request(baseUrl)
      .get("/api/computer-transfers/00000000-0000-4000-8000-000000000000/content")
      .set("authorization", "Bearer invalid-token");
    expect(badDownload.status).toBe(404);
  });

  it("rejects agents without a Paperclip Computer environment", async () => {
    mockPluginForAgentEnvironment.mockResolvedValue(null);
    await startTestServer();

    const res = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "data/test.bin",
        sizeBytes: 4,
        sha256: sha256Hex("test"),
      });
    expect(res.status).toBe(422);
  });

  it("rejects path traversal at session creation and symlink escape inside the computer", async () => {
    await startTestServer();
    const payload = Buffer.from("hello", "utf8");
    const expectedSha = sha256Hex(payload);

    const traversal = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "../../etc/passwd",
        sizeBytes: payload.length,
        sha256: expectedSha,
      });
    expect(traversal.status).toBe(400);

    const abs = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "/etc/passwd",
        sizeBytes: payload.length,
        sha256: expectedSha,
      });
    expect(abs.status).toBe(400);

    // Symlink escape inside $HOME
    const outsideDir = path.join(tempRoot, "outside");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, path.join(computerHomeDir, "escape-link"));

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "escape-link/pwned.txt",
        sizeBytes: payload.length,
        sha256: expectedSha,
      });
    expect(createRes.status).toBe(201);

    await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload)
      .expect(200);

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitRes.status).toBe(400);
    await expect(fs.stat(path.join(outsideDir, "pwned.txt"))).rejects.toThrow();
  });

  it("enforces maxBytes cap on session creation and local upload streaming", async () => {
    await startTestServer({ maxBytes: 16 });

    const tooLargeCreate = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "big.bin",
        sizeBytes: 32,
        sha256: sha256Hex("x".repeat(32)),
      });
    expect(tooLargeCreate.status).toBe(413);

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "small.bin",
        sizeBytes: 8,
        sha256: sha256Hex("12345678"),
      });
    expect(createRes.status).toBe(201);

    const tooLargePut = await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(Buffer.alloc(64, 0x41));
    expect(tooLargePut.status).toBe(413);
  });

  it("fails with 422 on checksum mismatch and cleans up staged object", async () => {
    await startTestServer();
    const actualPayload = Buffer.from("corrupted-bytes", "utf8");
    const wrongSha = sha256Hex("expected-different-bytes");

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "verify/file.bin",
        sizeBytes: actualPayload.length,
        sha256: wrongSha,
      });
    expect(createRes.status).toBe(201);

    await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(actualPayload)
      .expect(200);

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitRes.status).toBe(422);

    // Target file must not exist
    await expect(fs.stat(path.join(computerHomeDir, "verify/file.bin"))).rejects.toThrow();

    // Staged object cleaned up despite failure
    const objectKey = `${COMPANY_ID}/computer-uploads/${createRes.body.transferId}/payload.bin`;
    const head = await storageService.headObject(COMPANY_ID, objectKey);
    expect(head.exists).toBe(false);
  });

  it("returns 409 conflict when overwrite=false and target exists, and replaces when overwrite=true", async () => {
    await startTestServer();
    const targetFile = path.join(computerHomeDir, "existing.sqlite");
    await fs.writeFile(targetFile, "original-content");

    const newPayload = Buffer.from("replacement-content", "utf8");
    const newSha = sha256Hex(newPayload);

    // overwrite: false -> 409 Conflict
    const createNoOverwrite = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "existing.sqlite",
        sizeBytes: newPayload.length,
        sha256: newSha,
        overwrite: false,
      });
    expect(createNoOverwrite.status).toBe(201);

    await request(baseUrl)
      .put(createNoOverwrite.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(newPayload)
      .expect(200);

    const conflictRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createNoOverwrite.body.transferId}/commit`)
      .send({});
    expect(conflictRes.status).toBe(409);
    expect(await fs.readFile(targetFile, "utf8")).toBe("original-content");

    // Staged object cleaned up
    const head = await storageService.headObject(
      COMPANY_ID,
      `${COMPANY_ID}/computer-uploads/${createNoOverwrite.body.transferId}/payload.bin`,
    );
    expect(head.exists).toBe(false);

    // overwrite: true -> 200 OK
    const createOverwrite = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "existing.sqlite",
        sizeBytes: newPayload.length,
        sha256: newSha,
        overwrite: true,
      });
    expect(createOverwrite.status).toBe(201);

    await request(baseUrl)
      .put(createOverwrite.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(newPayload)
      .expect(200);

    const okRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createOverwrite.body.transferId}/commit`)
      .send({});
    expect(okRes.status).toBe(200);
    expect(await fs.readFile(targetFile, "utf8")).toBe("replacement-content");
  });

  it("serializes concurrent commits before headObject so only one runs delivery", async () => {
    let headStarted!: () => void;
    const headStartedPromise = new Promise<void>((resolve) => {
      headStarted = resolve;
    });
    let releaseHead!: () => void;
    const headGate = new Promise<void>((resolve) => {
      releaseHead = resolve;
    });
    const baseStorage = storageService;
    const gatedStorage: StorageService = {
      ...baseStorage,
      async headObject(companyId, objectKey, options) {
        headStarted();
        await headGate;
        return baseStorage.headObject(companyId, objectKey, options);
      },
    };
    await startTestServer({ storage: gatedStorage });

    const payload = Buffer.from("concurrent-commit-test", "utf8");
    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "concurrent/file.bin",
        sizeBytes: payload.length,
        sha256: sha256Hex(payload),
        overwrite: false,
      })
      .expect(201);

    await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload)
      .expect(200);

    const commitUrl = `${baseUrl}/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`;
    const firstCommit = fetch(commitUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await headStartedPromise;

    const secondCommit = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(secondCommit.status).toBe(409);

    releaseHead();
    const firstResult = await firstCommit;
    expect(firstResult.status).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it("supports destination filenames with consecutive dots like backup..sqlite", async () => {
    await startTestServer();
    const payload = Buffer.from("double-dot-filename-ok", "utf8");
    const expectedSha = sha256Hex(payload);

    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "backups/backup..sqlite",
        sizeBytes: payload.length,
        sha256: expectedSha,
      })
      .expect(201);

    await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload)
      .expect(200);

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({})
      .expect(200);
    expect(commitRes.body.remotePath).toBe("backups/backup..sqlite");
    expect((await fs.readFile(path.join(computerHomeDir, "backups/backup..sqlite"))).equals(payload)).toBe(true);
  });

  it("deletes staged objects with allVersions when an uncommitted session expires", async () => {
    let clock = 1_700_000_000_000;
    const deleteSpy = vi.spyOn(storageService, "deleteObject");
    await startTestServer({
      sessionTtlMs: 60_000,
      now: () => clock,
    });

    const payload = Buffer.from("abandoned-upload-bytes", "utf8");
    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "abandoned.bin",
        sizeBytes: payload.length,
        sha256: sha256Hex(payload),
      })
      .expect(201);

    await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload)
      .expect(200);

    const objectKey = `${COMPANY_ID}/computer-uploads/${createRes.body.transferId}/payload.bin`;
    expect((await storageService.headObject(COMPANY_ID, objectKey)).exists).toBe(true);

    // Advance clock past expiry and trigger eviction via a new request
    clock += 120_000;
    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(commitRes.status).toBe(404);

    // Give async expiry cleanup a tick to finish
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(deleteSpy).toHaveBeenCalledWith(COMPANY_ID, objectKey, { allVersions: true });
    expect((await storageService.headObject(COMPANY_ID, objectKey)).exists).toBe(false);
  });

  it("enforces per-company active upload session quota", async () => {
    await startTestServer({ maxActiveSessionsPerCompany: 2 });
    const payload = Buffer.from("quota-test", "utf8");
    const body = {
      remotePath: "quota/file.bin",
      sizeBytes: payload.length,
      sha256: sha256Hex(payload),
    };

    await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body)
      .expect(201);
    await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body)
      .expect(201);

    const third = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body);
    expect(third.status).toBe(429);
  });

  it("reserves quota before awaiting S3 presignPutObject and releases on signing failure", async () => {
    let presignStarted!: () => void;
    const presignStartedPromise = new Promise<void>((resolve) => {
      presignStarted = resolve;
    });
    let failFirstPresign!: (err: Error) => void;
    const firstPresignGate = new Promise<never>((_resolve, reject) => {
      failFirstPresign = reject;
    });
    let calls = 0;

    const s3StorageMock: StorageService = {
      provider: "s3",
      putFile: vi.fn(),
      getObject: vi.fn(),
      headObject: vi.fn(async () => ({ exists: true, contentLength: 8 })),
      deleteObject: vi.fn(async () => undefined),
      presignPutObject: vi.fn(async (_companyId: string, objectKey: string) => {
        calls += 1;
        if (calls === 1) {
          presignStarted();
          return await firstPresignGate;
        }
        return {
          url: `https://example-bucket.s3.us-east-1.amazonaws.com/${objectKey}?X-Amz-Signature=sig`,
          method: "PUT" as const,
          headers: { "content-type": "application/octet-stream", "content-length": "8" },
          expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        };
      }),
      presignGetObject: vi.fn(),
    };

    await startTestServer({ storage: s3StorageMock, maxActiveSessionsPerCompany: 1 });
    const body = {
      remotePath: "s3/file.bin",
      sizeBytes: 8,
      sha256: sha256Hex("12345678"),
    };

    const firstReq = fetch(`${baseUrl}/api/agents/${AGENT_ID}/computer/files/upload-sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    await presignStartedPromise;

    // While first presign is in flight, a concurrent request must hit the quota (429)
    const concurrent = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body);
    expect(concurrent.status).toBe(429);

    // When first presign fails, quota is released so a subsequent request succeeds
    failFirstPresign(new Error("transient_sts_failure"));
    const firstRes = await firstReq;
    expect(firstRes.status).toBe(500);

    const retry = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send(body);
    expect(retry.status).toBe(201);
  });

  it("deduplicates in-flight staged deletions and retries failed cleanups with backoff via runMaintenance", async () => {
    let clock = 1_700_000_000_000;
    let deleteCalls = 0;
    let releaseFirstDelete!: () => void;
    const firstDeleteGate = new Promise<void>((resolve) => {
      releaseFirstDelete = resolve;
    });

    const baseStorage = storageService;
    const flakyStorage: StorageService = {
      ...baseStorage,
      async deleteObject(companyId, objectKey, options) {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          await firstDeleteGate;
          throw new Error("transient_s3_delete_error");
        }
        return baseStorage.deleteObject(companyId, objectKey, options);
      },
    };

    const { uploadService } = await startTestServer({
      storage: flakyStorage,
      sessionTtlMs: 60_000,
      now: () => clock,
    });

    const payload = Buffer.from("cleanup-backoff-test", "utf8");
    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions`)
      .send({
        remotePath: "backoff.bin",
        sizeBytes: payload.length,
        sha256: sha256Hex(payload),
      })
      .expect(201);

    await request(baseUrl)
      .put(createRes.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload)
      .expect(200);

    expect(uploadService.nextDeadlineAt()).toBe(clock + 60_000);

    // Advance past expiry and start maintenance (first delete stays in flight)
    clock += 61_000;
    const maintenancePromise = uploadService.runMaintenance();
    // Overlapping request must NOT trigger a second concurrent delete for the same key
    await request(baseUrl)
      .post(`/api/agents/${AGENT_ID}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({});
    expect(deleteCalls).toBe(1);

    // Fail first delete -> scheduled for backoff retry (not immediate)
    releaseFirstDelete();
    await maintenancePromise;
    expect(uploadService.hasPendingCleanup()).toBe(false);
    expect(uploadService.nextDeadlineAt()).toBe(clock + 1_000);

    // Advance past backoff -> retry succeeds and clears pending cleanup
    clock += 1_500;
    expect(uploadService.hasPendingCleanup()).toBe(true);
    await uploadService.runMaintenance();
    expect(deleteCalls).toBe(2);
    expect(uploadService.nextDeadlineAt()).toBeNull();
    await uploadService.shutdown();
  });
});
