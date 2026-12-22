import { getCloudRuntimeIdentity } from "../cloud-runtime-identity.js";
import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { mcpOauthGrants as grants, mcpOauthTokens as tokens, type Db } from "@paperclipai/db";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
  createCloudStackJwsClient,
} from "../cloud-stack-jws.js";
import {
  resolveMcpBrokerClient,
  sameMcpBrokerIdentity,
  subscribeMcpBrokerReadiness,
  type McpBrokerClient,
} from "../mcp-broker-plugin.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { deriveLocalEncryptedInstanceSecret } from "../../secrets/local-encrypted-provider.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { mcpRevocationAuthorityId, mcpRevocationFingerprint, mcpRevocationKeyId, parseMcpRevocationIndexReceipt,
  type McpRevocationIndexIdentity, type McpRevocationIndexRequest, type McpRevocationIndexResponse } from "./revocation-index-contract.js";

function response(value: unknown): McpRevocationIndexResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid MCP index response");
  const row = value as Record<string, unknown>;
  if (row.complete === true && Object.keys(row).sort().join() === "complete,receipt") return { complete: true, receipt: parseMcpRevocationIndexReceipt(row.receipt) };
  if (row.complete === false && Object.keys(row).sort().join() === "baseRevision,complete" && Number.isSafeInteger(row.baseRevision) && Number(row.baseRevision) >= -1) return { complete: false, baseRevision: Number(row.baseRevision) };
  throw new Error("Invalid MCP index response");
}
const BASE_RETRY_MS = 5_000;
const MAX_TRANSIENT_RETRY_MS = 300_000;
const MAX_UNSUPPORTED_RETRY_MS = 900_000;

function isUnsupportedBrokerEndpointError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (typeof CloudStackJwsError === "function" && error instanceof CloudStackJwsError) {
    return error.status === 404 || error.status === 501;
  }
  const candidate = error as { name?: unknown; status?: unknown };
  return (candidate.name === "CloudStackJwsError" || candidate.name === "PaperclipCloudConnectorError")
    && (candidate.status === 404 || candidate.status === 501);
}

function connectorRetryAt(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  if (typeof CloudStackJwsError === "function" && error instanceof CloudStackJwsError) {
    return error.retryAt;
  }
  const candidate = error as { name?: unknown; retryAt?: unknown };
  return (candidate.name === "CloudStackJwsError" || candidate.name === "PaperclipCloudConnectorError")
    && typeof candidate.retryAt === "number"
    ? candidate.retryAt
    : undefined;
}

function nextRevocationIndexRetryAt(consecutiveFailures: number, error: unknown, now = Date.now()): number {
  const unsupported = isUnsupportedBrokerEndpointError(error);
  const maxDelayMs = unsupported ? MAX_UNSUPPORTED_RETRY_MS : MAX_TRANSIENT_RETRY_MS;
  const factor = unsupported ? 4 : 2;
  const exponent = Math.min(Math.max(0, consecutiveFailures - 1), 8);
  let delayMs = Math.min(maxDelayMs, BASE_RETRY_MS * factor ** exponent);
  const advised = connectorRetryAt(error);
  if (advised !== undefined && Number.isFinite(advised) && advised > now) {
    delayMs = Math.min(maxDelayMs, Math.max(delayMs, advised - now));
  }
  return now + delayMs;
}

