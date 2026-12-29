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
const MAX_CACHED_GENERATION_PROVIDERS = 256;

export interface ResolvedCompanyStorageBackend {
  provider: StorageProvider;
  fallbackReadDefault: boolean;
}

export interface CompanyStorageBackendGenerationDescriptor {
  generationKey: string;
  providerId: "s3" | "azure_blob";
  fallbackReadDefault: boolean;
  buildProvider: () => Promise<StorageProvider>;
}

export interface ResolvedCompanyCleanupTarget {
  effectiveProvider: StorageProviderId;
  primaryService: StorageService;
  defaultService: StorageService | null;
  fallbackReadDefault: boolean;
}

export type ResolvedCompanyCleanupTargetResult =
  | ResolvedCompanyCleanupTarget
  | { error: unknown };

export interface CompanyStorageRouter extends StorageService {
  readonly [ROUTER_BRAND]: true;
  invalidateCompany(companyId?: string): void;
  resolveProviderForCompany(companyId: string): Promise<ResolvedCompanyStorageBackend | null>;
  resolveServiceForCompany(companyId: string): Promise<StorageService>;
  resolveCleanupTargetsForCompanies(
    companyIds: readonly string[],
  ): Promise<Map<string, ResolvedCompanyCleanupTargetResult>>;
  effectiveProviderIdForCompany(companyId: string): Promise<StorageProviderId>;
  effectiveDestinationNamespaceForCompany(companyId: string): Promise<string>;
}

export interface CreateCompanyStorageRouterOptions {
  defaultStorage: StorageService;
  /**
   * Option A (multi-replica durable generation check): inspects durable DB state
   * (enableByocStorage + company_storage_backends row + referenced secret versions)
   * and returns a generation-keyed builder so cross-replica changes take effect
   * immediately while heavy provider instances & secret decryptions stay cached by generation.
   */
  loadCompanyBackendGeneration?: (
    companyId: string,
  ) => Promise<CompanyStorageBackendGenerationDescriptor | null>;
  loadCompanyBackendGenerations?: (
    companyIds: readonly string[],
  ) => Promise<Map<string, CompanyStorageBackendGenerationDescriptor | null>>;
  /**
   * Option B (unit-test seam): direct loader with optional TTL when no durable
   * generation descriptor is supplied.
   */
  isByocStorageEnabled?: () => Promise<boolean>;
  loadCompanyBackend?: (companyId: string) => Promise<ResolvedCompanyStorageBackend | null>;
  cacheTtlMs?: number;
  now?: () => number;
}

const activeRouters = new Set<CompanyStorageRouter>();
const invalidationListeners = new Set<(companyId?: string) => void>();

export function onCompanyStorageRouterInvalidated(
  listener: (companyId?: string) => void,
): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

export function invalidateCompanyStorageRouterCache(companyId?: string): void {
  for (const router of activeRouters) {
    router.invalidateCompany(companyId);
  }
  for (const listener of invalidationListeners) {
    listener(companyId);
  }
}

export function isCompanyStorageRouter(service: StorageService): service is CompanyStorageRouter {
  return Boolean(service && typeof service === "object" && ROUTER_BRAND in service);
}

export async function resolveEffectiveStorageProvider(
  service: StorageService,
  companyId: string,
): Promise<StorageProviderId> {
  return isCompanyStorageRouter(service)
    ? service.effectiveProviderIdForCompany(companyId)
    : service.provider;
}

export async function resolveStorageServiceForCompany(
  service: StorageService,
  companyId: string,
): Promise<StorageService> {
  return isCompanyStorageRouter(service)
    ? service.resolveServiceForCompany(companyId)
    : service;
}

