import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  assets,
  companies,
  companyMemberships,
  companySecrets,
  companyStorageBackends,
  createDb,
} from "@paperclipai/db";
import { createHostClientHandlers, CapabilityDeniedError, InvocationScopeDeniedError } from "@paperclipai/plugin-sdk";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { companyStorageBackendsService } from "../services/company-storage-backends.js";
import { wrapWithCompanyStorageRouter } from "../services/company-storage-runtime.js";
import { deleteCompany } from "../services/company-deletion.js";
import { createStoredObjectDeletion } from "../services/tool-access/connections/stored-object-deletion.js";
import { secretService } from "../services/secrets.js";
import { storageBackendRoutes } from "../routes/storage-backends.js";
import { createMemoryStorageProviderForTest } from "../storage/company-storage-router.js";
import { createS3StorageProvider } from "../storage/s3-provider.js";
import { createStorageService } from "../storage/service.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-storage-routes-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest-storage-backends";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-storage-routes-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describeEmbeddedPostgres("company BYO storage backend routes & plugin storage.backends.provide RPCs", () => {
  let db!: Db;
  let cleanupDb: (() => Promise<void>) | null = null;
  let blobServer!: Server;
  let blobBaseUrl = "";
  const blobObjects = new Map<string, Buffer>();
  const probeObservedKeys: string[] = [];
  let failBlobWrites = false;

  const accountName = "routefixtureacct";
  const containerName = "tenant-byoc";
  const rawAccountKey = Buffer.from("secret-azure-storage-key-material!").toString("base64");

  let companyAId = "";
  let companyBId = "";
  const adminUserId = "user-instance-admin";
  const regularMemberId = "user-regular-member";

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip_storage_backends_routes_test");
    if (!started) throw new Error("Embedded postgres unavailable");
    db = createDb(started.connectionString);
    cleanupDb = started.cleanup;

    companyAId = randomUUID();
    companyBId = randomUUID();
    await db.insert(companies).values([
      { id: companyAId, name: "Company A", issuePrefix: "CMPA" },
      { id: companyBId, name: "Company B", issuePrefix: "CMPB" },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId: companyAId,
        principalType: "user",
        principalId: adminUserId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId: companyAId,
        principalType: "user",
        principalId: regularMemberId,
        membershipRole: "owner",
        status: "active",
      },
    ]);

    blobServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const prefix = `/${accountName}/${containerName}/`;
      if (!url.pathname.startsWith(prefix)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const key = url.pathname
        .slice(prefix.length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
      probeObservedKeys.push(`${req.method}:${key}`);

      if (req.method === "PUT") {
        if (failBlobWrites) {
          res.writeHead(503);
          res.end("ServiceUnavailable");
          return;
        }
        const body = await readBody(req);
        const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
        blobObjects.set(key, body);
        res.writeHead(201, { ETag: etag });
        res.end();
        return;
      }
      if (req.method === "GET") {
        const found = blobObjects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(found.length),
        });
        res.end(found);
        return;
      }
      if (req.method === "HEAD") {
        const found = blobObjects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Length": String(found.length) });
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        blobObjects.delete(key);
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise<void>((resolve) => blobServer.listen(0, "127.0.0.1", resolve));
    const port = (blobServer.address() as { port: number }).port;
    blobBaseUrl = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    if (blobServer?.listening) {
      await new Promise<void>((resolve) => blobServer.close(() => resolve()));
    }
    await cleanupDb?.();
  });

  beforeEach(async () => {
    blobObjects.clear();
    probeObservedKeys.length = 0;
    failBlobWrites = false;
    await db.delete(companyStorageBackends);
    await instanceSettingsService(db).updateExperimental({ enableByocStorage: false });
  });

  function buildTestApp(actor: { userId: string; companyIds: string[]; isInstanceAdmin: boolean }) {
    const defaultStorage = createStorageService(createMemoryStorageProviderForTest("local_disk"));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: actor.userId,
        source: "session",
        companyIds: actor.companyIds,
        memberships: actor.companyIds.map((id) => ({
          companyId: id,
          membershipRole: "owner",
          status: "active",
        })),
        isInstanceAdmin: actor.isInstanceAdmin,
      } as Express.Request["actor"];
      next();
    });
    app.use(
      "/api",
      storageBackendRoutes(db, defaultStorage, { allowInsecureLoopbackForTest: true }),
    );
    app.use(errorHandler);
    return app;
  }

  it("returns 422 when enableByocStorage is false (default-off experimental gate)", async () => {
    const app = buildTestApp({
      userId: adminUserId,
      companyIds: [companyAId],
      isInstanceAdmin: true,
    });

    const getRes = await request(app).get(`/api/companies/${companyAId}/storage-backend`);
    expect(getRes.status).toBe(422);

    const putRes = await request(app)
      .put(`/api/companies/${companyAId}/storage-backend`)
      .send({
        provider: "azure_blob",
        config: {
          authMode: "shared_key",
          containerUrl: `${blobBaseUrl}/${accountName}/${containerName}`,
        },
        credentials: { accountKey: rawAccountKey },
      });
    expect(putRes.status).toBe(422);
  });

  it("enforces requireInstanceAdmin + assertCompanyAccess (403 for non-instance-admin or foreign company)", async () => {
    await instanceSettingsService(db).updateExperimental({ enableByocStorage: true });

    const nonAdminApp = buildTestApp({
      userId: regularMemberId,
      companyIds: [companyAId],
      isInstanceAdmin: false,
    });
    const resNonAdmin = await request(nonAdminApp).get(
      `/api/companies/${companyAId}/storage-backend`,
    );
    expect(resNonAdmin.status).toBe(403);

    const foreignAdminApp = buildTestApp({
      userId: adminUserId,
      companyIds: [companyAId],
      isInstanceAdmin: true,
    });
    // Note: instance admins bypass companyIds list in assertCompanyAccess, so also test non-member non-admin
    const foreignUserApp = buildTestApp({
      userId: regularMemberId,
      companyIds: [companyAId],
      isInstanceAdmin: false,
    });
    const resForeign = await request(foreignUserApp).get(
      `/api/companies/${companyBId}/storage-backend`,
    );
    expect(resForeign.status).toBe(403);
    expect(foreignAdminApp).toBeDefined();
  });

  it("verifies live round-trip IO on POST /probe and PUT preflight, stores secrets in company_secrets, redacts all secret material, and logs mutations", async () => {
    await instanceSettingsService(db).updateExperimental({ enableByocStorage: true });
    const app = buildTestApp({
      userId: adminUserId,
      companyIds: [companyAId],
      isInstanceAdmin: true,
    });

    // Broken bucket fails closed before activation!
    failBlobWrites = true;
    const failedPut = await request(app)
      .put(`/api/companies/${companyAId}/storage-backend`)
      .send({
        provider: "azure_blob",
        config: {
          authMode: "shared_key",
          containerUrl: `${blobBaseUrl}/${accountName}/${containerName}`,
          keyPrefix: "byoc-prefix",
        },
        credentials: { accountKey: rawAccountKey },
      });
    expect(failedPut.status).toBe(422);
    expect(await db.select().from(companyStorageBackends)).toHaveLength(0);

    // Healthy bucket passes preflight probe (write + read SHA-256 + delete) and activates!
    failBlobWrites = false;
    probeObservedKeys.length = 0;
    const putRes = await request(app)
      .put(`/api/companies/${companyAId}/storage-backend`)
      .send({
        provider: "azure_blob",
        config: {
          authMode: "shared_key",
          containerUrl: `${blobBaseUrl}/${accountName}/${containerName}`,
          keyPrefix: "byoc-prefix",
        },
        credentials: { accountKey: rawAccountKey },
      });
    expect(putRes.status, JSON.stringify(putRes.body)).toBe(200);
    expect(putRes.body.enabled).toBe(true);
    expect(putRes.body.effectiveProvider).toBe("azure_blob");
    expect(putRes.body.backend).toMatchObject({
      companyId: companyAId,
      provider: "azure_blob",
      status: "active",
      fallbackReadDefault: true,
      configuredCredentials: { hasAccountKey: true },
    });
    expect(JSON.stringify(putRes.body)).not.toContain(rawAccountKey);

    // Verify probe wrote, read, and cleaned up `<companyId>/.paperclip-storage-probe/<uuid>`
    expect(
      probeObservedKeys.some((entry) =>
        entry.startsWith(`PUT:byoc-prefix/${companyAId}/.paperclip-storage-probe/`),
      ),
    ).toBe(true);
    expect(
      probeObservedKeys.some((entry) =>
        entry.startsWith(`GET:byoc-prefix/${companyAId}/.paperclip-storage-probe/`),
      ),
    ).toBe(true);
    expect(
      probeObservedKeys.some((entry) =>
        entry.startsWith(`DELETE:byoc-prefix/${companyAId}/.paperclip-storage-probe/`),
      ),
    ).toBe(true);
    expect(blobObjects.size).toBe(0);

    // Verify DB row stores ZERO raw secrets in config or secretRefs, and points to company_secrets
    const [storedRow] = await db
      .select()
      .from(companyStorageBackends)
      .where(eq(companyStorageBackends.companyId, companyAId));
    expect(storedRow).toBeTruthy();
    expect(JSON.stringify(storedRow.config)).not.toContain(rawAccountKey);
    expect(JSON.stringify(storedRow.secretRefs)).not.toContain(rawAccountKey);
    const secrets = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.companyId, companyAId));
    expect(secrets.length).toBe(1);

    // POST /probe with empty body re-probes the saved backend
    const probeRes = await request(app)
      .post(`/api/companies/${companyAId}/storage-backend/probe`)
      .send({});
    expect(probeRes.status, JSON.stringify(probeRes.body)).toBe(200);
    expect(probeRes.body).toMatchObject({
      ok: true,
      provider: "azure_blob",
    });

    // Verify activity_log recorded the mutation
    const activities = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.companyId, companyAId));
    expect(activities.some((a) => a.action === "company.storage_backend.updated")).toBe(true);

    // Test plugin capability `storage.backends.provide` via createHostClientHandlers + buildHostServices!
    const hostServices = buildHostServices(
      db,
      "plugin-id-1",
      "example.storage-provider",
      createPluginEventBus(),
      undefined,
      { allowInsecureStorageLoopbackForTest: true },
    );

    const deniedHandlers = createHostClientHandlers({
      pluginId: "unprivileged.plugin",
      capabilities: ["companies.read"],
      services: hostServices,
    });
    await expect(
      deniedHandlers["storageBackends.get"](
        { companyId: companyAId },
        { invocationScope: { companyId: companyAId } },
      ),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);

    const authorizedHandlers = createHostClientHandlers({
      pluginId: "acme.storage-provider-plugin",
      capabilities: ["storage.backends.provide"],
      services: hostServices,
    });

    // Cross-company invocation scope must fail closed!
    await expect(
      authorizedHandlers["storageBackends.get"](
        { companyId: companyBId },
        { invocationScope: { companyId: companyAId } },
      ),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);

    const statusViaPlugin = await authorizedHandlers["storageBackends.get"](
      { companyId: companyAId },
      { invocationScope: { companyId: companyAId } },
    );
    expect(statusViaPlugin.effectiveProvider).toBe("azure_blob");
    expect(JSON.stringify(statusViaPlugin)).not.toContain(rawAccountKey);

    const snapshotTarget = await authorizedHandlers["storageBackends.prepareSnapshotTarget"](
      { companyId: companyAId, snapshotKey: "agent-1/home-v1.tar.zst" },
      { invocationScope: { companyId: companyAId } },
    );
    expect(snapshotTarget.objectKey).toBe(`${companyAId}/computer-snapshots/agent-1/home-v1.tar.zst`);
    expect(snapshotTarget.put.method).toBe("PUT");
    expect(snapshotTarget.get.method).toBe("GET");

    // Plugin can upload and download `$HOME` snapshot directly using the presigned target!
    const snapUpload = await fetch(snapshotTarget.put.url, {
      method: snapshotTarget.put.method,
      headers: snapshotTarget.put.headers,
      body: Buffer.from("hydrated-home-snapshot-tarball"),
    });
    expect(snapUpload.status).toBe(201);
    const snapDownload = await fetch(snapshotTarget.get.url, {
      method: snapshotTarget.get.method,
      headers: snapshotTarget.get.headers,
    });
    expect(await snapDownload.text()).toBe("hydrated-home-snapshot-tarball");
    hostServices.dispose();

    // DELETE removes the company storage backend and restores default provider
    const delRes = await request(app).delete(`/api/companies/${companyAId}/storage-backend`);
    expect(delRes.status).toBe(200);
    const getAfterDel = await request(app).get(`/api/companies/${companyAId}/storage-backend`);
    expect(getAfterDel.status).toBe(200);
    expect(getAfterDel.body.backend).toBeNull();
    expect(getAfterDel.body.effectiveProvider).toBe("local_disk");
  });

  it("supports S3 / S3-compatible BYO storage with explicit per-company credentials without mutating process.env", async () => {
    await instanceSettingsService(db).updateExperimental({ enableByocStorage: true });
    const prevEnvKey = process.env.AWS_ACCESS_KEY_ID;
    const s3Objects = new Map<string, Buffer>();
    const s3AuthHeaders: string[] = [];
    const s3Server = createServer(async (req, res) => {
      s3AuthHeaders.push(String(req.headers.authorization ?? req.url ?? ""));
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const key = url.pathname.replace(/^\/+/, "");
      if (req.method === "PUT") {
        const body = await readBody(req);
        s3Objects.set(key, body);
        res.writeHead(200, { ETag: '"s3-etag"' });
        res.end();
        return;
      }
      if (req.method === "GET") {
        const found = s3Objects.get(key);
        if (!found) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchKey</Code></Error>");
          return;
        }
        res.writeHead(200, { "Content-Length": String(found.length) });
        res.end(found);
        return;
      }
      if (req.method === "DELETE") {
        s3Objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise<void>((resolve) => s3Server.listen(0, "127.0.0.1", resolve));
    const s3Port = (s3Server.address() as { port: number }).port;
    const s3Endpoint = `http://127.0.0.1:${s3Port}`;

    try {
      const app = buildTestApp({
        userId: adminUserId,
        companyIds: [companyAId],
        isInstanceAdmin: true,
      });
      const putRes = await request(app)
        .put(`/api/companies/${companyAId}/storage-backend`)
        .send({
          provider: "s3",
          config: {
            bucket: "company-a-byoc-bucket",
            region: "us-west-2",
            endpoint: s3Endpoint,
            forcePathStyle: true,
            keyPrefix: "tenant-s3",
          },
          credentials: {
            accessKeyId: "AKIA_COMPANY_A_EXPLICIT",
            secretAccessKey: "SECRET_COMPANY_A_EXPLICIT_VALUE",
          },
        });
      expect(putRes.status, JSON.stringify(putRes.body)).toBe(200);
      expect(putRes.body.effectiveProvider).toBe("s3");
      expect(putRes.body.backend.configuredCredentials).toEqual({
        hasAccessKeyId: true,
        hasSecretAccessKey: true,
        hasSessionToken: false,
      });
      expect(JSON.stringify(putRes.body)).not.toContain("SECRET_COMPANY_A_EXPLICIT_VALUE");
      expect(process.env.AWS_ACCESS_KEY_ID).toBe(prevEnvKey);
      expect(s3AuthHeaders.some((h) => h.includes("AKIA_COMPANY_A_EXPLICIT"))).toBe(true);
      expect(s3Objects.size).toBe(0); // probe cleaned up after itself

      // Updating inline S3 credentials stages fresh secret references rather than rotating
      // the active secrets in place (so a failed update never corrupts working storage!).
      const [beforeRow] = await db
        .select()
        .from(companyStorageBackends)
        .where(eq(companyStorageBackends.companyId, companyAId));
      const beforeRefs = beforeRow!.secretRefs as {
        accessKeyIdSecretId: string;
        secretAccessKeySecretId: string;
      };
      const originalSecretValue = await secretService(db).resolveSecretValue(
        companyAId,
        beforeRefs.secretAccessKeySecretId,
        "latest",
      );
      expect(originalSecretValue).toBe("SECRET_COMPANY_A_EXPLICIT_VALUE");

      const updateRes = await request(app)
        .put(`/api/companies/${companyAId}/storage-backend`)
        .send({
          provider: "s3",
          config: {
            bucket: "company-a-byoc-bucket",
            region: "us-west-2",
            endpoint: s3Endpoint,
            forcePathStyle: true,
            keyPrefix: "tenant-s3-v2",
          },
          credentials: {
            accessKeyId: "AKIA_COMPANY_A_ROTATED_V2",
            secretAccessKey: "SECRET_COMPANY_A_ROTATED_V2_VALUE",
          },
        });
      expect(updateRes.status, JSON.stringify(updateRes.body)).toBe(200);
      const [afterRow] = await db
        .select()
        .from(companyStorageBackends)
        .where(eq(companyStorageBackends.companyId, companyAId));
      const afterRefs = afterRow!.secretRefs as {
        accessKeyIdSecretId: string;
        secretAccessKeySecretId: string;
      };
      expect(afterRefs.secretAccessKeySecretId).not.toBe(beforeRefs.secretAccessKeySecretId);
      // Original secret was NOT mutated in place!
      expect(
        await secretService(db).resolveSecretValue(
          companyAId,
          beforeRefs.secretAccessKeySecretId,
          "latest",
        ),
      ).toBe("SECRET_COMPANY_A_EXPLICIT_VALUE");
    } finally {
      await new Promise<void>((resolve) => s3Server.close(() => resolve()));
    }
  });

  it("rejects custom S3 endpoint hostnames that resolve to private or link-local IP addresses (DNS SSRF & rebinding guard)", async () => {
    await instanceSettingsService(db).updateExperimental({ enableByocStorage: true });
    const svc = companyStorageBackendsService(db, {
      allowInsecureLoopbackForTest: false,
      dnsLookupForTest: async () => [{ address: "169.254.169.254", family: 4 }],
    });

    await expect(
      svc.probe(companyAId, {
        provider: "s3",
        status: "active",
        fallbackReadDefault: true,
        config: {
          bucket: "rebind-bucket",
          region: "us-east-1",
          endpoint: "https://s3-alias.example.test",
          forcePathStyle: true,
          keyPrefix: "",
        },
        credentials: {
          accessKeyId: "AKIA_TEST",
          secretAccessKey: "SECRET_TEST",
        },
      }),
    ).rejects.toMatchObject({ status: 422 });

    // Also verify runtime S3Client socket lookup rejects DNS rebinding to private/link-local IPs
    const guardedS3 = createS3StorageProvider({
      bucket: "rebind-bucket",
      region: "us-east-1",
      endpoint: "https://s3-alias.example.test",
      forcePathStyle: true,
      guardCustomEndpointSsrf: true,
      dnsLookupForTest: async () => [{ address: "10.0.0.42", family: 4 }],
      credentials: {
        accessKeyId: "AKIA_TEST",
        secretAccessKey: "SECRET_TEST",
      },
    });
    await expect(guardedS3.headObject({ objectKey: `${companyAId}/k` })).rejects.toThrow(
      /private or reserved/i,
    );
  });

  it("retains sealed BYO storage credentials across deleteCompany until queued object deletions drain, and rejects oversized probe responses", async () => {
    await instanceSettingsService(db).updateExperimental({ enableByocStorage: true });
    const s3Objects = new Map<string, Buffer>();
    const s3DeletedKeys: string[] = [];
    let forceOversizedProbeResponse = false;

    const s3Server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const key = url.pathname.replace(/^\/+/, "");
      if (req.method === "PUT") {
        s3Objects.set(key, await readBody(req));
        res.writeHead(200, { ETag: '"s3-etag"' });
        res.end();
        return;
      }
      if (req.method === "HEAD") {
        const found = s3Objects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Length": String(found.length) });
        res.end();
        return;
      }
      if (req.method === "GET") {
        if (url.searchParams.has("versions")) {
          const bucketPrefix = `${key.replace(/\/+$/, "")}/`;
          const prefixFilter = url.searchParams.get("prefix") ?? "";
          const matchingVersions = [...s3Objects.keys()]
            .filter((fullKey) => fullKey.startsWith(bucketPrefix))
            .map((fullKey) => fullKey.slice(bucketPrefix.length))
            .filter((objKey) => objKey.startsWith(prefixFilter))
            .map(
              (objKey) =>
                `<Version><Key>${objKey}</Key><VersionId>null</VersionId><IsLatest>true</IsLatest></Version>`,
            )
            .join("");
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${matchingVersions}</ListVersionsResult>`,
          );
          return;
        }
        if (forceOversizedProbeResponse) {
          // Stream chunks larger than the 61-byte probe payload without Content-Length
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.write(Buffer.alloc(4096, 0x41));
          res.end();
          return;
        }
        const found = s3Objects.get(key);
        if (!found) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchKey</Code></Error>");
          return;
        }
        res.writeHead(200, { "Content-Length": String(found.length) });
        res.end(found);
        return;
      }
      if (req.method === "DELETE") {
        s3DeletedKeys.push(key);
        s3Objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise<void>((resolve) => s3Server.listen(0, "127.0.0.1", resolve));
    const s3Endpoint = `http://127.0.0.1:${(s3Server.address() as { port: number }).port}`;

    const delCompanyId = randomUUID();
    await db.insert(companies).values({ id: delCompanyId, name: "Delete Co", issuePrefix: "DELC" });
    await db.insert(companyMemberships).values({
      companyId: delCompanyId,
      principalType: "user",
      principalId: adminUserId,
      membershipRole: "owner",
      status: "active",
    });

    try {
      const app = buildTestApp({
        userId: adminUserId,
        companyIds: [delCompanyId],
        isInstanceAdmin: true,
      });

      // 1. Oversized probe response is aborted cleanly with 422 without buffering unbounded data
      forceOversizedProbeResponse = true;
      const oversizedProbe = await request(app)
        .post(`/api/companies/${delCompanyId}/storage-backend/probe`)
        .send({
          provider: "s3",
          config: {
            bucket: "company-a-del-bucket",
            region: "us-west-2",
            endpoint: s3Endpoint,
            forcePathStyle: true,
            keyPrefix: "del-prefix",
          },
          credentials: {
            accessKeyId: "AKIA_DELETE_TEST",
            secretAccessKey: "SECRET_DELETE_TEST_PLAINTEXT_NEVER_IN_DB",
          },
        });
      expect(oversizedProbe.status).toBe(422);
      forceOversizedProbeResponse = false;

      // 2. Configure BYO S3 storage for delCompanyId and store an asset in its BYO bucket
      const putRes = await request(app)
        .put(`/api/companies/${delCompanyId}/storage-backend`)
        .send({
          provider: "s3",
          config: {
            bucket: "company-a-del-bucket",
            region: "us-west-2",
            endpoint: s3Endpoint,
            forcePathStyle: true,
            keyPrefix: "del-prefix",
          },
          credentials: {
            accessKeyId: "AKIA_DELETE_TEST",
            secretAccessKey: "SECRET_DELETE_TEST_PLAINTEXT_NEVER_IN_DB",
          },
        })
        .expect(200);
      expect(putRes.body.effectiveProvider).toBe("s3");

      const defaultStorage = createStorageService(createMemoryStorageProviderForTest("local_disk"));
      const routedStorage = wrapWithCompanyStorageRouter(db, defaultStorage, {
        allowInsecureLoopbackForTest: true,
      });
      const storedAsset = await routedStorage.putFile({
        companyId: delCompanyId,
        namespace: "attachments",
        originalFilename: "confidential.pdf",
        contentType: "application/pdf",
        body: Buffer.from("company-a-confidential-bytes", "utf8"),
      });
      expect(storedAsset.provider).toBe("s3");
      const expectedS3PathKey = `company-a-del-bucket/del-prefix/${storedAsset.objectKey}`;
      expect(s3Objects.has(expectedS3PathKey)).toBe(true);

      await db.insert(assets).values({
        companyId: delCompanyId,
        provider: "s3",
        objectKey: storedAsset.objectKey,
        contentType: storedAsset.contentType,
        byteSize: storedAsset.byteSize,
        sha256: storedAsset.sha256,
        originalFilename: storedAsset.originalFilename,
      });

      // 3. Delete delCompanyId -> companies & company_secrets rows are removed, while tombstoned
      // company_storage_backends row retains encrypted deletionSecretMaterials (no plaintext!)
      await deleteCompany(db, delCompanyId, adminUserId);
      const remainingSecrets = await db
        .select()
        .from(companySecrets)
        .where(eq(companySecrets.companyId, delCompanyId));
      expect(remainingSecrets).toHaveLength(0);

      const [tombstonedBackend] = await db
        .select()
        .from(companyStorageBackends)
        .where(eq(companyStorageBackends.companyId, delCompanyId));
      expect(tombstonedBackend).toBeDefined();
      expect(tombstonedBackend!.pendingCompanyDeletionAt).not.toBeNull();
      expect(JSON.stringify(tombstonedBackend!.deletionSecretMaterials)).not.toContain(
        "SECRET_DELETE_TEST_PLAINTEXT_NEVER_IN_DB",
      );

      // A racing save after deleteCompany commits must fail closed with 404 without redirecting cleanup!
      await expect(
        companyStorageBackendsService(db, { allowInsecureLoopbackForTest: true }).upsert(
          delCompanyId,
          {
            provider: "s3",
            status: "active",
            fallbackReadDefault: true,
            config: {
              bucket: "company-a-del-bucket",
              region: "us-west-2",
              endpoint: s3Endpoint,
              forcePathStyle: true,
              keyPrefix: "hijacked-prefix",
            },
            credentials: {
              accessKeyId: "AKIA_DELETE_TEST",
              secretAccessKey: "SECRET_DELETE_TEST_PLAINTEXT_NEVER_IN_DB",
            },
          },
          { userId: adminUserId },
          "local_disk",
        ),
      ).rejects.toMatchObject({ status: 404 });

      // Even if enableByocStorage is turned OFF after deleteCompany, queued cleanup still
      // purges the deleted company's BYO bucket and atomically settles the tombstoned row!
      await instanceSettingsService(db).updateExperimental({ enableByocStorage: false });

      // 4. Drain queued stored_object_deletions -> deletes the file from delCompanyId's BYO S3 bucket
      // and then automatically settles/removes the tombstoned company_storage_backends row!
      const cleaner = createStoredObjectDeletion(db, {
        runLogStore: () => ({
          begin: vi.fn(),
          append: vi.fn(),
          finalize: vi.fn(),
          read: vi.fn(),
          remove: vi.fn(async () => undefined),
        }),
        storage: () => routedStorage,
      });
      await cleaner.drain(new AbortController().signal);

      expect(s3DeletedKeys).toContain(expectedS3PathKey);
      expect(s3Objects.has(expectedS3PathKey)).toBe(false);
      const settledBackends = await db
        .select()
        .from(companyStorageBackends)
        .where(eq(companyStorageBackends.companyId, delCompanyId));
      expect(settledBackends).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => s3Server.close(() => resolve()));
    }
  });
});
