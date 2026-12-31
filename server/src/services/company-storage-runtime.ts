import type { Db } from "@paperclipai/db";
import {
  createCompanyStorageRouter,
  isCompanyStorageRouter,
} from "../storage/company-storage-router.js";
import { registerCompanyStorageRouterFactory } from "../storage/router-registry.js";
import type { StorageService } from "../storage/types.js";
import {
  companyStorageBackendsService,
  type CompanyStorageBackendsServiceOptions,
} from "./company-storage-backends.js";

function isDatabasePoolClosedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { code?: string; message?: string };
  return (
    candidate.code === "CONNECTION_ENDED" ||
    candidate.code === "WRITE_AFTER_END" ||
    (typeof candidate.message === "string" &&
      /CONNECTION_ENDED|write after end|client was closed|pool is ended/i.test(candidate.message))
  );
}

function hasQueryableDb(db: Db | null | undefined): db is Db {
  return Boolean(db && typeof (db as { select?: unknown }).select === "function");
}

export function wrapWithCompanyStorageRouter(
  db: Db,
  defaultStorage: StorageService,
  options?: CompanyStorageBackendsServiceOptions,
): StorageService {
  if (isCompanyStorageRouter(defaultStorage) || !hasQueryableDb(db)) {
    return defaultStorage;
  }
  const backendsSvc = companyStorageBackendsService(db, options);
  return createCompanyStorageRouter({
    defaultStorage,
    loadCompanyBackendGeneration: async (companyId) => {
      try {
        return await backendsSvc.loadActiveProviderGenerationForCompany(companyId);
      } catch (err) {
        if (isDatabasePoolClosedError(err)) {
          return null;
        }
        throw err;
      }
    },
    loadCompanyBackendGenerations: async (companyIds) => {
      try {
        return await backendsSvc.loadActiveProviderGenerationsForCompanies(companyIds);
      } catch (err) {
        if (isDatabasePoolClosedError(err)) {
          return new Map(companyIds.map((id) => [id, null]));
        }
        throw err;
      }
    },
  });
}

export function bindCompanyStorageRouterDb(
  db: Db | null,
  options?: CompanyStorageBackendsServiceOptions,
): void {
  if (!hasQueryableDb(db)) {
    registerCompanyStorageRouterFactory(null);
    return;
  }
  registerCompanyStorageRouterFactory((base) => {
    const wrapped = wrapWithCompanyStorageRouter(db, base, options);
    if (isCompanyStorageRouter(wrapped)) return wrapped;
    return createCompanyStorageRouter({
      defaultStorage: base,
      loadCompanyBackendGeneration: async () => null,
    });
  });
}