export async function resolveEffectiveStorageDestinationNamespace(
  service: StorageService,
  companyId: string,
): Promise<string> {
  return isCompanyStorageRouter(service)
    ? service.effectiveDestinationNamespaceForCompany(companyId)
    : `${service.provider}:${service.destinationCacheKey ?? service.immutableObjectNamespace ?? "default"}`;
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

interface ResolvedRouterBackend {
  provider: StorageProvider;
  service: StorageService;
  fallbackReadDefault: boolean;
}

export function createCompanyStorageRouter(
  options: CreateCompanyStorageRouterOptions,
): CompanyStorageRouter {
  if (isCompanyStorageRouter(options.defaultStorage)) {
    return options.defaultStorage;
  }

  const { defaultStorage } = options;
  const cacheTtlMs = options.cacheTtlMs ?? 60_000;
  const now = options.now ?? Date.now;

  // Durable generation-keyed provider cache (multi-process safe: stale entries are never selected
  // once DB generation advances on any replica).
  const byGeneration = new Map<string, { companyId: string; resolved: ResolvedRouterBackend }>();
  const inFlightByGeneration = new Map<string, Promise<ResolvedRouterBackend>>();

  // Unit-test direct loader cache (protected by monotonic invalidation epoch so an invalidated
  // in-flight lookup can never publish a stale result).
  const directCache = new Map<string, { resolved: ResolvedRouterBackend | null; expiresAtMs: number }>();
  const directInFlight = new Map<string, Promise<ResolvedRouterBackend | null>>();
  let globalInvalidationEpoch = 0;
  const companyInvalidationEpochs = new Map<string, number>();

  function currentEpoch(companyId: string): string {
    return `${globalInvalidationEpoch}:${companyInvalidationEpochs.get(companyId) ?? 0}`;
  }

  function rememberGenerationProvider(
    generationKey: string,
    companyId: string,
    resolved: ResolvedRouterBackend,
  ) {
    if (byGeneration.has(generationKey)) {
      byGeneration.delete(generationKey);
    } else if (byGeneration.size >= MAX_CACHED_GENERATION_PROVIDERS) {
      const oldestKey = byGeneration.keys().next().value;
      if (oldestKey !== undefined) byGeneration.delete(oldestKey);
    }
    byGeneration.set(generationKey, { companyId, resolved });
  }

  async function instantiateFromDescriptor(
    companyId: string,
    descriptor: CompanyStorageBackendGenerationDescriptor,
    epochBefore: string,
  ): Promise<ResolvedRouterBackend> {
    const hit = byGeneration.get(descriptor.generationKey);
    if (hit) {
      byGeneration.delete(descriptor.generationKey);
      byGeneration.set(descriptor.generationKey, hit);
      return hit.resolved;
    }

    const existingBuild = inFlightByGeneration.get(descriptor.generationKey);
    if (existingBuild) return existingBuild;

    const buildPromise = descriptor
      .buildProvider()
      .then((provider) => {
        const resolved: ResolvedRouterBackend = {
          provider,
          service: createStorageService(provider),
          fallbackReadDefault: descriptor.fallbackReadDefault,
        };
        if (
          inFlightByGeneration.get(descriptor.generationKey) === buildPromise &&
          currentEpoch(companyId) === epochBefore
        ) {
          rememberGenerationProvider(descriptor.generationKey, companyId, resolved);
        }
        return resolved;
      })
      .finally(() => {
        if (inFlightByGeneration.get(descriptor.generationKey) === buildPromise) {
          inFlightByGeneration.delete(descriptor.generationKey);
        }
      });

    inFlightByGeneration.set(descriptor.generationKey, buildPromise);
    return buildPromise;
  }

  async function resolveViaGeneration(
    companyId: string,
    loader: NonNullable<CreateCompanyStorageRouterOptions["loadCompanyBackendGeneration"]>,
  ): Promise<ResolvedRouterBackend | null> {
    const epochBefore = currentEpoch(companyId);
    const descriptor = await loader(companyId);
    if (!descriptor) return null;
    return instantiateFromDescriptor(companyId, descriptor, epochBefore);
  }

  async function resolveForCompany(companyId: string): Promise<ResolvedRouterBackend | null> {
    if (options.loadCompanyBackendGeneration) {
      return resolveViaGeneration(companyId, options.loadCompanyBackendGeneration);
    }
    const epochBefore = currentEpoch(companyId);
    if (options.isByocStorageEnabled && !(await options.isByocStorageEnabled())) {
      return null;
    }
    if (!options.loadCompanyBackend) {
      return null;
    }
    const nowMs = now();
    const hit = directCache.get(companyId);
    if (hit && hit.expiresAtMs > nowMs) {
      return hit.resolved;
    }
    const pending = directInFlight.get(companyId);
    if (pending) return pending;

    const loadPromise = options
      .loadCompanyBackend(companyId)
      .then((loaded) => {
        const resolved: ResolvedRouterBackend | null = loaded
          ? {
              provider: loaded.provider,
              service: createStorageService(loaded.provider),
              fallbackReadDefault: loaded.fallbackReadDefault,
            }
          : null;
        if (
          directInFlight.get(companyId) === loadPromise &&
          currentEpoch(companyId) === epochBefore
        ) {
          directCache.set(companyId, {
            resolved,
            expiresAtMs: now() + cacheTtlMs,
          });
        }
        return resolved;
      })
      .finally(() => {
        if (directInFlight.get(companyId) === loadPromise) {
          directInFlight.delete(companyId);
        }
      });

    directInFlight.set(companyId, loadPromise);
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
        companyInvalidationEpochs.set(
          companyId,
          (companyInvalidationEpochs.get(companyId) ?? 0) + 1,
        );
        directCache.delete(companyId);
        directInFlight.delete(companyId);
        for (const [genKey, entry] of byGeneration.entries()) {
          if (entry.companyId === companyId) byGeneration.delete(genKey);
        }
      } else {
        globalInvalidationEpoch += 1;
        companyInvalidationEpochs.clear();
        directCache.clear();
        directInFlight.clear();
        byGeneration.clear();
        inFlightByGeneration.clear();
      }
    },

    async resolveProviderForCompany(companyId: string) {
      const entry = await resolveForCompany(companyId);
      return entry
        ? { provider: entry.provider, fallbackReadDefault: entry.fallbackReadDefault }
        : null;
    },

    async resolveServiceForCompany(companyId: string): Promise<StorageService> {
      const entry = await resolveForCompany(companyId);
      return entry ? entry.service : defaultStorage;
    },

    async resolveCleanupTargetsForCompanies(
      companyIds: readonly string[],
    ): Promise<Map<string, ResolvedCompanyCleanupTargetResult>> {
      const uniqueIds = [...new Set(companyIds.filter(Boolean))];
      const out = new Map<string, ResolvedCompanyCleanupTargetResult>();
      if (uniqueIds.length === 0) return out;

      if (options.loadCompanyBackendGenerations) {
        const epochsBefore = new Map(uniqueIds.map((id) => [id, currentEpoch(id)]));
        const descriptors = await options.loadCompanyBackendGenerations(uniqueIds);
        await Promise.all(
          uniqueIds.map(async (cid) => {
            const descriptor = descriptors.get(cid) ?? null;
            if (!descriptor) {
              out.set(cid, {
                effectiveProvider: defaultStorage.provider,
                primaryService: defaultStorage,
                defaultService: null,
                fallbackReadDefault: false,
              });
              return;
            }
            try {
              const resolved = await instantiateFromDescriptor(
                cid,
                descriptor,
                epochsBefore.get(cid)!,
              );
              out.set(cid, {
                effectiveProvider: resolved.provider.id,
                primaryService: resolved.service,
                defaultService: defaultStorage,
                fallbackReadDefault: resolved.fallbackReadDefault,
              });
            } catch (error) {
              out.set(cid, { error });
            }
          }),
        );
        return out;
      }

      await Promise.all(
        uniqueIds.map(async (cid) => {
          try {
            const entry = await resolveForCompany(cid);
            out.set(
              cid,
              entry
                ? {
                    effectiveProvider: entry.provider.id,
                    primaryService: entry.service,
                    defaultService: defaultStorage,
                    fallbackReadDefault: entry.fallbackReadDefault,
                  }
                : {
                    effectiveProvider: defaultStorage.provider,
                    primaryService: defaultStorage,
                    defaultService: null,
                    fallbackReadDefault: false,
                  },
            );
          } catch (error) {
            out.set(cid, { error });
          }
        }),
      );
      return out;
    },

    async effectiveProviderIdForCompany(companyId: string): Promise<StorageProviderId> {
      if (options.loadCompanyBackendGeneration) {
        const descriptor = await options.loadCompanyBackendGeneration(companyId);
        return descriptor ? descriptor.providerId : defaultStorage.provider;
      }
      const entry = await resolveForCompany(companyId);
      return entry ? entry.provider.id : defaultStorage.provider;
    },

    async effectiveDestinationNamespaceForCompany(companyId: string): Promise<string> {
      const entry = await resolveForCompany(companyId);
      if (entry) {
        return `${entry.provider.id}:${entry.provider.destinationCacheKey ?? entry.provider.immutableObjectNamespace ?? "custom"}`;
      }
      return `${defaultStorage.provider}:${defaultStorage.destinationCacheKey ?? defaultStorage.immutableObjectNamespace ?? "default"}`;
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
      // Always delete any pre-BYO copy from the default bucket as well,
      // regardless of the read-only fallbackReadDefault preference.
      await defaultStorage.deleteObject(companyId, objectKey, deleteOptions).catch((err) => {
        if (isObjectNotFoundError(err)) return;
        throw err;
      });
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
      if (!custom) {
        if (!defaultStorage.presignGetObject) {
          throw unprocessable(`Storage provider "${defaultStorage.provider}" does not support presigned GET`);
        }
        return defaultStorage.presignGetObject(companyId, objectKey, presignOptions);
      }
      if (custom.fallbackReadDefault) {
        const primary = await custom.service.headObject(companyId, objectKey);
        if (!primary.exists) {
          const fallbackHead = await defaultStorage.headObject(companyId, objectKey);
          if (fallbackHead.exists) {
            if (!defaultStorage.presignGetObject) {
              throw unprocessable(
                `Storage provider "${defaultStorage.provider}" does not support presigned GET`,
              );
            }
            return defaultStorage.presignGetObject(companyId, objectKey, presignOptions);
          }
        }
      }
      if (!custom.service.presignGetObject) {
        throw unprocessable(`Storage provider "${custom.service.provider}" does not support presigned GET`);
      }
      return custom.service.presignGetObject(companyId, objectKey, presignOptions);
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
