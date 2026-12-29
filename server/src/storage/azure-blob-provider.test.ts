import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EntraTokenCache } from "../services/microsoft-foundry/entra-token-cache.js";
import { createAzureBlobStorageProvider } from "./azure-blob-provider.js";

interface StoredBlob {
  bytes: Buffer;
  contentType: string;
  etag: string;
  lastModified: string;
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

async function readStreamBytes(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readReqBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

describe("createAzureBlobStorageProvider", () => {
  const accountName = "byocfixtureacct";
  const containerName = "paperclip-company-a";
  const accountKey = Buffer.from("0123456789abcdef0123456789abcdef", "utf8").toString("base64");
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const clientId = "22222222-2222-4222-8222-222222222222";
  const clientSecret = "fixture-entra-client-secret";
  const expectedBearer = "entra_storage_bearer_token_v1";

  let server: Server;
  let baseUrl = "";
  let tokenIssueCount = 0;
  const blobs = new Map<string, StoredBlob>();
  const stagedBlocks = new Map<string, Map<string, Buffer>>();
  const recorded: RecordedRequest[] = [];

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      recorded.push({
        method: req.method ?? "GET",
        url: `${reqUrl.pathname}${reqUrl.search}`,
        headers: req.headers,
      });

      // Mock Entra OAuth2 token endpoint
      if (req.method === "POST" && reqUrl.pathname === `/${tenantId}/oauth2/v2.0/token`) {
        const form = new URLSearchParams((await readReqBody(req)).toString("utf8"));
        if (
          form.get("grant_type") !== "client_credentials" ||
          form.get("client_id") !== clientId ||
          form.get("client_secret") !== clientSecret ||
          form.get("scope") !== "https://storage.azure.com/.default"
        ) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        tokenIssueCount += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: expectedBearer, expires_in: 3600 }));
        return;
      }

      // Authenticate Azure Storage requests: SharedKey, Bearer, or SAS
      const auth = String(req.headers.authorization ?? "");
      const hasValidSas = reqUrl.searchParams.has("sig") && reqUrl.searchParams.get("sv") === "2023-11-03";
      if (!hasValidSas) {
        if (req.headers["x-ms-version"] !== "2023-11-03") {
          res.writeHead(400);
          res.end("Missing x-ms-version");
          return;
        }
        if (auth.startsWith("Bearer ")) {
          if (auth !== `Bearer ${expectedBearer}`) {
            res.writeHead(403);
            res.end("Invalid bearer token");
            return;
          }
        } else if (auth.startsWith(`SharedKey ${accountName}:`)) {
          const providedSig = auth.slice(`SharedKey ${accountName}:`.length);
          if (!providedSig || Buffer.from(providedSig, "base64").length !== 32) {
            res.writeHead(403);
            res.end("Malformed SharedKey signature");
            return;
          }
        } else {
          res.writeHead(401);
          res.end("Missing auth");
          return;
        }
      }

      const prefix = `/${accountName}/${containerName}`;
      if (!reqUrl.pathname.startsWith(prefix)) {
        res.writeHead(404);
        res.end("Unknown container");
        return;
      }

