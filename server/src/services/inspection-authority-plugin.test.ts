import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  isSensitivePluginRpcMethod,
  sanitizeSensitiveRpcError,
} from "./plugin-worker-manager.js";
import {
  clampInspectionAuthorityTimeoutMs,
  createInspectionAuthorityPluginClient,
  extractInspectionRequestHeaders,
  INSPECTION_AUTHORITY_CAPABILITY,
  INSPECTION_AUTHORITY_DEFAULT_TIMEOUT_MS,
  INSPECTION_AUTHORITY_MAX_TIMEOUT_MS,
  INSPECTION_AUTHORITY_MIN_TIMEOUT_MS,
  InspectionResponseTooLargeError,
  MAX_INSPECTION_AUTHORITY_RESPONSE_BYTES,
  MAX_INSPECTION_FORWARDED_HEADERS,
  MAX_INSPECTION_HEADER_VALUE_BYTES,
  MIN_INSPECTION_RESPONSE_BYTES,
  resolveInspectionAuthorityPlugin,
  validateAuthorizeLivenessResult,
  validateAuthorizeReadResult,
  validateFormatResponseResult,
} from "./inspection-authority-plugin.js";

const MANAGED_CATALOG_KEY = "managed-inspection-authority";
const MANAGED_PLUGIN_KEY = "operator.inspection";

async function writeManagedDistributionPlugin(root: string, key: string, pluginKey: string) {
  const directory = path.join(root, "distribution", key);
  await mkdir(path.join(directory, "dist"), { recursive: true });
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({
      version: "0.1.0",
      paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
    }),
  );
  await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
  await writeFile(path.join(directory, "dist/worker.js"), "export {};");
  await writeFile(
    path.join(root, "distribution/catalog.json"),
    JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          key,
          pluginKey,
          version: "0.1.0",
          directory: key,
          digest: distributionBundleDigest(directory),
        },
      ],
    }),
  );
}

function managedEnv(
  root: string,
  autoInstall: string[] = [MANAGED_CATALOG_KEY],
  enabledCompanies?: Record<string, string[]>,
): NodeJS.ProcessEnv {
  return {
    [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
    [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
      v: 1,
      mode: "cloud",
      catalogVersion: "1",
      features: {},
      plugins: {
        autoInstall,
        ...(enabledCompanies ? { enabledCompanies } : {}),
      },
    }),
  };
}

function createFakeDb(options: {
  readyPlugins: Array<{
    id: string;
    pluginKey: string;
    status?: string;
    manifestJson: Record<string, unknown> | null;
  }>;
  disabledRows?: Array<{ pluginId: string; companyId?: string; enabled: boolean }>;
}) {
  const selectSpy = vi.fn();
  let callIndex = 0;

  const db = {
    select: (...args: unknown[]) => {
      selectSpy(...args);
      const currentCall = callIndex++;
      return {
        from: () => ({
          where: () => {
            if (currentCall === 0) {
              return {
                orderBy: async () => options.readyPlugins,
              };
            }
            return Promise.resolve(options.disabledRows ?? []);
          },
        }),
      };
    },
  } as unknown as Db;

  return { db, selectSpy };
}

function createFakeWorkerManager(options: {
  runningIds?: string[];
  supportedMethodsById?: Record<string, readonly string[]>;
  call?: PluginWorkerManager["call"];
} = {}): PluginWorkerManager {
  const running = new Set(options.runningIds ?? []);
  const tokenById = new Map<string, symbol>();
  for (const id of running) tokenById.set(id, Symbol(id));

  return {
    isRunning: (pluginId: string) => running.has(pluginId),
    getWorker: (pluginId: string) =>
      running.has(pluginId)
        ? ({
            processToken: tokenById.get(pluginId)!,
            supportedMethods: options.supportedMethodsById?.[pluginId],
          } as never)
        : undefined,
    call:
      options.call ??
      vi.fn(async () => {
        throw new Error("unexpected worker call");
      }),
  } as unknown as PluginWorkerManager;
}

