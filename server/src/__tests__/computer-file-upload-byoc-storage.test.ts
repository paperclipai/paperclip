import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Environment } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import {
  createCompanyStorageRouter,
  createMemoryStorageProviderForTest,
} from "../storage/company-storage-router.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageProvider, StorageService } from "../storage/types.js";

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
import { createComputerFileUploadService } from "../services/computer-file-upload.js";
import { createObjectRunLogStore } from "../services/object-run-log-store.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const AGENT_A = "33333333-3333-4333-8333-333333333333";
const AGENT_B = "66666666-6666-4666-8666-666666666666";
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

function createPresigningMemoryProvider(id: "s3" | "azure_blob", origin: string) {
  const objects = new Map<string, { bytes: Buffer; contentType: string; etag: string }>();
  let nextRev = 1;
  const deletedKeys: string[] = [];
  const provider: StorageProvider = {
    id,
    async putObject(input) {
      const bytes = Buffer.isBuffer(input.body)
        ? Buffer.from(input.body)
        : await (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of input.body) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            return Buffer.concat(chunks);
          })();
      objects.set(input.objectKey, { bytes, contentType: input.contentType, etag: `"etag-${nextRev++}"` });
      return { integrity: "server_verified_md5" };
    },
    async getObject(input) {
      const found = objects.get(input.objectKey);
      if (!found) {
        throw Object.assign(new Error("Object not found"), { status: 404, name: "NoSuchKey" });
      }
      return {
        stream: Readable.from(found.bytes),
        contentType: found.contentType,
        contentLength: found.bytes.length,
        etag: found.etag,
      };
    },
    async headObject(input) {
      const found = objects.get(input.objectKey);
      if (!found) return { exists: false };
      return {
        exists: true,
        contentType: found.contentType,
        contentLength: found.bytes.length,
        etag: found.etag,
      };
    },
    async deleteObject(input) {
      deletedKeys.push(input.objectKey);
      objects.delete(input.objectKey);
    },
    async putObjectConditional(input) {
      const existing = objects.get(input.objectKey);
      if ("ifNoneMatch" in input && input.ifNoneMatch === "*" && existing) {
        throw Object.assign(new Error("PreconditionFailed"), {
          status: 412,
          name: "PreconditionFailed",
        });
      }
      if ("ifMatch" in input && input.ifMatch !== undefined && existing?.etag !== input.ifMatch) {
        throw Object.assign(new Error("PreconditionFailed"), {
          status: 412,
          name: "PreconditionFailed",
        });
      }
      const bytes = Buffer.isBuffer(input.body) ? Buffer.from(input.body) : Buffer.alloc(0);
      const etag = `"etag-${nextRev++}"`;
      objects.set(input.objectKey, { bytes, contentType: input.contentType, etag });
      return { etag };
    },
    async listObjects(input) {
      const keys = [...objects.keys()]
        .filter((k) => k.startsWith(input.prefix))
        .sort();
      return { keys };
    },
    async presignPutObject(input) {
      return {
        url: `${origin}/put/${input.objectKey}`,
        method: "PUT",
        headers: { "content-type": input.contentType ?? "application/octet-stream" },
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      };
    },
    async presignGetObject(input) {
      return {
        url: `${origin}/get/${input.objectKey}`,
        method: "GET",
        headers: {},
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      };
    },
  };
  return { provider, objects, deletedKeys };
}

