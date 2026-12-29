import { Readable } from "node:stream";
import type { StorageProvider as StorageProviderId } from "@paperclipai/shared";
import { badRequest, forbidden, HttpError, unprocessable } from "../errors.js";
import { createStorageService } from "./service.js";
import type {
  DeleteObjectInput,
  GetObjectInput,
  GetObjectResult,
  HeadObjectResult,
  PresignedUrlResult,
  PresignObjectInput,
  PutFileInput,
  PutFileResult,
  StorageProvider,
  StorageService,
} from "./types.js";

const ROUTER_BRAND = Symbol.for("paperclip.companyStorageRouter");
const DEFAULT_CACHE_TTL_MS = 60_000;

export interface ResolvedCompanyStorageBackend {
  provider: StorageProvider;
  fallbackReadDefault: boolean;
}

export interface CompanyStorageRouter extends StorageService {
  readonly [ROUTER_BRAND]: true;
  invalidateCompany(companyId?: string): void;
  resolveProviderForCompany(companyId: string): Promise<ResolvedCompanyStorageBackend | null>;
  effectiveProviderIdForCompany(companyId: string): Promise<StorageProviderId>;
}

export interface CreateCompanyStorageRouterOptions {
  defaultStorage: StorageService;
  isByocStorageEnabled: () => Promise<boolean>;
  loadCompanyBackend: (companyId: string) => Promise<ResolvedCompanyStorageBackend | null>;
  cacheTtlMs?: number;
  now?: () => number;
}

const activeRouters = new Set<CompanyStorageRouter>();

export function invalidateCompanyStorageRouterCache(companyId?: string): void {
  for (const router of activeRouters) {
    router.invalidateCompany(companyId);
  }
}

export function isCompanyStorageRouter(service: StorageService): service is CompanyStorageRouter {
  return Boolean(service && typeof service === "object" && ROUTER_BRAND in service);
}

function ensureCompanyPrefix(companyId: string, objectKey: string): void {
  if (!companyId || !companyId.trim()) {
    throw unprocessable("companyId is required");
  }
  const expectedPrefix = `${companyId}/`;
  if (!objectKey.startsWith(expectedPrefix)) {
    throw forbidden("Object does not belong to company");
  }
  if (objectKey.includes("..")) {
    throw badRequest("Invalid object key");
  }
}

function isObjectNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof HttpError && err.status === 404) return true;
  const candidate = err as {
    status?: number;
    statusCode?: number;
    name?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    candidate.status === 404 ||
    candidate.statusCode === 404 ||
    candidate.$metadata?.httpStatusCode === 404 ||
    candidate.name === "NoSuchKey" ||
    candidate.name === "NotFound" ||
    candidate.code === "NoSuchKey" ||
    candidate.code === "ENOENT"
  );
}

interface CachedCompanyBackendEntry {
  resolved: {
    provider: StorageProvider;
    service: StorageService;
    fallbackReadDefault: boolean;
  } | null;
  expiresAtMs: number;
}

