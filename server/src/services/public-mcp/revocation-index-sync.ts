import { getCloudRuntimeIdentity } from "../cloud-runtime-identity.js";
import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { mcpOauthGrants as grants, mcpOauthTokens as tokens, type Db } from "@paperclipai/db";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
  createCloudStackJwsClient,
  type CloudStackAuthConfig,
} from "../cloud-stack-jws.js";
import { inUuidArray, isCanonicalUuid } from "../../database-id-filter.js";
import { isManagedPluginEnabledForCompany } from "../managed-plugin-worker-env.js";
import {
  createMcpBrokerScopedResolver,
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
const MAX_GRANT_SCAN_PAGES = 50;

type GrantPublisher =
  | {
      kind: "injected";
      key: string;
      keyId: string;
      publish: (request: McpRevocationIndexRequest) => Promise<unknown>;
    }
  | {
      kind: "plugin";
      client: McpBrokerClient;
      key: string;
      keyId: string;
      publish: (request: McpRevocationIndexRequest) => Promise<unknown>;
    }
  | {
      kind: "legacy";
      config: CloudStackAuthConfig;
      key: string;
      keyId: string;
      publish: (request: McpRevocationIndexRequest) => Promise<unknown>;
    };

type GrantPublisherResolution =
  | { status: "ready"; publisher: GrantPublisher }
  | { status: "deferred" }
  | { status: "transient_error"; error: unknown };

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
        const deriveGrantKey = (instanceId: string | undefined) => {
          const key = input.key ?? deriveLocalEncryptedInstanceSecret(`mcp-revocation-index:v1:${instanceId!}`);
          return { key, keyId: mcpRevocationKeyId(key) };
        };
        const deferAndReturn = () => {
          for (const hint of hints) deferred.add(hint);
          if (deferred.size === 0) deferred.add("*");
          consecutiveFailures = 0;
          retryAt = null;
        };

        let uniformKeyId: string | undefined;
        let sqlCompanyIds: string[] | null = null;
        let resolvePublisherForCompany: (companyId: string) => Promise<GrantPublisherResolution>;

        if (input.client) {
          const { key, keyId } = deriveGrantKey(startupConfig?.instanceId);
          uniformKeyId = keyId;
          const injectedPublisher: GrantPublisher = {
            kind: "injected",
            key,
            keyId,
            publish: input.client.publish,
          };
          resolvePublisherForCompany = async () => ({ status: "ready", publisher: injectedPublisher });
        } else {
          const currentEnvConfig = cloudStackAuthConfigFromEnv();
          const legacyPublisher: GrantPublisher | null = currentEnvConfig
            ? (() => {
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
                const { key, keyId } = deriveGrantKey(currentEnvConfig.instanceId);
                return {
                  kind: "legacy",
                  config: currentEnvConfig,
                  key,
                  keyId,
                  publish: (request: McpRevocationIndexRequest) =>
                    stackClient.syncMcpRevocationIndex({
                      subject: request.operatorId,
                      companyId: request.companyId,
                      serialized: JSON.stringify(request),
                    }),
                };
              })()
            : null;

          const brokerPass = await createMcpBrokerScopedResolver(db, {
            method: "syncMcpRevocationIndex",
            workerManager: input.workerManager,
          });
          if (!brokerPass.hasCandidatePlugins && !legacyPublisher) {
            deferAndReturn();
            return;
          }

          if (!brokerPass.hasCandidatePlugins && legacyPublisher) {
            uniformKeyId = legacyPublisher.keyId;
            resolvePublisherForCompany = async () => ({ status: "ready", publisher: legacyPublisher });
          } else {
            if (!legacyPublisher && brokerPass.allowedCompanyIds !== null) {
              sqlCompanyIds = brokerPass.allowedCompanyIds.filter((id) => isCanonicalUuid(id.toLowerCase()));
              if (sqlCompanyIds.length === 0) {
                deferAndReturn();
                return;
              }
            }
            const publisherByCompany = new Map<string, Promise<GrantPublisherResolution>>();
            resolvePublisherForCompany = (companyId: string) => {
              const existing = publisherByCompany.get(companyId);
              if (existing) return existing;
              const promise = (async (): Promise<GrantPublisherResolution> => {
                const pluginResolution = await brokerPass.resolveClientForCompany(companyId);
                if (pluginResolution.client) {
                  const pluginClient = pluginResolution.client;
                  const { key, keyId } = deriveGrantKey(pluginClient.identity.instanceId);
                  return {
                    status: "ready",
                    publisher: {
                      kind: "plugin",
                      client: pluginClient,
                      key,
                      keyId,
                      publish: (request: McpRevocationIndexRequest) =>
                        pluginClient.syncMcpRevocationIndex({
                          subject: request.operatorId,
                          companyId: request.companyId,
                          serialized: JSON.stringify(request),
                        }),
                    },
                  };
                }
                if (legacyPublisher) {
                  return { status: "ready", publisher: legacyPublisher };
                }
                if (pluginResolution.transientFailure) {
                  return {
                    status: "transient_error",
                    error: pluginResolution.error instanceof Error
                      ? pluginResolution.error
                      : new CloudStackJwsError("MCP broker plugin is unavailable", "CONNECTOR_UNAVAILABLE"),
                  };
                }
                return { status: "deferred" };
              })();
              publisherByCompany.set(companyId, promise);
              return promise;
            };
          }
        }

        const assertCurrentAuthority = (publisher: GrantPublisher, companyId: string) => {
          const current = getCloudRuntimeIdentity();
          if (!current || current.stackId !== managed.stackId || current.canonicalOrigin !== managed.canonicalOrigin) {
            throw new Error("MCP revocation index current authority changed");
          }
          if (publisher.kind === "plugin") {
            if (!publisher.client.isAuthorityCurrent()) {
              throw new Error("MCP revocation index current authority changed");
            }
            let companyStillAllowed = false;
            try {
              companyStillAllowed = isManagedPluginEnabledForCompany(publisher.client.pluginKey, companyId);
            } catch {
              companyStillAllowed = false;
            }
            if (!companyStillAllowed) {
              throw new Error("MCP revocation index current authority changed");
            }
          } else if (publisher.kind === "legacy") {
            const currentConfig = cloudStackAuthConfigFromEnv();
            if (!currentConfig || currentConfig.instanceId !== publisher.config.instanceId || currentConfig.baseUrl !== publisher.config.baseUrl
              || currentConfig.environment !== publisher.config.environment || currentConfig.signPrivateKey !== publisher.config.signPrivateKey
              || currentConfig.sealPrivateKey !== publisher.config.sealPrivateKey) {
              throw new Error("MCP revocation index current authority changed");
            }
          }
        };

        const scopeConditions = [
          isNull(grants.revokedAt),
          inArray(grants.resource, resources),
          ...(sqlCompanyIds ? [inUuidArray(grants.companyId, sqlCompanyIds)] : []),
        ];
        const [configured] = await db.select({ id: grants.id }).from(grants)
          .where(and(...scopeConditions)).limit(1);
        if (!configured) { consecutiveFailures = 0; retryAt = null; return; }

        let cursorId: string | undefined;
        let publishedCount = 0;
        let deferredAny = false;
        let hasMoreWork = false;
        for (let pageIndex = 0; pageIndex < MAX_GRANT_SCAN_PAGES && !signal.aborted && publishedCount < 20; pageIndex++) {
          const pending = await db.select({ grant: grants }).from(grants)
            .where(and(
              ...scopeConditions,
              ...(uniformKeyId
                ? [sql`(COALESCE(${grants.revocationIndexReceipt}->'revision', 'null'::jsonb) <> to_jsonb(${grants.revocationRevision}) OR COALESCE(${grants.revocationIndexReceipt}->>'keyId', '') <> ${uniformKeyId})`]
                : []),
              ...(cursorId ? [gt(grants.id, cursorId)] : []),
            ))
            .orderBy(asc(grants.id)).limit(20);
          if (!pending.length) break;

          for (const { grant } of pending) {
            signal.throwIfAborted();
            const resolved = await resolvePublisherForCompany(grant.companyId);
            if (resolved.status === "deferred") {
              deferredAny = true;
              continue;
            }
            if (resolved.status === "transient_error") {
              throw resolved.error;
            }
            const { publisher } = resolved;
            const { key, keyId } = publisher;
            if (
              grant.revocationIndexReceipt
              && grant.revocationIndexReceipt.revision === grant.revocationRevision
              && grant.revocationIndexReceipt.keyId === keyId
            ) {
              continue;
            }

            const publish = (request: McpRevocationIndexRequest) => {
              assertCurrentAuthority(publisher, grant.companyId);
              return publisher.publish(request);
            };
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
            if (publisher.kind === "plugin") {
              const liveIdentity = await publisher.client.getCurrentIdentity();
              if (!sameMcpBrokerIdentity(publisher.client.identity, liveIdentity)) {
                throw new Error("MCP revocation index current authority changed");
              }
            }
            assertCurrentAuthority(publisher, grant.companyId);
            await db.update(grants).set({ revocationIndexReceipt: result.receipt }).where(and(eq(grants.id, grant.id), eq(grants.revocationRevision, grant.revocationRevision), isNull(grants.revokedAt)));
            publishedCount++;
            consecutiveFailures = 0;
            if (publishedCount >= 20) {
              hasMoreWork = true;
              break;
            }
          }

          if (pending.length < 20) break;
          const lastId = pending.at(-1)!.grant.id;
          if (lastId === cursorId) break;
          cursorId = lastId;
          if (publishedCount >= 20) {
            hasMoreWork = true;
            break;
          }
        }
        if (deferredAny) {
          for (const hint of hints) deferred.add(hint);
          if (deferred.size === 0) deferred.add("*");
        }
        consecutiveFailures = 0;
        retryAt = null;
        if (hasMoreWork) requested.add("*");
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