export function startMcpRevocationIndexSync(db: Db, coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  input: { client?: { publish: (request: McpRevocationIndexRequest) => Promise<unknown> }; key?: string; workerManager?: PluginWorkerManager | null } = {}) {
  const startupConfig = cloudStackAuthConfigFromEnv();
  const startupStackClient = startupConfig ? createCloudStackJwsClient({ config: startupConfig }) : undefined;
  const requested = new Set<string>(["*"]);
  const deferred = new Set<string>();
  let consecutiveFailures = 0;
  let retryAt: number | null = null;
  let unsubscribeBrokerReady: (() => void) | undefined;
  const nextRunAt = () => retryAt !== null ? retryAt : requested.size ? Date.now() + BASE_RETRY_MS : null;
  const registered = coordinator.register(DELIVERY_QUEUES.mcpRevocationIndex, {
    retryMs: BASE_RETRY_MS, pausePassiveMaintenance: true,
    onSettled: hints => { for (const hint of hints ?? ["*"]) requested.add(hint); },
    onStop: () => { unsubscribeBrokerReady?.(); unsubscribeBrokerReady = undefined; },
    async run(signal) {
      const managed = getCloudRuntimeIdentity();
      if (!managed) { requested.clear(); deferred.clear(); consecutiveFailures = 0; retryAt = null; return; }
      if (retryAt !== null && Date.now() < retryAt) return;
      retryAt = null;
      const resources = [managed.canonicalOrigin + "/mcp/paperclip", managed.canonicalOrigin + "/mcp/runner"];
      const hints = [...requested]; requested.clear();
      for (const hint of deferred) {
        if (!hints.includes(hint)) hints.push(hint);
      }
      deferred.clear();
      try {
        let runPluginClient: McpBrokerClient | null = null;
        let runConfig = startupConfig;
        let runInstanceId: string | undefined = startupConfig?.instanceId;
        let runClient: { publish: (request: McpRevocationIndexRequest) => Promise<unknown> } | undefined = input.client;
        if (!runClient) {
          const pluginResolution = await resolveMcpBrokerClient(db, {
            method: "syncMcpRevocationIndex",
            workerManager: input.workerManager,
          });
          if (pluginResolution.client) {
            runPluginClient = pluginResolution.client;
            runConfig = null;
            runInstanceId = runPluginClient.identity.instanceId;
            runClient = {
              publish: (request: McpRevocationIndexRequest) =>
                runPluginClient!.syncMcpRevocationIndex({
                  subject: request.operatorId,
                  companyId: request.companyId,
                  serialized: JSON.stringify(request),
                }),
            };
          } else {
            const currentEnvConfig = cloudStackAuthConfigFromEnv();
            if (currentEnvConfig) {
              runConfig = currentEnvConfig;
              runInstanceId = currentEnvConfig.instanceId;
              const stackClient =
                startupStackClient
                && startupConfig
                && currentEnvConfig.instanceId === startupConfig.instanceId
                && currentEnvConfig.baseUrl === startupConfig.baseUrl
                && currentEnvConfig.environment === startupConfig.environment
                && currentEnvConfig.signPrivateKey === startupConfig.signPrivateKey
                && currentEnvConfig.sealPrivateKey === startupConfig.sealPrivateKey
                  ? startupStackClient
                  : createCloudStackJwsClient({ config: currentEnvConfig });
              runClient = {
                publish: (request: McpRevocationIndexRequest) =>
                  stackClient.syncMcpRevocationIndex({
                    subject: request.operatorId,
                    companyId: request.companyId,
                    serialized: JSON.stringify(request),
                  }),
              };
            } else if (pluginResolution.transientFailure) {
              throw pluginResolution.error instanceof Error
                ? pluginResolution.error
                : new CloudStackJwsError("MCP broker plugin is unavailable", "CONNECTOR_UNAVAILABLE");
            }
          }
        }
        if (!runClient) {
          for (const hint of hints) deferred.add(hint);
          if (deferred.size === 0) deferred.add("*");
          consecutiveFailures = 0;
          retryAt = null;
          return;
        }
        const assertCurrentAuthority = () => {
          const current = getCloudRuntimeIdentity();
          if (!current || current.stackId !== managed.stackId || current.canonicalOrigin !== managed.canonicalOrigin) {
            throw new Error("MCP revocation index current authority changed");
          }
          if (runPluginClient) {
            if (!runPluginClient.isAuthorityCurrent()) throw new Error("MCP revocation index current authority changed");
          } else if (runConfig) {
            const currentConfig = cloudStackAuthConfigFromEnv();
            if (!currentConfig || currentConfig.instanceId !== runConfig.instanceId || currentConfig.baseUrl !== runConfig.baseUrl
              || currentConfig.environment !== runConfig.environment || currentConfig.signPrivateKey !== runConfig.signPrivateKey
              || currentConfig.sealPrivateKey !== runConfig.sealPrivateKey) throw new Error("MCP revocation index current authority changed");
          }
        };
        const publish = (request: McpRevocationIndexRequest) => { assertCurrentAuthority(); return runClient!.publish(request); };
        const [configured] = await db.select({ id: grants.id }).from(grants)
          .where(and(isNull(grants.revokedAt), inArray(grants.resource, resources))).limit(1);
        if (!configured) { consecutiveFailures = 0; retryAt = null; return; }
        const key = input.key ?? deriveLocalEncryptedInstanceSecret(`mcp-revocation-index:v1:${runInstanceId!}`);
        const keyId = mcpRevocationKeyId(key);
        const pending = await db.select({ grant: grants }).from(grants)
          .where(and(isNull(grants.revokedAt), inArray(grants.resource, resources),
            sql`(COALESCE(${grants.revocationIndexReceipt}->'revision', 'null'::jsonb) <> to_jsonb(${grants.revocationRevision}) OR COALESCE(${grants.revocationIndexReceipt}->>'keyId', '') <> ${keyId})`))
          .orderBy(asc(grants.id)).limit(20);
        if (!pending.length) { consecutiveFailures = 0; retryAt = null; return; }
        for (const { grant } of pending) {
          signal.throwIfAborted();
          if (grant.revocationIndexReceipt && grant.revocationIndexReceipt.keyId !== keyId) {
            await db.update(grants).set({ revocationIndexReceipt: null }).where(and(eq(grants.id, grant.id), eq(grants.revocationRevision, grant.revocationRevision)));
          }
          const identity: McpRevocationIndexIdentity = { authorityId: mcpRevocationAuthorityId(grant.id, keyId), companyId: grant.companyId, operatorId: grant.userId,
            clientId: grant.clientId, resource: grant.resource, revision: grant.revocationRevision, keyId };
          let result = response(await publish({ ...identity, operation: "begin", key }));
          if (!result.complete) {
            const baseRevision = result.baseRevision;
            if (baseRevision > grant.revocationRevision) throw new Error("MCP index base revision is in the future");
            let cursor: { revision: number; id: string } | undefined;
            while (!signal.aborted) {
              const page = await db.select({ id: tokens.id, tokenHash: tokens.tokenHash, kind: tokens.kind, revision: tokens.revocationRevision }).from(tokens)
                .where(and(eq(tokens.grantId, grant.id), gt(tokens.revocationRevision, baseRevision), lte(tokens.revocationRevision, grant.revocationRevision),
                  cursor ? or(gt(tokens.revocationRevision, cursor.revision), and(eq(tokens.revocationRevision, cursor.revision), gt(tokens.id, cursor.id))) : undefined))
                .orderBy(asc(tokens.revocationRevision), asc(tokens.id)).limit(200);
              if (page.some(token => token.kind !== "access" && token.kind !== "refresh")) throw new Error("Unknown MCP token kind cannot be indexed");
              if (page.length) result = response(await publish({ ...identity, operation: "append", entries: page.map(token => ({
                tokenKind: token.kind, fingerprint: mcpRevocationFingerprint(key, token.tokenHash, grant.clientId, grant.resource),
              })) }));
              if (page.length < 200) break;
              const last = page.at(-1)!; cursor = { revision: last.revision, id: last.id };
            }
            signal.throwIfAborted();
            result = response(await publish({ ...identity, operation: "complete" }));
          }
          if (!result.complete || result.receipt.authorityId !== identity.authorityId || result.receipt.keyId !== keyId || result.receipt.revision !== grant.revocationRevision) throw new Error("MCP revocation publication was not acknowledged");
          if (runPluginClient) {
            const liveIdentity = await runPluginClient.getCurrentIdentity();
            if (!sameMcpBrokerIdentity(runPluginClient.identity, liveIdentity)) {
              throw new Error("MCP revocation index current authority changed");
            }
          }
          assertCurrentAuthority();
          await db.update(grants).set({ revocationIndexReceipt: result.receipt }).where(and(eq(grants.id, grant.id), eq(grants.revocationRevision, grant.revocationRevision), isNull(grants.revokedAt)));
          consecutiveFailures = 0;
        }
        consecutiveFailures = 0;
        retryAt = null;
        if (pending.length === 20) requested.add("*");
      } catch (error) {
        for (const hint of hints) requested.add(hint);
        if (requested.size === 0) requested.add("*");
        consecutiveFailures = Math.min(consecutiveFailures + 1, 9);
        retryAt = nextRevocationIndexRetryAt(consecutiveFailures, error);
        throw error;
      }
    },
    hasPending: async () => false,
    nextRunAt,
    retryAtOnError: () => retryAt,
  });
  if (registered && !input.client) {
    unsubscribeBrokerReady = subscribeMcpBrokerReadiness(
      db,
      () => {
        for (const hint of deferred) requested.add(hint);
        deferred.clear();
        if (requested.size === 0) requested.add("*");
        retryAt = null;
        registered.wake();
      },
      { workerManager: input.workerManager, method: "syncMcpRevocationIndex" },
    );
  }
  return registered ? {
    ...registered,
    wake() {
      for (const hint of deferred) requested.add(hint);
      deferred.clear();
      retryAt = null;
      registered.wake();
    },
  } : registered;
}