export function createCompanyStorageRouter(
  options: CreateCompanyStorageRouterOptions,
): CompanyStorageRouter {
  if (isCompanyStorageRouter(options.defaultStorage)) {
    return options.defaultStorage;
  }

  const { defaultStorage, isByocStorageEnabled, loadCompanyBackend } = options;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedCompanyBackendEntry>();
  const inFlight = new Map<string, Promise<CachedCompanyBackendEntry["resolved"]>>();

  async function resolveForCompany(
    companyId: string,
  ): Promise<CachedCompanyBackendEntry["resolved"]> {
    if (!(await isByocStorageEnabled())) {
      return null;
    }
    const nowMs = now();
    const hit = cache.get(companyId);
    if (hit && hit.expiresAtMs > nowMs) {
      return hit.resolved;
    }
    const pending = inFlight.get(companyId);
    if (pending) return pending;

    const loadPromise = loadCompanyBackend(companyId)
      .then((loaded) => {
        const resolved = loaded
          ? {
              provider: loaded.provider,
              service: createStorageService(loaded.provider),
              fallbackReadDefault: loaded.fallbackReadDefault,
            }
          : null;
        cache.set(companyId, {
          resolved,
          expiresAtMs: now() + cacheTtlMs,
        });
        return resolved;
      })
      .finally(() => {
        if (inFlight.get(companyId) === loadPromise) {
          inFlight.delete(companyId);
        }
      });

    inFlight.set(companyId, loadPromise);
    return loadPromise;
  }

  const router: CompanyStorageRouter = {
    [ROUTER_BRAND]: true,
    provider: defaultStorage.provider,
    ...(defaultStorage.immutableObjectNamespace
      ? { immutableObjectNamespace: defaultStorage.immutableObjectNamespace }
      : {}),

    invalidateCompany(companyId?: string) {
      if (companyId) {
        cache.delete(companyId);
        inFlight.delete(companyId);
      } else {
        cache.clear();
        inFlight.clear();
      }
    },

    async resolveProviderForCompany(companyId: string) {
      const entry = await resolveForCompany(companyId);
      return entry
        ? { provider: entry.provider, fallbackReadDefault: entry.fallbackReadDefault }
        : null;
    },

    async effectiveProviderIdForCompany(companyId: string): Promise<StorageProviderId> {
      const entry = await resolveForCompany(companyId);
      return entry ? entry.provider.id : defaultStorage.provider;
    },

    async putFile(input: PutFileInput): Promise<PutFileResult> {
      if (!input.companyId || !input.companyId.trim()) {
        throw unprocessable("companyId is required");
      }
      if (input.objectKey) {
        ensureCompanyPrefix(input.companyId, input.objectKey);
      }
      const custom = await resolveForCompany(input.companyId);
      if (custom) {
        // Strictly fail closed on writes to the customer's BYO bucket: never fall back to defaultStorage!
        return custom.service.putFile(input);
      }
      return defaultStorage.putFile(input);
    },

    async getObject(
      companyId: string,
      objectKey: string,
      getOptions?: Pick<GetObjectInput, "range" | "signal">,
    ): Promise<GetObjectResult> {
      ensureCompanyPrefix(companyId, objectKey);
      const custom = await resolveForCompany(companyId);
      if (!custom) {
        return defaultStorage.getObject(companyId, objectKey, getOptions);
      }
      try {
        return await custom.service.getObject(companyId, objectKey, getOptions);
      } catch (err) {
        if (custom.fallbackReadDefault && isObjectNotFoundError(err)) {
          return defaultStorage.getObject(companyId, objectKey, getOptions);
        }
        if (isObjectNotFoundError(err) && !(err instanceof HttpError)) {
          throw new HttpError(404, "Object not found");
        }
        throw err;
      }
    },

    async headObject(
      companyId: string,
      objectKey: string,
      headOptions?: Pick<GetObjectInput, "signal">,
    ): Promise<HeadObjectResult> {
      ensureCompanyPrefix(companyId, objectKey);
      const custom = await resolveForCompany(companyId);
      if (!custom) {
        return defaultStorage.headObject(companyId, objectKey, headOptions);
      }
      const primary = await custom.service.headObject(companyId, objectKey, headOptions);
      if (primary.exists || !custom.fallbackReadDefault) {
        return primary;
      }
      return defaultStorage.headObject(companyId, objectKey, headOptions);
    },

    async deleteObject(
      companyId: string,
      objectKey: string,
      deleteOptions?: Pick<DeleteObjectInput, "signal" | "allVersions">,
    ): Promise<void> {
      ensureCompanyPrefix(companyId, objectKey);
      const custom = await resolveForCompany(companyId);
      if (!custom) {
        await defaultStorage.deleteObject(companyId, objectKey, deleteOptions);
        return;
      }
      await custom.service.deleteObject(companyId, objectKey, deleteOptions);
      if (custom.fallbackReadDefault) {
        await defaultStorage.deleteObject(companyId, objectKey, deleteOptions).catch((err) => {
          if (isObjectNotFoundError(err)) return;
          throw err;
        });
      }
    },

    async abortIncompleteUploads(
      companyId: string,
      objectKey: string,
      abortOptions?: { signal?: AbortSignal },
    ): Promise<number> {
      ensureCompanyPrefix(companyId, objectKey);
      const custom = await resolveForCompany(companyId);
      if (custom) {
        return custom.service.abortIncompleteUploads
          ? custom.service.abortIncompleteUploads(companyId, objectKey, abortOptions)
          : 0;
      }
      return defaultStorage.abortIncompleteUploads
        ? defaultStorage.abortIncompleteUploads(companyId, objectKey, abortOptions)
        : 0;
    },

    async presignPutObject(
      companyId: string,
      objectKey: string,
      presignOptions: Omit<PresignObjectInput, "objectKey">,
    ): Promise<PresignedUrlResult> {
      ensureCompanyPrefix(companyId, objectKey);
      const custom = await resolveForCompany(companyId);
      const target = custom ? custom.service : defaultStorage;
      if (!target.presignPutObject) {
        throw unprocessable(`Storage provider "${target.provider}" does not support presigned PUT`);
      }
      return target.presignPutObject(companyId, objectKey, presignOptions);
    },

    async presignGetObject(
      companyId: string,
      objectKey: string,
      presignOptions: Omit<PresignObjectInput, "objectKey">,
    ): Promise<PresignedUrlResult> {
      ensureCompanyPrefix(companyId, objectKey);
      const custom = await resolveForCompany(companyId);
      const target = custom ? custom.service : defaultStorage;
      if (!target.presignGetObject) {
        throw unprocessable(`Storage provider "${target.provider}" does not support presigned GET`);
      }
      return target.presignGetObject(companyId, objectKey, presignOptions);
    },
  };

  activeRouters.add(router);
  return router;
}

export function createMemoryStorageProviderForTest(
  id: StorageProviderId = "local_disk",
): StorageProvider {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  return {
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
      objects.set(input.objectKey, { bytes, contentType: input.contentType });
      return { integrity: "server_verified_md5" };
    },
    async getObject(input) {
      const found = objects.get(input.objectKey);
      if (!found) {
        throw Object.assign(new Error("Object not found"), { status: 404, name: "NoSuchKey" });
      }
      const slice = input.range
        ? found.bytes.subarray(input.range.start, input.range.end + 1)
        : found.bytes;
      return {
        stream: Readable.from(slice),
        contentType: found.contentType,
        contentLength: slice.length,
      };
    },
    async headObject(input) {
      const found = objects.get(input.objectKey);
      if (!found) return { exists: false };
      return { exists: true, contentType: found.contentType, contentLength: found.bytes.length };
    },
    async deleteObject(input) {
      objects.delete(input.objectKey);
    },
  };
}
