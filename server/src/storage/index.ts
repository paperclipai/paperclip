import type { Db } from "@paperclipai/db";
import { loadConfig, type Config } from "../config.js";
import {
  companyStorageBackendsService,
  type CompanyStorageBackendsServiceOptions,
} from "../services/company-storage-backends.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  createCompanyStorageRouter,
  isCompanyStorageRouter,
  type CompanyStorageRouter,
} from "./company-storage-router.js";
import { createStorageProviderFromConfig } from "./provider-registry.js";
import { createStorageService } from "./service.js";
import type { StorageService } from "./types.js";

let cachedBaseStorageService: StorageService | null = null;
let cachedRoutedStorageService: StorageService | null = null;
let cachedSignature: string | null = null;
let boundDb: Db | null = null;

function signatureForConfig(config: Config): string {
  return JSON.stringify({
    provider: config.storageProvider,
    localDisk: config.storageLocalDiskBaseDir,
    s3Bucket: config.storageS3Bucket,
    s3Region: config.storageS3Region,
    s3Endpoint: config.storageS3Endpoint,
    s3Prefix: config.storageS3Prefix,
    s3ForcePathStyle: config.storageS3ForcePathStyle,
  });
}

export function wrapWithCompanyStorageRouter(
  db: Db,
  defaultStorage: StorageService,
  options?: CompanyStorageBackendsServiceOptions,
): CompanyStorageRouter {
  if (isCompanyStorageRouter(defaultStorage)) {
    return defaultStorage;
  }
  const instanceSettings = instanceSettingsService(db);
  const backendsSvc = companyStorageBackendsService(db, options);
  return createCompanyStorageRouter({
    defaultStorage,
    isByocStorageEnabled: async () =>
      (await instanceSettings.getExperimental()).enableByocStorage === true,
    loadCompanyBackend: (companyId) => backendsSvc.loadActiveProviderForCompany(companyId),
  });
}

export function bindStorageServiceDb(db: Db | null): void {
  if (boundDb !== db) {
    boundDb = db;
    cachedRoutedStorageService = null;
  }
}

export function createStorageServiceFromConfig(config: Config): StorageService {
  const base = createStorageService(createStorageProviderFromConfig(config));
  return boundDb ? wrapWithCompanyStorageRouter(boundDb, base) : base;
}

export function getStorageService(): StorageService {
  const config = loadConfig();
  const signature = signatureForConfig(config);
  if (!cachedBaseStorageService || cachedSignature !== signature) {
    cachedBaseStorageService = createStorageService(createStorageProviderFromConfig(config));
    cachedRoutedStorageService = null;
    cachedSignature = signature;
  }
  if (!boundDb) {
    return cachedBaseStorageService;
  }
  if (!cachedRoutedStorageService) {
    cachedRoutedStorageService = wrapWithCompanyStorageRouter(boundDb, cachedBaseStorageService);
  }
  return cachedRoutedStorageService;
}

export type { StorageService, PutFileResult } from "./types.js";
