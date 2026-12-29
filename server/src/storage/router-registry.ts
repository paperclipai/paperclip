import type { CompanyStorageRouter } from "./company-storage-router.js";
import type { StorageService } from "./types.js";

export type CompanyStorageRouterFactory = (defaultStorage: StorageService) => CompanyStorageRouter;

let registeredRouterFactory: CompanyStorageRouterFactory | null = null;
let routerFactoryRevision = 0;

export function registerCompanyStorageRouterFactory(
  factory: CompanyStorageRouterFactory | null,
): void {
  if (registeredRouterFactory !== factory) {
    registeredRouterFactory = factory;
    routerFactoryRevision += 1;
  }
}

export function getRegisteredCompanyStorageRouterFactory(): {
  factory: CompanyStorageRouterFactory | null;
  revision: number;
} {
  return { factory: registeredRouterFactory, revision: routerFactoryRevision };
}