describe("computer file uploads with CompanyStorageRouter", () => {
  let tempRoot: string;
  let server: http.Server | null = null;
  let baseUrl = "";
  let deliveredDownloads: Array<{ downloadUrl: string; downloadHeaders: Record<string, string> }> = [];

  async function startServer(storage: StorageService) {
    const app = express();
    const isRawTransferPut = (req: express.Request) =>
      req.method === "PUT" && /^\/api\/computer-transfers\/[^/]+\/content$/.test(req.path);
    app.use((req, res, next) =>
      isRawTransferPut(req) ? next() : express.json()(req, res, next),
    );

    const uploadService = createComputerFileUploadService({
      db: {} as never,
      storageService: storage,
      environmentRuntime: {
        acquireRunLease: vi.fn(async () => ({
          environment: makeComputerEnvironment(),
          lease: {
            id: "lease-1",
            companyId: COMPANY_A,
            environmentId: ENV_ID,
            providerLeaseId: "provider-lease-1",
            status: "active",
            metadata: {},
          },
          leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null },
        })) as never,
        execute: vi.fn() as never,
        getDriver: (() => ({ releaseRunLease: vi.fn(async () => undefined) })) as never,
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
      downloadGrantSecret: "test-byoc-computer-upload-secret-0123456789abcdef",
      deliverToComputer: async (delivery) => {
        deliveredDownloads.push({
          downloadUrl: delivery.downloadUrl,
          downloadHeaders: delivery.downloadHeaders,
        });
        if (delivery.downloadUrl.includes("/api/computer-transfers/")) {
          const dlRes = await fetch(delivery.downloadUrl, {
            headers: delivery.downloadHeaders,
          });
          expect(dlRes.status).toBe(200);
          const downloaded = Buffer.from(await dlRes.arrayBuffer());
          expect(sha256Hex(downloaded)).toBe(delivery.sha256);
        }
        return {
          remotePath: delivery.remotePath,
          sizeBytes: delivery.sizeBytes,
          sha256: delivery.sha256,
        };
      },
    });

    app.use("/api", computerTransferDownloadRoutes(uploadService, storage));
    app.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = {
        type: "board",
        userId: "user-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [COMPANY_A, COMPANY_B],
      };
      next();
    });
    app.use("/api", computerFileUploadRoutes({} as never, uploadService));
    app.use(errorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    deliveredDownloads = [];
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-byoc-computer-upload-"));
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === AGENT_A) {
        return { id: AGENT_A, companyId: COMPANY_A, defaultEnvironmentId: ENV_ID };
      }
      if (id === AGENT_B) {
        return { id: AGENT_B, companyId: COMPANY_B, defaultEnvironmentId: ENV_ID };
      }
      return null;
    });
    mockEnvironmentService.getById.mockResolvedValue(makeComputerEnvironment());
    mockEnvironmentService.listBoundCompanyIds.mockResolvedValue([]);
    mockInstanceSettingsService.get.mockResolvedValue({ defaultEnvironmentId: null });
    mockPluginForAgentEnvironment.mockResolvedValue({
      id: PLUGIN_ID,
      pluginKey: "paperclip-computer",
      status: "ready",
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("retains local_stream upload and download on local_disk default storage while giving BYO companies presigned cloud URLs", async () => {
    const localStorage = createStorageService(createLocalDiskStorageProvider(tempRoot));
    const byoAzure = createPresigningMemoryProvider("azure_blob", "https://companya.blob.core.windows.net/paperclip");
    let byocEnabled = false;

    const router = createCompanyStorageRouter({
      defaultStorage: localStorage,
      loadCompanyBackendGeneration: async (cid) =>
        byocEnabled && cid === COMPANY_A
          ? {
              generationKey: "gen-azure-1",
              providerId: "azure_blob",
              fallbackReadDefault: false,
              buildProvider: async () => byoAzure.provider,
            }
          : null,
    });

    await startServer(router);
    const payload = Buffer.from("local-default-computer-upload", "utf8");
    const sha = sha256Hex(payload);

    // 1. BYO storage disabled globally -> local_disk must use local_stream (no 422!)
    const localSession = await request(baseUrl)
      .post(`/api/agents/${AGENT_A}/computer/files/upload-sessions`)
      .send({ remotePath: "notes/local.txt", sizeBytes: payload.length, sha256: sha })
      .expect(201);
    expect(localSession.body.uploadTarget).toBe("local_stream");
    expect(localSession.body.uploadUrl).toBe(
      `/api/computer-transfers/${localSession.body.transferId}/content`,
    );

    await request(baseUrl)
      .put(localSession.body.uploadUrl)
      .set("content-type", "application/octet-stream")
      .send(payload)
      .expect(200);

    // Even if BYO storage with fallbackReadDefault: false is turned on BEFORE commit,
    // the pinned local session still downloads from local_disk and succeeds!
    byocEnabled = true;
    const commitLocal = await request(baseUrl)
      .post(`/api/agents/${AGENT_A}/computer/files/upload-sessions/${localSession.body.transferId}/commit`)
      .send({})
      .expect(200);
    expect(commitLocal.body.status).toBe("committed");

    // 2. With BYO enabled: Company A gets presigned Azure Blob URLs, while Company B (no BYO) still gets local_stream!
    const byoSessionA = await request(baseUrl)
      .post(`/api/agents/${AGENT_A}/computer/files/upload-sessions`)
      .send({ remotePath: "notes/azure.txt", sizeBytes: payload.length, sha256: sha })
      .expect(201);
    expect(byoSessionA.body.uploadTarget).toBe("s3_presigned");
    expect(byoSessionA.body.uploadUrl).toContain("https://companya.blob.core.windows.net/paperclip/put/");

    const localSessionB = await request(baseUrl)
      .post(`/api/agents/${AGENT_B}/computer/files/upload-sessions`)
      .send({ remotePath: "notes/company-b.txt", sizeBytes: payload.length, sha256: sha })
      .expect(201);
    expect(localSessionB.body.uploadTarget).toBe("local_stream");
  });

  it("keeps S3 upload sessions bound to their original bucket across mid-flight BYO activation and supports router presignGetObject fallback", async () => {
    const defaultS3 = createPresigningMemoryProvider("s3", "https://default-stack.s3.us-east-1.amazonaws.com");
    const byoAzure = createPresigningMemoryProvider("azure_blob", "https://companya.blob.core.windows.net/paperclip");
    let byoActive = false;

    const router = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultS3.provider),
      loadCompanyBackendGeneration: async (cid) =>
        byoActive && cid === COMPANY_A
          ? {
              generationKey: "gen-azure-cutover",
              providerId: "azure_blob",
              fallbackReadDefault: true,
              buildProvider: async () => byoAzure.provider,
            }
          : null,
    });

    await startServer(router);
    const payload = Buffer.from("in-flight-before-byo-cutover", "utf8");
    const sha = sha256Hex(payload);

    // 1. Start session while Company A is on default S3
    const createRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_A}/computer/files/upload-sessions`)
      .send({ remotePath: "cutover/file.bin", sizeBytes: payload.length, sha256: sha })
      .expect(201);
    expect(createRes.body.uploadUrl).toContain("https://default-stack.s3.us-east-1.amazonaws.com/put/");

    const objectKey = `${COMPANY_A}/computer-uploads/${createRes.body.transferId}/payload.bin`;
    await defaultS3.provider.putObject({
      objectKey,
      body: payload,
      contentType: "application/octet-stream",
      contentLength: payload.length,
    });

    // 2. Activate BYO Azure Blob BEFORE commitSession runs!
    byoActive = true;

    const commitRes = await request(baseUrl)
      .post(`/api/agents/${AGENT_A}/computer/files/upload-sessions/${createRes.body.transferId}/commit`)
      .send({})
      .expect(200);
    expect(commitRes.body.status).toBe("committed");
    // Must sign download URL against defaultS3 (where the staged file lives), NOT empty byoAzure!
    expect(deliveredDownloads).toHaveLength(1);
    expect(deliveredDownloads[0]!.downloadUrl).toContain(
      "https://default-stack.s3.us-east-1.amazonaws.com/get/",
    );
    expect(defaultS3.deletedKeys).toContain(objectKey);
    expect(defaultS3.objects.has(objectKey)).toBe(false);

    // 3. Direct router.presignGetObject also honors fallbackReadDefault when an older object lives only in defaultS3!
    const historicalKey = `${COMPANY_A}/historical/snapshot.tar.gz`;
    await defaultS3.provider.putObject({
      objectKey: historicalKey,
      body: Buffer.from("legacy-snapshot"),
      contentType: "application/gzip",
      contentLength: 15,
    });
    const fallbackPresigned = await router.presignGetObject!(COMPANY_A, historicalKey, {
      expiresInSeconds: 300,
    });
    expect(fallbackPresigned.url).toContain(
      `https://default-stack.s3.us-east-1.amazonaws.com/get/${historicalKey}`,
    );

    const byoKey = `${COMPANY_A}/current/snapshot.tar.gz`;
    await byoAzure.provider.putObject({
      objectKey: byoKey,
      body: Buffer.from("new-snapshot"),
      contentType: "application/gzip",
      contentLength: 12,
    });
    const primaryPresigned = await router.presignGetObject!(COMPANY_A, byoKey, {
      expiresInSeconds: 300,
    });
    expect(primaryPresigned.url).toContain(
      `https://companya.blob.core.windows.net/paperclip/get/${byoKey}`,
    );

    // And if default storage is local_disk (cannot sign GET) and an object exists only in default local_disk,
    // router.presignGetObject refuses with 422 rather than signing a URL to the empty BYO bucket!
    const localOnlyDefault = createMemoryStorageProviderForTest("local_disk");
    await localOnlyDefault.putObject({
      objectKey: historicalKey,
      body: Buffer.from("local-legacy"),
      contentType: "application/octet-stream",
      contentLength: 12,
    });
    const localFallbackRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(localOnlyDefault),
      loadCompanyBackendGeneration: async () => ({
        generationKey: "gen-azure-local-fallback",
        providerId: "azure_blob",
        fallbackReadDefault: true,
        buildProvider: async () => byoAzure.provider,
      }),
    });
    await expect(
      localFallbackRouter.presignGetObject!(COMPANY_A, historicalKey, { expiresInSeconds: 300 }),
    ).rejects.toMatchObject({ status: 422 });

    // 4. Deleting historical files or run logs removes pre-BYO copies from default storage
    // even when fallbackReadDefault is false, and resolveCleanupTargetsForCompanies batches lookups!
    let batchCalls = 0;
    const strictRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultS3.provider),
      loadCompanyBackendGenerations: async (cids) => {
        batchCalls += 1;
        return new Map(
          cids.map((cid) => [
            cid,
            cid === COMPANY_A
              ? {
                  generationKey: "gen-strict-no-fallback",
                  providerId: "azure_blob" as const,
                  fallbackReadDefault: false,
                  buildProvider: async () => byoAzure.provider,
                }
              : null,
          ]),
        );
      },
    });
    const batchTargets = await strictRouter.resolveCleanupTargetsForCompanies([
      COMPANY_A,
      COMPANY_A,
      COMPANY_B,
    ]);
    expect(batchCalls).toBe(1);
    const targetA = batchTargets.get(COMPANY_A)!;
    const targetB = batchTargets.get(COMPANY_B)!;
    expect("error" in targetA).toBe(false);
    expect("error" in targetB).toBe(false);
    if (!("error" in targetA) && !("error" in targetB)) {
      expect(targetA.effectiveProvider).toBe("azure_blob");
      expect(targetB.effectiveProvider).toBe("s3");
    }

    // Broken BYO provider build on Company A isolates its error to Company A without rejecting Company B!
    const isolatedBatchRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultS3.provider),
      loadCompanyBackendGenerations: async (cids) =>
        new Map(
          cids.map((cid) => [
            cid,
            cid === COMPANY_A
              ? {
                  generationKey: "gen-broken-secret",
                  providerId: "azure_blob" as const,
                  fallbackReadDefault: false,
                  buildProvider: async () => {
                    throw new Error("inactive_company_secret");
                  },
                }
              : null,
          ]),
        ),
    });
    const isolatedTargets = await isolatedBatchRouter.resolveCleanupTargetsForCompanies([
      COMPANY_A,
      COMPANY_B,
    ]);
    expect("error" in isolatedTargets.get(COMPANY_A)!).toBe(true);
    expect("error" in isolatedTargets.get(COMPANY_B)!).toBe(false);

    await strictRouter.deleteObject(COMPANY_A, historicalKey);
    expect(defaultS3.objects.has(historicalKey)).toBe(false);

    const strictLogStore = createObjectRunLogStore({
      provider: defaultS3.provider,
      keyPrefix: "run-logs",
      resolveCompanyBackend: async (cid) =>
        cid === COMPANY_A ? { provider: byoAzure.provider, fallbackReadDefault: false } : null,
      assertWriterAuthority: async () => {},
    });
    const preByoLogStore = createObjectRunLogStore({
      provider: defaultS3.provider,
      keyPrefix: "run-logs",
      resolveCompanyBackend: async () => null,
      assertWriterAuthority: async () => {},
    });
    const oldLogHandle = await preByoLogStore.begin({
      companyId: COMPANY_A,
      agentId: AGENT_A,
      runId: "run-pre-byo-delete-check",
      newRun: true,
      assertWriterAuthority: async () => {},
    });
    await preByoLogStore.append(oldLogHandle, {
      stream: "stdout",
      chunk: "pre-byo-log-must-be-deleted\n",
      ts: "2026-12-28T00:05:00.000Z",
      seq: 1,
    });
    await preByoLogStore.finalize(oldLogHandle);
    expect(
      [...defaultS3.objects.keys()].some((k) => k.includes("run-pre-byo-delete-check/objects/")),
    ).toBe(true);

    // Even with fallbackReadDefault: false, remove() MUST delete the historical log payload objects from defaultS3!
    await strictLogStore.remove!(oldLogHandle, new AbortController().signal);
    expect(
      [...defaultS3.objects.keys()].some((k) => k.includes("run-pre-byo-delete-check/objects/")),
    ).toBe(false);
    await expect(preByoLogStore.read(oldLogHandle)).rejects.toThrow();
  });
});