      // Container listObjects: GET /account/container?restype=container&comp=list
      if (
        req.method === "GET" &&
        reqUrl.pathname === prefix &&
        reqUrl.searchParams.get("restype") === "container" &&
        reqUrl.searchParams.get("comp") === "list"
      ) {
        const keyPrefix = reqUrl.searchParams.get("prefix") ?? "";
        const matching = [...blobs.keys()].filter((k) => k.startsWith(keyPrefix)).sort();
        const itemsXml = matching
          .map((name) => `<Blob><Name>${xmlEscape(name)}</Name></Blob>`)
          .join("");
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Blobs>${itemsXml}</Blobs><NextMarker /></EnumerationResults>`,
        );
        return;
      }

      const blobKey = reqUrl.pathname
        .slice(prefix.length + 1)
        .split("/")
        .map((part) => decodeURIComponent(part))
        .join("/");
      const comp = reqUrl.searchParams.get("comp");

      if (req.method === "PUT" && comp === "block") {
        const blockId = reqUrl.searchParams.get("blockid") ?? "";
        const body = await readReqBody(req);
        const sentMd5 = req.headers["content-md5"];
        if (typeof sentMd5 === "string") {
          const actualMd5 = createHash("md5").update(body).digest("base64");
          if (actualMd5 !== sentMd5) {
            res.writeHead(400);
            res.end("Md5Mismatch");
            return;
          }
        }
        let map = stagedBlocks.get(blobKey);
        if (!map) {
          map = new Map();
          stagedBlocks.set(blobKey, map);
        }
        map.set(blockId, body);
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "PUT" && comp === "blocklist") {
        const xml = (await readReqBody(req)).toString("utf8");
        const ids = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/g)].map((m) => m[1]!);
        const map = stagedBlocks.get(blobKey) ?? new Map<string, Buffer>();
        const parts: Buffer[] = [];
        for (const id of ids) {
          const part = map.get(id);
          if (!part) {
            res.writeHead(400);
            res.end("InvalidBlockList");
            return;
          }
          parts.push(part);
        }
        stagedBlocks.delete(blobKey);
        const combined = Buffer.concat(parts);
        const etag = `"${createHash("sha256").update(combined).digest("hex").slice(0, 16)}"`;
        const contentType =
          String(req.headers["x-ms-blob-content-type"] ?? req.headers["content-type"] ?? "application/octet-stream");
        blobs.set(blobKey, {
          bytes: combined,
          contentType,
          etag,
          lastModified: new Date().toUTCString(),
        });
        res.writeHead(201, { ETag: etag });
        res.end();
        return;
      }

      if (req.method === "PUT" && !comp) {
        if (req.headers["x-ms-blob-type"] !== "BlockBlob") {
          res.writeHead(400);
          res.end("Missing BlockBlob header");
          return;
        }
        const existing = blobs.get(blobKey);
        if (req.headers["if-none-match"] === "*" && existing) {
          res.writeHead(409);
          res.end("BlobAlreadyExists");
          return;
        }
        if (typeof req.headers["if-match"] === "string" && existing?.etag !== req.headers["if-match"]) {
          res.writeHead(412);
          res.end("ConditionNotMet");
          return;
        }
        const body = await readReqBody(req);
        const sentMd5 = req.headers["content-md5"];
        if (typeof sentMd5 === "string") {
          const actualMd5 = createHash("md5").update(body).digest("base64");
          if (actualMd5 !== sentMd5) {
            res.writeHead(400);
            res.end("Md5Mismatch");
            return;
          }
        }
        const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
        blobs.set(blobKey, {
          bytes: body,
          contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
          etag,
          lastModified: new Date().toUTCString(),
        });
        res.writeHead(201, { ETag: etag });
        res.end();
        return;
      }

      if (req.method === "HEAD") {
        const found = blobs.get(blobKey);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": found.contentType,
          "Content-Length": String(found.bytes.length),
          ETag: found.etag,
          "Last-Modified": found.lastModified,
        });
        res.end();
        return;
      }

      if (req.method === "GET") {
        const found = blobs.get(blobKey);
        if (!found) {
          res.writeHead(404);
          res.end("BlobNotFound");
          return;
        }
        const rangeHeader = String(req.headers["x-ms-range"] ?? req.headers.range ?? "");
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (match) {
          const start = Number(match[1]);
          const end = Number(match[2]);
          if (start >= found.bytes.length) {
            res.writeHead(416);
            res.end();
            return;
          }
          const slice = found.bytes.subarray(start, Math.min(found.bytes.length, end + 1));
          res.writeHead(206, {
            "Content-Type": found.contentType,
            "Content-Length": String(slice.length),
            ETag: found.etag,
            "Last-Modified": found.lastModified,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "Content-Type": found.contentType,
          "Content-Length": String(found.bytes.length),
          ETag: found.etag,
          "Last-Modified": found.lastModified,
        });
        res.end(found.bytes);
        return;
      }

      if (req.method === "DELETE") {
        blobs.delete(blobKey);
        res.writeHead(202);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    blobs.clear();
    stagedBlocks.clear();
    recorded.length = 0;
    tokenIssueCount = 0;
  });

  it("supports SharedKey single-PUT with verified Content-MD5, range GET, HEAD, conditional PUT, listObjects, SAS presign, and DELETE", async () => {
    const provider = createAzureBlobStorageProvider({
      authMode: "shared_key",
      containerUrl: `${baseUrl}/${accountName}/${containerName}`,
      accountName,
      containerName,
      accountKey,
      prefix: "tenant-root",
      allowInsecureLoopbackForTest: true,
    });

    expect(provider.id).toBe("azure_blob");
    expect(provider.immutableObjectNamespace).toMatch(/^[0-9a-f]{64}$/);

    const payload = Buffer.from("hello azure blob storage from paperclip", "utf8");
    const receipt = await provider.putObject({
      objectKey: "company-1/attachments/readme.txt",
      body: payload,
      contentType: "text/plain",
      contentLength: payload.length,
    });
    expect(receipt).toEqual({ integrity: "server_verified_md5" });

    const head = await provider.headObject({ objectKey: "company-1/attachments/readme.txt" });
    expect(head.exists).toBe(true);
    expect(head.contentLength).toBe(payload.length);
    expect(head.contentType).toBe("text/plain");

    const full = await provider.getObject({ objectKey: "company-1/attachments/readme.txt" });
    expect((await readStreamBytes(full.stream)).toString("utf8")).toBe(payload.toString("utf8"));

    const ranged = await provider.getObject({
      objectKey: "company-1/attachments/readme.txt",
      range: { start: 6, end: 15 },
    });
    expect((await readStreamBytes(ranged.stream)).toString("utf8")).toBe("azure blob");

    // Conditional PUT with If-None-Match: *
    const createdCond = await provider.putObjectConditional!({
      objectKey: "company-1/locks/head.json",
      body: Buffer.from('{"gen":1}'),
      contentType: "application/json",
      contentLength: 9,
      ifNoneMatch: "*",
    });
    expect(createdCond.etag).toBeTruthy();

    await expect(
      provider.putObjectConditional!({
        objectKey: "company-1/locks/head.json",
        body: Buffer.from('{"gen":2}'),
        contentType: "application/json",
        contentLength: 9,
        ifNoneMatch: "*",
      }),
    ).rejects.toThrow();

    const updatedCond = await provider.putObjectConditional!({
      objectKey: "company-1/locks/head.json",
      body: Buffer.from('{"gen":2}'),
      contentType: "application/json",
      contentLength: 9,
      ifMatch: createdCond.etag,
    });
    expect(updatedCond.etag).not.toBe(createdCond.etag);

    const listed = await provider.listObjects!({ prefix: "company-1/" });
    expect(listed.keys).toEqual([
      "company-1/attachments/readme.txt",
      "company-1/locks/head.json",
    ]);

    // Presign PUT & GET with Blob SAS
    const presignedPut = await provider.presignPutObject!({
      objectKey: "company-1/snapshots/home.tar.zst",
      expiresInSeconds: 900,
      contentType: "application/zstd",
    });
    expect(presignedPut.method).toBe("PUT");
    expect(presignedPut.headers["x-ms-blob-type"]).toBe("BlockBlob");
    const putRes = await fetch(presignedPut.url, {
      method: "PUT",
      headers: presignedPut.headers,
      body: Buffer.from("snapshot-bytes"),
    });
    expect(putRes.status).toBe(201);

    const presignedGet = await provider.presignGetObject!({
      objectKey: "company-1/snapshots/home.tar.zst",
      expiresInSeconds: 900,
    });
    const getRes = await fetch(presignedGet.url, {
      method: "GET",
      headers: presignedGet.headers,
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("snapshot-bytes");

    await provider.deleteObject({ objectKey: "company-1/attachments/readme.txt" });
    const afterDelete = await provider.headObject({ objectKey: "company-1/attachments/readme.txt" });
    expect(afterDelete.exists).toBe(false);
  });

  it("streams large uploads using comp=block + comp=blocklist and authenticates with cached Entra Service Principal bearer tokens", async () => {
    const tokenCache = new EntraTokenCache({
      entraAuthorityOriginForTest: baseUrl,
    });
    const provider = createAzureBlobStorageProvider({
      authMode: "entra_service_principal",
      companyId: "33333333-3333-4333-8333-333333333333",
      containerUrl: `${baseUrl}/${accountName}/${containerName}`,
      accountName,
      containerName,
      tenantId,
      clientId,
      clientSecret,
      tokenCache,
      singleUploadThresholdBytesForTest: 32,
      blockSizeBytesForTest: 16,
      allowInsecureLoopbackForTest: true,
    });

    const largeBytes = Buffer.from("0123456789abcdef".repeat(5), "utf8"); // 80 bytes -> 5 blocks of 16 bytes
    await provider.putObject({
      objectKey: "company-1/checkpoints/runner.tar.gz",
      body: Readable.from([largeBytes.subarray(0, 25), largeBytes.subarray(25, 55), largeBytes.subarray(55)]),
      contentType: "application/gzip",
      contentLength: largeBytes.length,
    });

    expect(recorded.filter((r) => r.url.includes("comp=block&") || r.url.endsWith("comp=block")).length).toBeGreaterThanOrEqual(5);
    expect(recorded.some((r) => r.url.includes("comp=blocklist"))).toBe(true);

    const downloaded = await provider.getObject({ objectKey: "company-1/checkpoints/runner.tar.gz" });
    expect(await readStreamBytes(downloaded.stream)).toEqual(largeBytes);
    // Token cache minted only 1 Entra bearer token across all block PUTs + blocklist + GET!
    expect(tokenIssueCount).toBe(1);
  });

  it("enforces strict HTTPS *.blob.core.windows.net SSRF validation when loopback test override is not enabled", () => {
    expect(() =>
      createAzureBlobStorageProvider({
        authMode: "shared_key",
        containerUrl: "http://byocfixtureacct.blob.core.windows.net/container",
        accountKey,
      }),
    ).toThrow(/HTTPS/i);

    expect(() =>
      createAzureBlobStorageProvider({
        authMode: "shared_key",
        containerUrl: "https://169.254.169.254/byocfixtureacct/container",
        accountKey,
      }),
    ).toThrow(/blob\.core\.windows\.net/i);

    expect(() =>
      createAzureBlobStorageProvider({
        authMode: "shared_key",
        containerUrl: "https://attacker.example.com/container",
        accountKey,
      }),
    ).toThrow(/blob\.core\.windows\.net/i);
  });
});