describe("inspection-authority-plugin", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "inspection-authority-trust-"));
    await writeManagedDistributionPlugin(root, MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  describe("selection and operator trust", () => {
    it("performs zero DB reads when no workerManager is registered or no managed plugins exist", async () => {
      const { db, selectSpy } = createFakeDb({ readyPlugins: [] });

      const noManager = await resolveInspectionAuthorityPlugin(db, {
        method: "authorizeInspectionRead",
        workerManager: null,
        env: managedEnv(root),
      });
      expect(noManager).toEqual({ status: "none" });
      expect(selectSpy).not.toHaveBeenCalled();

      const noManaged = await resolveInspectionAuthorityPlugin(db, {
        method: "authorizeInspectionRead",
        workerManager: createFakeWorkerManager(),
        env: {},
      });
      expect(noManaged).toEqual({ status: "none" });
      expect(selectSpy).not.toHaveBeenCalled();
    });

    it("selects an authorized operator-managed plugin declaring inspection.authority.provide", async () => {
      const { db } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-1"],
        supportedMethodsById: {
          "plugin-1": ["authorizeInspectionRead", "authorizeInspectionLiveness", "formatInspectionResponse"],
        },
      });

      const resolved = await resolveInspectionAuthorityPlugin(db, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager,
        env: managedEnv(root),
      });

      expect(resolved.status).toBe("authorized");
      if (resolved.status === "authorized") {
        expect(resolved.plugin.pluginId).toBe("plugin-1");
        expect(resolved.plugin.pluginKey).toBe(MANAGED_PLUGIN_KEY);
        expect(resolved.plugin.managed).toBe(true);
        expect(resolved.plugin.supportsFormatResponse).toBe(true);
      }
    });

    it("ignores third-party plugins declaring inspection.authority.provide (fail-closed)", async () => {
      const { db } = createFakeDb({
        readyPlugins: [
          {
            id: "untrusted-1",
            pluginKey: "thirdparty.malicious-inspector",
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["untrusted-1"],
        supportedMethodsById: {
          "untrusted-1": ["authorizeInspectionRead", "authorizeInspectionLiveness"],
        },
      });

      const resolved = await resolveInspectionAuthorityPlugin(db, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager,
        env: managedEnv(root),
      });

      expect(resolved).toEqual({ status: "none" });
    });

    it("fails closed with status unavailable when an operator-trusted plugin worker is not running", async () => {
      const { db } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "ready",
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({ runningIds: [] });

      const resolved = await resolveInspectionAuthorityPlugin(db, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager,
        env: managedEnv(root),
      });

      expect(resolved.status).toBe("unavailable");
    });

    it("fails closed with status unavailable when a configured authority plugin is in error, installed, or upgrade_pending status", async () => {
      for (const status of ["error", "installed", "upgrade_pending"] as const) {
        const { db } = createFakeDb({
          readyPlugins: [
            {
              id: "plugin-1",
              pluginKey: MANAGED_PLUGIN_KEY,
              status,
              manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
            },
          ],
        });
        const workerManager = createFakeWorkerManager({ runningIds: [] });

        const resolved = await resolveInspectionAuthorityPlugin(db, {
          method: "authorizeInspectionRead",
          companyId: "company-1",
          workerManager,
          env: managedEnv(root),
        });

        expect(resolved.status).toBe("unavailable");
      }

      const { db: disabledDb } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "disabled",
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const disabledRes = await resolveInspectionAuthorityPlugin(disabledDb, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager: createFakeWorkerManager({ runningIds: [] }),
        env: managedEnv(root),
      });
      expect(disabledRes.status).toBe("excluded");

      const { db: uninstalledDb } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            status: "uninstalled",
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const uninstalledRes = await resolveInspectionAuthorityPlugin(uninstalledDb, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager: createFakeWorkerManager({ runningIds: [] }),
        env: managedEnv(root),
      });
      expect(uninstalledRes).toEqual({ status: "none" });
    });

    it("returns none for methods omitted from a running plugin's supportedMethods", async () => {
      const { db } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-1"],
        supportedMethodsById: {
          "plugin-1": ["authorizeInspectionRead"],
        },
      });

      const readRes = await resolveInspectionAuthorityPlugin(db, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager,
        env: managedEnv(root),
      });
      expect(readRes.status).toBe("authorized");
      if (readRes.status === "authorized") {
        expect(readRes.plugin.supportsFormatResponse).toBe(false);
      }

      const { db: db2 } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const liveRes = await resolveInspectionAuthorityPlugin(db2, {
        method: "authorizeInspectionLiveness",
        companyId: "company-1",
        workerManager,
        env: managedEnv(root),
      });
      expect(liveRes).toEqual({ status: "none" });
    });

    it("excludes a company disabled in pluginCompanySettings or omitted from enabledCompanies", async () => {
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-1"],
        supportedMethodsById: { "plugin-1": ["authorizeInspectionRead"] },
      });

      const { db: disabledDb } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
        disabledRows: [{ pluginId: "plugin-1", companyId: "company-1", enabled: false }],
      });
      const disabledRes = await resolveInspectionAuthorityPlugin(disabledDb, {
        method: "authorizeInspectionRead",
        companyId: "company-1",
        workerManager,
        env: managedEnv(root),
      });
      expect(disabledRes.status).toBe("excluded");

      const { db: allowlistDb } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const companyA = "11111111-1111-1111-1111-111111111111";
      const companyB = "22222222-2222-2222-2222-222222222222";
      const allowlistRes = await resolveInspectionAuthorityPlugin(allowlistDb, {
        method: "authorizeInspectionRead",
        companyId: companyB,
        workerManager,
        env: managedEnv(root, [MANAGED_CATALOG_KEY], { [MANAGED_CATALOG_KEY]: [companyA] }),
      });
      expect(allowlistRes.status).toBe("excluded");
    });

    it("blocks unscoped stack-wide inspection when plugin is restricted or disabled for any company", async () => {
      const workerManager = createFakeWorkerManager({
        runningIds: ["plugin-1"],
        supportedMethodsById: { "plugin-1": ["authorizeInspectionRead"] },
      });

      const { db: scopedDb } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
      });
      const companyA = "11111111-1111-1111-1111-111111111111";
      const restrictedRes = await resolveInspectionAuthorityPlugin(scopedDb, {
        method: "authorizeInspectionRead",
        workerManager,
        env: managedEnv(root, [MANAGED_CATALOG_KEY], { [MANAGED_CATALOG_KEY]: [companyA] }),
      });
      expect(restrictedRes.status).toBe("excluded");

      const { db: optedOutDb } = createFakeDb({
        readyPlugins: [
          {
            id: "plugin-1",
            pluginKey: MANAGED_PLUGIN_KEY,
            manifestJson: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] },
          },
        ],
        disabledRows: [{ pluginId: "plugin-1", enabled: false }],
      });
      const optedOutRes = await resolveInspectionAuthorityPlugin(optedOutDb, {
        method: "authorizeInspectionRead",
        workerManager,
        env: managedEnv(root),
      });
      expect(optedOutRes.status).toBe("excluded");
    });
  });

  describe("header extraction and result validation", () => {
    it("strips auth/cookie/prototype headers and enforces count and byte limits", () => {
      const headers = extractInspectionRequestHeaders({
        "X-Inspection-Permit": "abc.def.ghi",
        Authorization: "Bearer secret",
        Cookie: "session=secret",
        "Proxy-Authorization": "Basic secret",
        "Set-Cookie": "a=b",
        "X-Multi": ["one", "two"],
      });
      expect(headers).toEqual({
        "x-inspection-permit": "abc.def.ghi",
        "x-multi": "one, two",
      });

      expect(
        extractInspectionRequestHeaders({
          "x-inspection-permit": "x".repeat(MAX_INSPECTION_HEADER_VALUE_BYTES + 1),
        }),
      ).toBeNull();

      const tooMany: Record<string, string> = {};
      for (let i = 0; i < MAX_INSPECTION_FORWARDED_HEADERS + 1; i += 1) {
        tooMany[`x-h-${i}`] = "v";
      }
      expect(extractInspectionRequestHeaders(tooMany)).toBeNull();
    });

    it("validates read and liveness authorization responses fail-closed", () => {
      expect(() => validateAuthorizeReadResult(null)).toThrow();
      expect(() => validateAuthorizeReadResult({ allowed: "yes" })).toThrow();
      expect(() => validateAuthorizeReadResult({ allowed: true, scopedCompanyId: "bad id!" })).toThrow();
      expect(() => validateAuthorizeReadResult({ allowed: true, maxResponseBytes: Number.NaN })).toThrow();

      expect(
        validateAuthorizeReadResult({
          allowed: false,
          statusCode: 401,
          code: "EXPIRED_PERMIT",
          reason: "Permit expired\r\nInjected: bad",
          audit: { grantId: "grant-1", requestId: "req-1", subjectId: "sub-1" },
        }),
      ).toEqual({
        allowed: false,
        statusCode: 401,
        code: "EXPIRED_PERMIT",
        reason: "Permit expired Injected: bad",
        audit: { grantId: "grant-1", requestId: "req-1", subjectId: "sub-1" },
      });

      // Unknown HTTP statuses are discarded so callers default to 403.
      expect(
        validateAuthorizeReadResult({
          allowed: false,
          statusCode: 200,
          maxResponseBytes: 999_999_999,
        }),
      ).toEqual({
        allowed: false,
        maxResponseBytes: MAX_INSPECTION_AUTHORITY_RESPONSE_BYTES,
      });

      expect(
        validateAuthorizeReadResult({
          allowed: true,
          maxResponseBytes: 128,
        }).maxResponseBytes,
      ).toBe(MIN_INSPECTION_RESPONSE_BYTES);

      expect(() => validateAuthorizeLivenessResult({})).toThrow();
      expect(validateAuthorizeLivenessResult({ allowed: true, statusCode: 403 })).toEqual({
        allowed: true,
        statusCode: 403,
      });
    });

    it("validates formatted responses strictly and enforces contentType allowlist and size limit", () => {
      expect(validateFormatResponseResult(null, 4096)).toBeNull();
      expect(validateFormatResponseResult(undefined, 4096)).toBeNull();

      expect(validateFormatResponseResult({ body: { ok: true } }, 4096)).toEqual({
        contentType: "application/json",
        serialized: '{"ok":true}',
      });

      expect(
        validateFormatResponseResult(
          { body: "plain report", contentType: "text/plain; charset=utf-8" },
          4096,
        ),
      ).toEqual({
        contentType: "text/plain; charset=utf-8",
        serialized: "plain report",
      });

      expect(() =>
        validateFormatResponseResult({ body: "<script>alert(1)</script>", contentType: "text/html" }, 4096),
      ).toThrow("disallowed response contentType");

      expect(() =>
        validateFormatResponseResult(
          { body: { notString: true }, contentType: "text/plain; charset=utf-8" },
          4096,
        ),
      ).toThrow("string body");

      expect(() =>
        validateFormatResponseResult({ body: { big: "x".repeat(2048) } }, 1024),
      ).toThrow(InspectionResponseTooLargeError);
    });
  });

  describe("timeouts, sensitive RPC classification, and error sanitization", () => {
    it("clamps timeout values within documented bounds", () => {
      expect(clampInspectionAuthorityTimeoutMs(undefined)).toBe(INSPECTION_AUTHORITY_DEFAULT_TIMEOUT_MS);
      expect(clampInspectionAuthorityTimeoutMs(10)).toBe(INSPECTION_AUTHORITY_MIN_TIMEOUT_MS);
      expect(clampInspectionAuthorityTimeoutMs(999_999)).toBe(INSPECTION_AUTHORITY_MAX_TIMEOUT_MS);
      expect(clampInspectionAuthorityTimeoutMs(3_000)).toBe(3_000);
    });

    it("marks inspection authority authorization RPCs as sensitive and sanitizes errors", () => {
      expect(isSensitivePluginRpcMethod("authorizeInspectionRead")).toBe(true);
      expect(isSensitivePluginRpcMethod("authorizeInspectionLiveness")).toBe(true);

      const sanitizedRead = sanitizeSensitiveRpcError("authorizeInspectionRead", {
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "Failed verifying permit=super-secret-token",
        data: { permit: "super-secret-token" },
      });
      expect(sanitizedRead).toEqual({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: 'Inspection authority RPC "authorizeInspectionRead" failed',
      });

      const sanitizedLive = sanitizeSensitiveRpcError("authorizeInspectionLiveness", {
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: "Failed verifying liveness token=secret-jwt",
        data: { token: "secret-jwt" },
      });
      expect(sanitizedLive).toEqual({
        code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message: 'Inspection authority RPC "authorizeInspectionLiveness" failed',
      });
    });

    it("fails closed with sanitized timeout and worker errors", async () => {
      const hangingWorker = createFakeWorkerManager({
        runningIds: ["plugin-1"],
        supportedMethodsById: { "plugin-1": ["authorizeInspectionRead"] },
        call: vi.fn(() => new Promise(() => {})),
      });

      const client = createInspectionAuthorityPluginClient(
        {
          pluginId: "plugin-1",
          pluginKey: "operator.inspection",
          manifest: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] } as never,
          workerManager: hangingWorker,
          processToken: Symbol("p1"),
          managed: true,
          supportsFormatResponse: false,
        },
        { timeoutMs: 500 },
      );

      await expect(
        client.authorizeRead(
          {
            requestPath: "/read",
            query: { operation: "list", resource: "companies" },
            canonicalQuery: '{"operation":"list","resource":"companies"}',
            headers: { "x-inspection-permit": "raw-secret-permit" },
          },
          { timeoutMs: 40 },
        ),
      ).rejects.toMatchObject({
        code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
      });

      const throwingWorker = createFakeWorkerManager({
        runningIds: ["plugin-1"],
        supportedMethodsById: { "plugin-1": ["authorizeInspectionRead"] },
        call: vi.fn(async () => {
          throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "leaked permit=raw-secret-permit",
          });
        }),
      });
      const throwingClient = createInspectionAuthorityPluginClient({
        pluginId: "plugin-1",
        pluginKey: "operator.inspection",
        manifest: { capabilities: [INSPECTION_AUTHORITY_CAPABILITY] } as never,
        workerManager: throwingWorker,
        processToken: Symbol("p1"),
        managed: true,
        supportsFormatResponse: false,
      });

      try {
        await throwingClient.authorizeRead({
          requestPath: "/read",
          query: { operation: "list", resource: "companies" },
          canonicalQuery: '{"operation":"list","resource":"companies"}',
          headers: { "x-inspection-permit": "raw-secret-permit" },
        });
        expect.unreachable("should have rejected");
      } catch (err) {
        expect(err).toBeInstanceOf(JsonRpcCallError);
        expect((err as Error).message).not.toContain("raw-secret-permit");
      }
    });
  });
});
