import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { addAbortSignal, Readable } from "node:stream";
import { conflict, notFound, unprocessable } from "../errors.js";
import {
  defaultEntraTokenCache,
  type EntraTokenCache,
  FOUNDRY_STORAGE_TOKEN_SCOPE,
} from "../services/microsoft-foundry/entra-token-cache.js";
import {
  AZURE_STORAGE_API_VERSION,
  type AzureUserDelegationKey,
  buildUserDelegationKeyRequestXml,
  createBlobServiceSasQuery,
  createBlobUserDelegationSasQuery,
  parseUserDelegationKeyXml,
  parseValidatedAzureContainerUrl,
  signSharedKeyAuthorization,
} from "./azure-blob-sas.js";
export { parseValidatedAzureContainerUrl } from "./azure-blob-sas.js";
import type {
  GetObjectResult,
  HeadObjectResult,
  PresignedUrlResult,
  PresignObjectInput,
  PutObjectInput,
  PutObjectReceipt,
  StorageProvider,
} from "./types.js";

const DEFAULT_SINGLE_PUT_THRESHOLD_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_BLOCK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_USER_DELEGATION_KEY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000 - 60_000;
const USER_DELEGATION_KEY_MIN_REUSE_WINDOW_MS = 60 * 60 * 1000; // 1h
const USER_DELEGATION_KEY_EXPIRY_BUFFER_MS = 5 * 60 * 1000; // 5m

export interface AzureBlobSharedKeyConfig {
  authMode: "shared_key";
  containerUrl: string;
  accountName?: string;
  containerName?: string;
  accountKey: string;
  prefix?: string;
  allowInsecureLoopbackForTest?: boolean;
  singleUploadThresholdBytesForTest?: number;
  blockSizeBytesForTest?: number;
}

export interface AzureBlobEntraServicePrincipalConfig {
  authMode: "entra_service_principal";
  companyId: string;
  containerUrl: string;
  accountName?: string;
  containerName?: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  prefix?: string;
  tokenCache?: EntraTokenCache;
  allowInsecureLoopbackForTest?: boolean;
  singleUploadThresholdBytesForTest?: number;
  blockSizeBytesForTest?: number;
}

export type AzureBlobProviderConfig =
  | AzureBlobSharedKeyConfig
  | AzureBlobEntraServicePrincipalConfig;

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return "";
  return prefix.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

function buildKey(prefix: string, objectKey: string): string {
  const cleanKey = objectKey.replace(/^\/+/, "");
  return prefix ? `${prefix}/${cleanKey}` : cleanKey;
}

function encodeBlobKeyPath(blobKey: string): string {
  return blobKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

async function readAllBytes(input: PutObjectInput): Promise<Buffer> {
  if (Buffer.isBuffer(input.body)) return input.body;
  if (input.sourceFile) {
    input.body.destroy();
    return fs.readFile(input.sourceFile);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of input.body) {
    input.signal?.throwIfAborted();
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function webStreamToNodeReadable(body: ReadableStream<Uint8Array> | null): Readable {
  if (!body) return Readable.from(Buffer.alloc(0));
  const reader = body.getReader();
  return Readable.from(
    (async function* () {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) yield Buffer.from(value);
        }
      } finally {
        reader.releaseLock();
      }
    })(),
  );
}

