import { loadConfig, type Config } from "../config.js";
import { createStorageProviderFromConfig } from "./provider-registry.js";
import { getRegisteredCompanyStorageRouterFactory } from "./router-registry.js";
import { createStorageService } from "./service.js";
import type { StorageService } from "./types.js";

let cachedBaseStorageService: StorageService | null = null;
let cachedRoutedStorageService: StorageService | null = null;
let cachedSignature: string | null = null;
let cachedRouterRevision = -1;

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

function resolveBaseStorageService(): StorageService {
  const config = loadConfig();
  const signature = signatureForConfig(config);
  if (!cachedBaseStorageService || cachedSignature !== signature) {
    cachedBaseStorageService = createStorageService(createStorageProviderFromConfig(config));
    cachedRoutedStorageService = null;
    cachedSignature = signature;
  }
  return cachedBaseStorageService;
}

export function createStorageServiceFromConfig(config: Config): StorageService {
  const base = createStorageService(createStorageProviderFromConfig(config));
  const { factory } = getRegisteredCompanyStorageRouterFactory();
  return factory ? factory(base) : base;
}

export function getStorageService(): StorageService {
  const base = resolveBaseStorageService();
  const { factory, revision } = getRegisteredCompanyStorageRouterFactory();
  if (!factory) {
    return base;
  }
  if (!cachedRoutedStorageService || cachedRouterRevision !== revision) {
    cachedRoutedStorageService = factory(base);
    cachedRouterRevision = revision;
  }
  return cachedRoutedStorageService;
}

export type { StorageService, PutFileResult } from "./types.js";