export function createAzureBlobStorageProvider(
  config: AzureBlobProviderConfig,
): StorageProvider {
  const endpoint = parseValidatedAzureContainerUrl({
    containerUrl: config.containerUrl,
    accountName: config.accountName,
    containerName: config.containerName,
    allowInsecureLoopbackForTest: config.allowInsecureLoopbackForTest,
  });
  const prefix = normalizePrefix(config.prefix);
  const singleThreshold =
    config.singleUploadThresholdBytesForTest ?? DEFAULT_SINGLE_PUT_THRESHOLD_BYTES;
  const blockSize = config.blockSizeBytesForTest ?? DEFAULT_BLOCK_SIZE_BYTES;

  let accountKeyBytes: Buffer | null = null;
  if (config.authMode === "shared_key") {
    const rawKey = config.accountKey.trim();
    if (!rawKey) throw unprocessable("Azure Storage accountKey is required");
    accountKeyBytes = Buffer.from(rawKey, "base64");
    if (accountKeyBytes.length === 0) {
      throw unprocessable("Azure Storage accountKey must be valid base64");
    }
  } else {
    if (!config.tenantId.trim() || !config.clientId.trim() || !config.clientSecret.trim()) {
      throw unprocessable("Azure Entra Service Principal credentials are incomplete");
    }
  }

  function buildBlobUrl(blobKey: string, query?: Record<string, string | undefined>): URL {
    const url = new URL(
      `${endpoint.origin}${endpoint.basePath}/${encodeBlobKeyPath(blobKey)}`,
    );
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, v);
      }
    }
    return url;
  }

  function buildContainerUrl(query: Record<string, string | undefined>): URL {
    const url = new URL(`${endpoint.origin}${endpoint.basePath}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
    return url;
  }

  function buildServiceUrl(query: Record<string, string | undefined>): URL {
    const url = new URL(`${endpoint.origin}${endpoint.serviceBasePath || "/"}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
    return url;
  }

  let cachedDelegationKey: AzureUserDelegationKey | null = null;
  let inFlightDelegationKey: Promise<AzureUserDelegationKey> | null = null;

  async function resolveEntraBearerToken(): Promise<string> {
    if (config.authMode !== "entra_service_principal") {
      throw new Error("Expected entra_service_principal authMode");
    }
    const cache = config.tokenCache ?? defaultEntraTokenCache;
    return cache.getAccessToken({
      companyId: config.companyId,
      connectionId: `azure-blob:${endpoint.accountName}:${endpoint.containerName}`,
      tenantId: config.tenantId,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      scope: FOUNDRY_STORAGE_TOKEN_SCOPE,
    });
  }

  async function resolveUserDelegationKey(
    now: Date,
    requiredExpiry: Date,
  ): Promise<AzureUserDelegationKey> {
    const requiredWithBuffer = requiredExpiry.getTime() + USER_DELEGATION_KEY_EXPIRY_BUFFER_MS;
    if (cachedDelegationKey && cachedDelegationKey.expiresAtMs >= requiredExpiry.getTime()) {
      return cachedDelegationKey;
    }
    if (inFlightDelegationKey) {
      const key = await inFlightDelegationKey;
      if (key.expiresAtMs >= requiredExpiry.getTime()) {
        return key;
      }
    }
    const maxExpiryMs = now.getTime() + MAX_USER_DELEGATION_KEY_LIFETIME_MS;
    if (requiredExpiry.getTime() > maxExpiryMs) {
      throw unprocessable("Azure User Delegation SAS expiry cannot exceed 7 days");
    }
    const keyStartsAt = new Date(now.getTime() - 60_000);
    const keyExpiresAt = new Date(
      Math.min(
        maxExpiryMs,
        Math.max(requiredWithBuffer, now.getTime() + USER_DELEGATION_KEY_MIN_REUSE_WINDOW_MS),
      ),
    );
    const fetchPromise = (async () => {
      const xmlReq = buildUserDelegationKeyRequestXml(keyStartsAt, keyExpiresAt);
      const response = await sendAzureRequest({
        method: "POST",
        url: buildServiceUrl({ restype: "service", comp: "userdelegationkey" }),
        headers: {
          "Content-Type": "application/xml",
          "Content-Length": String(xmlReq.byteLength),
        },
        body: xmlReq,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Azure Blob GetUserDelegationKey failed with HTTP ${response.status}`);
      }
      const xml = await response.text();
      const parsed = parseUserDelegationKeyXml(xml);
      cachedDelegationKey = parsed;
      return parsed;
    })().finally(() => {
      if (inFlightDelegationKey === fetchPromise) {
        inFlightDelegationKey = null;
      }
    });
    inFlightDelegationKey = fetchPromise;
    return fetchPromise;
  }

  async function sendAzureRequest(input: {
    method: "GET" | "PUT" | "POST" | "HEAD" | "DELETE";
    url: URL;
    headers?: Record<string, string>;
    body?: Buffer;
    signal?: AbortSignal;
  }): Promise<Response> {
    input.signal?.throwIfAborted();
    const headers: Record<string, string> = {
      "x-ms-date": new Date().toUTCString(),
      "x-ms-version": AZURE_STORAGE_API_VERSION,
      ...(input.headers ?? {}),
    };
    if (input.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(input.body.byteLength);
    }

    if (config.authMode === "shared_key") {
      headers.Authorization = signSharedKeyAuthorization({
        accountName: endpoint.accountName,
        accountKeyBytes: accountKeyBytes!,
        method: input.method,
        url: input.url,
        headers,
        hasAccountPathPrefix: Boolean(endpoint.serviceBasePath),
      });
    } else {
      const bearer = await resolveEntraBearerToken();
      headers.Authorization = `Bearer ${bearer}`;
    }

    return fetch(input.url.toString(), {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: new Uint8Array(input.body) } : {}),
      redirect: "error",
      signal: input.signal,
    });
  }

  async function uploadSingleBlockBlob(
    blobKey: string,
    bytes: Buffer,
    contentType: string,
    signal?: AbortSignal,
    conditionalHeaders?: Record<string, string>,
  ): Promise<{ etag: string }> {
    const contentMd5 = createHash("md5").update(bytes).digest("base64");
    const response = await sendAzureRequest({
      method: "PUT",
      url: buildBlobUrl(blobKey),
      headers: {
        "x-ms-blob-type": "BlockBlob",
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Content-MD5": contentMd5,
        ...(conditionalHeaders ?? {}),
      },
      body: bytes,
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 409 || response.status === 412) {
        throw Object.assign(
          conflict(`Azure Blob conditional write rejected (${response.status})`),
          {
            name: "PreconditionFailed",
            $metadata: { httpStatusCode: 412 },
          },
        );
      }
      throw new Error(`Azure Blob PutBlob failed with HTTP ${response.status}`);
    }
    const etag = response.headers.get("etag") ?? "";
    await response.body?.cancel().catch(() => {});
    return { etag };
  }

  async function uploadChunkedBlockList(
    blobKey: string,
    input: PutObjectInput,
  ): Promise<PutObjectReceipt> {
    const blockIds: string[] = [];
    let blockIndex = 0;
    let totalSent = 0;

    const stageBlock = async (chunk: Buffer) => {
      blockIndex += 1;
      const blockId = Buffer.from(
        `block-${String(blockIndex).padStart(10, "0")}`,
        "utf8",
      ).toString("base64");
      const contentMd5 = createHash("md5").update(chunk).digest("base64");
      const res = await sendAzureRequest({
        method: "PUT",
        url: buildBlobUrl(blobKey, { comp: "block", blockid: blockId }),
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(chunk.byteLength),
          "Content-MD5": contentMd5,
        },
        body: chunk,
        signal: input.signal,
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        throw new Error(`Azure Blob PutBlock failed with HTTP ${res.status}`);
      }
      blockIds.push(blockId);
      totalSent += chunk.byteLength;
    };

    if (Buffer.isBuffer(input.body)) {
      for (let offset = 0; offset < input.body.byteLength; offset += blockSize) {
        input.signal?.throwIfAborted();
        await stageBlock(input.body.subarray(offset, Math.min(input.body.byteLength, offset + blockSize)));
      }
    } else {
      let pending = Buffer.alloc(0);
      for await (const raw of input.body) {
        input.signal?.throwIfAborted();
        const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        pending = pending.byteLength === 0 ? piece : Buffer.concat([pending, piece]);
        while (pending.byteLength >= blockSize) {
          const slice = pending.subarray(0, blockSize);
          pending = pending.subarray(blockSize);
          await stageBlock(slice);
        }
      }
      if (pending.byteLength > 0) {
        await stageBlock(pending);
      }
    }

    if (totalSent !== input.contentLength) {
      throw new Error(
        `Azure Blob upload byte length mismatch (expected ${input.contentLength}, uploaded ${totalSent})`,
      );
    }

    const xmlBody = Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds
        .map((id) => `<Latest>${id}</Latest>`)
        .join("")}</BlockList>`,
      "utf8",
    );
    const xmlMd5 = createHash("md5").update(xmlBody).digest("base64");
    const commitRes = await sendAzureRequest({
      method: "PUT",
      url: buildBlobUrl(blobKey, { comp: "blocklist" }),
      headers: {
        "Content-Type": "application/xml",
        "Content-Length": String(xmlBody.byteLength),
        "Content-MD5": xmlMd5,
        "x-ms-blob-content-type": input.contentType,
      },
      body: xmlBody,
      signal: input.signal,
    });
    await commitRes.body?.cancel().catch(() => {});
    if (!commitRes.ok) {
      throw new Error(`Azure Blob PutBlockList failed with HTTP ${commitRes.status}`);
    }
    return { integrity: "server_verified_md5" };
  }

  return {
    id: "azure_blob",
    immutableObjectNamespace: createHash("sha256")
      .update(
        JSON.stringify([
          "azure_blob",
          endpoint.origin,
          endpoint.accountName,
          endpoint.containerName,
          prefix,
        ]),
      )
      .digest("hex"),

    async putObject(input: PutObjectInput): Promise<PutObjectReceipt> {
      const blobKey = buildKey(prefix, input.objectKey);
      if (input.contentLength > singleThreshold) {
        return uploadChunkedBlockList(blobKey, input);
      }
      const bytes = await readAllBytes(input);
      if (bytes.byteLength !== input.contentLength) {
        throw new Error(
          `Azure Blob upload byte length mismatch (expected ${input.contentLength}, got ${bytes.byteLength})`,
        );
      }
      await uploadSingleBlockBlob(blobKey, bytes, input.contentType, input.signal);
      return { integrity: "server_verified_md5" };
    },

    async putObjectConditional(input) {
      const blobKey = buildKey(prefix, input.objectKey);
      const bytes = await readAllBytes(input);
      const condHeaders: Record<string, string> = input.ifNoneMatch
        ? { "If-None-Match": input.ifNoneMatch }
        : { "If-Match": input.ifMatch };
      const { etag } = await uploadSingleBlockBlob(
        blobKey,
        bytes,
        input.contentType,
        input.signal,
        condHeaders,
      );
      if (!etag) throw new Error("Azure Blob storage did not return a publication ETag");
      return { etag };
    },

    async getObject(input): Promise<GetObjectResult> {
      const blobKey = buildKey(prefix, input.objectKey);
      const headers: Record<string, string> = {};
      if (input.range) {
        headers["x-ms-range"] = `bytes=${input.range.start}-${input.range.end}`;
      }
      const response = await sendAzureRequest({
        method: "GET",
        url: buildBlobUrl(blobKey),
        headers,
        signal: input.signal,
      });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        throw notFound("Object not found");
      }
      if (response.status === 416) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error("InvalidRange"), { status: 416, code: "InvalidRange" });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Azure Blob GetBlob failed with HTTP ${response.status}`);
      }
      const stream = webStreamToNodeReadable(response.body);
      if (input.signal) addAbortSignal(input.signal, stream);
      const rawLength = response.headers.get("content-length");
      const contentLength =
        rawLength !== null && Number.isFinite(Number(rawLength)) ? Number(rawLength) : undefined;
      const rawLastMod = response.headers.get("last-modified");
      const lastModified = rawLastMod ? new Date(rawLastMod) : undefined;
      return {
        stream,
        contentType: response.headers.get("content-type") ?? undefined,
        contentLength,
        etag: response.headers.get("etag") ?? undefined,
        lastModified: lastModified && !Number.isNaN(lastModified.getTime()) ? lastModified : undefined,
      };
    },

    async headObject(input): Promise<HeadObjectResult> {
      const blobKey = buildKey(prefix, input.objectKey);
      const response = await sendAzureRequest({
        method: "HEAD",
        url: buildBlobUrl(blobKey),
        signal: input.signal,
      });
      await response.body?.cancel().catch(() => {});
      if (response.status === 404) {
        return { exists: false };
      }
      if (!response.ok) {
        throw new Error(`Azure Blob GetBlobProperties failed with HTTP ${response.status}`);
      }
      const rawLength = response.headers.get("content-length");
      const contentLength =
        rawLength !== null && Number.isFinite(Number(rawLength)) ? Number(rawLength) : undefined;
      const rawLastMod = response.headers.get("last-modified");
      const lastModified = rawLastMod ? new Date(rawLastMod) : undefined;
      return {
        exists: true,
        contentType: response.headers.get("content-type") ?? undefined,
        contentLength,
        etag: response.headers.get("etag") ?? undefined,
        lastModified: lastModified && !Number.isNaN(lastModified.getTime()) ? lastModified : undefined,
      };
    },

    async deleteObject(input): Promise<void> {
      const blobKey = buildKey(prefix, input.objectKey);
      const deleteBaseBlob = async () => {
        const response = await sendAzureRequest({
          method: "DELETE",
          url: buildBlobUrl(blobKey),
          headers: { "x-ms-delete-snapshots": "include" },
          signal: input.signal,
        });
        await response.body?.cancel().catch(() => {});
        if (response.status !== 404 && !response.ok) {
          throw new Error(`Azure Blob DeleteBlob failed with HTTP ${response.status}`);
        }
      };

      await deleteBaseBlob();
      if (!input.allVersions) return;

      const listExactBlobVersions = async (): Promise<
        Array<{ versionId?: string; snapshot?: string; isCurrentVersion: boolean }>
      > => {
        const entries: Array<{ versionId?: string; snapshot?: string; isCurrentVersion: boolean }> = [];
        let marker: string | undefined;
        do {
          input.signal?.throwIfAborted();
          const res = await sendAzureRequest({
            method: "GET",
            url: buildContainerUrl({
              restype: "container",
              comp: "list",
              prefix: blobKey,
              include: "versions,snapshots",
              maxresults: "1000",
              marker,
            }),
            signal: input.signal,
          });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`Azure Blob ListBlobs(versions) failed with HTTP ${res.status}`);
          }
          const xml = await res.text();
          for (const match of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
            const block = match[1]!;
            const nameMatch = /<Name>([\s\S]*?)<\/Name>/.exec(block);
            if (!nameMatch || decodeXmlEntities(nameMatch[1]!) !== blobKey) continue;
            const versionMatch = /<VersionId>([\s\S]*?)<\/VersionId>/.exec(block);
            const snapshotMatch = /<Snapshot>([\s\S]*?)<\/Snapshot>/.exec(block);
            const currentMatch = /<IsCurrentVersion>([\s\S]*?)<\/IsCurrentVersion>/.exec(block);
            entries.push({
              versionId: versionMatch?.[1]?.trim() ? decodeXmlEntities(versionMatch[1].trim()) : undefined,
              snapshot: snapshotMatch?.[1]?.trim() ? decodeXmlEntities(snapshotMatch[1].trim()) : undefined,
              isCurrentVersion: currentMatch?.[1]?.trim().toLowerCase() === "true",
            });
          }
          const nextMarkerMatch = /<NextMarker>([\s\S]*?)<\/NextMarker>/.exec(xml);
          marker = nextMarkerMatch?.[1]?.trim()
            ? decodeXmlEntities(nextMarkerMatch[1].trim())
            : undefined;
        } while (marker);
        return entries;
      };

      const versions = await listExactBlobVersions();
      for (const entry of versions) {
        input.signal?.throwIfAborted();
        if (entry.isCurrentVersion) {
          await deleteBaseBlob();
        } else if (entry.versionId) {
          const res = await sendAzureRequest({
            method: "DELETE",
            url: buildBlobUrl(blobKey, { versionid: entry.versionId }),
            signal: input.signal,
          });
          await res.body?.cancel().catch(() => {});
          if (res.status !== 404 && !res.ok) {
            throw new Error(`Azure Blob DeleteBlob(versionId) failed with HTTP ${res.status}`);
          }
        } else if (entry.snapshot) {
          const res = await sendAzureRequest({
            method: "DELETE",
            url: buildBlobUrl(blobKey, { snapshot: entry.snapshot }),
            signal: input.signal,
          });
          await res.body?.cancel().catch(() => {});
          if (res.status !== 404 && !res.ok) {
            throw new Error(`Azure Blob DeleteBlob(snapshot) failed with HTTP ${res.status}`);
          }
        }
      }

      const remaining = await listExactBlobVersions();
      if (remaining.length > 0) {
        throw new Error(
          `Azure Blob version purge incomplete (${remaining.length} version(s) remain)`,
        );
      }
    },

    async listObjects(input) {
      const keyPrefix = buildKey(prefix, input.prefix);
      const response = await sendAzureRequest({
        method: "GET",
        url: buildContainerUrl({
          restype: "container",
          comp: "list",
          prefix: keyPrefix,
          maxresults: "1000",
          marker: input.continuationToken,
        }),
        signal: input.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Azure Blob ListBlobs failed with HTTP ${response.status}`);
      }
      const xml = await response.text();
      const strip = prefix ? prefix.length + 1 : 0;
      const keys = [...xml.matchAll(/<Blob>[\s\S]*?<Name>([\s\S]*?)<\/Name>[\s\S]*?<\/Blob>/g)]
        .map((match) => decodeXmlEntities(match[1]!))
        .filter((fullKey) => (prefix ? fullKey.startsWith(`${prefix}/`) : true))
        .map((fullKey) => fullKey.slice(strip));
      const nextMarkerMatch = /<NextMarker>([\s\S]*?)<\/NextMarker>/.exec(xml);
      const nextMarker = nextMarkerMatch?.[1]?.trim()
        ? decodeXmlEntities(nextMarkerMatch[1].trim())
        : undefined;
      return {
        keys,
        continuationToken: nextMarker,
      };
    },

    async presignPutObject(input: PresignObjectInput): Promise<PresignedUrlResult> {
      const blobKey = buildKey(prefix, input.objectKey);
      const now = new Date();
      const startsAt = new Date(now.getTime() - 60_000);
      const expiresAt = new Date(now.getTime() + input.expiresInSeconds * 1000);
      const baseBlobUrl = buildBlobUrl(blobKey);
      const headers: Record<string, string> = {
        "x-ms-blob-type": "BlockBlob",
        ...(input.contentType ? { "Content-Type": input.contentType } : {}),
      };
      if (config.authMode === "shared_key") {
        const sas = createBlobServiceSasQuery({
          accountName: endpoint.accountName,
          containerName: endpoint.containerName,
          blobKey,
          accountKeyBytes: accountKeyBytes!,
          permissions: "cw",
          startsAt,
          expiresAt,
          allowHttpForLoopback: endpoint.isLoopbackTest,
        });
        return {
          url: `${baseBlobUrl.toString()}?${sas}`,
          method: "PUT",
          headers,
          expiresAt,
        };
      }
      const delegationKey = await resolveUserDelegationKey(now, expiresAt);
      const sas = createBlobUserDelegationSasQuery({
        accountName: endpoint.accountName,
        containerName: endpoint.containerName,
        blobKey,
        delegationKey,
        permissions: "cw",
        startsAt,
        expiresAt,
        allowHttpForLoopback: endpoint.isLoopbackTest,
      });
      return {
        url: `${baseBlobUrl.toString()}?${sas}`,
        method: "PUT",
        headers,
        expiresAt,
      };
    },

    async presignGetObject(input: PresignObjectInput): Promise<PresignedUrlResult> {
      const blobKey = buildKey(prefix, input.objectKey);
      const now = new Date();
      const startsAt = new Date(now.getTime() - 60_000);
      const expiresAt = new Date(now.getTime() + input.expiresInSeconds * 1000);
      const baseBlobUrl = buildBlobUrl(blobKey);
      if (config.authMode === "shared_key") {
        const sas = createBlobServiceSasQuery({
          accountName: endpoint.accountName,
          containerName: endpoint.containerName,
          blobKey,
          accountKeyBytes: accountKeyBytes!,
          permissions: "r",
          startsAt,
          expiresAt,
          allowHttpForLoopback: endpoint.isLoopbackTest,
        });
        return {
          url: `${baseBlobUrl.toString()}?${sas}`,
          method: "GET",
          headers: {},
          expiresAt,
        };
      }
      const delegationKey = await resolveUserDelegationKey(now, expiresAt);
      const sas = createBlobUserDelegationSasQuery({
        accountName: endpoint.accountName,
        containerName: endpoint.containerName,
        blobKey,
        delegationKey,
        permissions: "r",
        startsAt,
        expiresAt,
        allowHttpForLoopback: endpoint.isLoopbackTest,
      });
      return {
        url: `${baseBlobUrl.toString()}?${sas}`,
        method: "GET",
        headers: {},
        expiresAt,
      };
    },
  };
}
