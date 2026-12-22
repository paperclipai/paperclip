import { getCloudRuntimeIdentity } from "../cloud-runtime-identity.js";
import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { mcpOauthGrants as grants, mcpOauthTokens as tokens, type Db } from "@paperclipai/db";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
  createCloudStackJwsClient,
} from "../cloud-stack-jws.js";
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
  input: { client?: { publish: (request: McpRevocationIndexRequest) => Promise<unknown> }; key?: string } = {}) {
  const config = cloudStackAuthConfigFromEnv();
  const stackClient = config ? createCloudStackJwsClient({ config }) : undefined;
  const client = input.client ?? (stackClient ? { publish: (request: McpRevocationIndexRequest) => stackClient.syncMcpRevocationIndex({
    subject: request.operatorId, companyId: request.companyId, serialized: JSON.stringify(request) }) } : undefined);
  const requested = new Set<string>(["*"]);
  let consecutiveFailures = 0;
  let retryAt: number | null = null;
  const nextRunAt = () => retryAt !== null ? retryAt : requested.size ? Date.now() + BASE_RETRY_MS : null;
  const registered = coordinator.register(DELIVERY_QUEUES.mcpRevocationIndex, {
    retryMs: BASE_RETRY_MS, pausePassiveMaintenance: true,
    onSettled: hints => { for (const hint of hints ?? ["*"]) requested.add(hint); },
    async run(signal) {
      const managed = getCloudRuntimeIdentity();
      if (!client || !managed) { requested.clear(); consecutiveFailures = 0; retryAt = null; return; }
      if (retryAt !== null && Date.now() < retryAt) return;
      retryAt = null;
      const resources = [managed.canonicalOrigin + "/mcp/paperclip", managed.canonicalOrigin + "/mcp/runner"];
      const assertCurrentAuthority = () => {
        const current = getCloudRuntimeIdentity(), currentConfig = cloudStackAuthConfigFromEnv();
        if (!current || current.stackId !== managed.stackId || current.canonicalOrigin !== managed.canonicalOrigin
          || config && (!currentConfig || currentConfig.instanceId !== config.instanceId || currentConfig.baseUrl !== config.baseUrl
            || currentConfig.environment !== config.environment || currentConfig.signPrivateKey !== config.signPrivateKey
            || currentConfig.sealPrivateKey !== config.sealPrivateKey)) throw new Error("MCP revocation index current authority changed");
      };
      const publish = (request: McpRevocationIndexRequest) => { assertCurrentAuthority(); return client.publish(request); };
      const hints = [...requested]; requested.clear();
      try {
        const [configured] = await db.select({ id: grants.id }).from(grants)
          .where(and(isNull(grants.revokedAt), inArray(grants.resource, resources))).limit(1);
        if (!configured) { consecutiveFailures = 0; retryAt = null; return; }
        const key = input.key ?? deriveLocalEncryptedInstanceSecret(`mcp-revocation-index:v1:${config!.instanceId}`);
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
  return registered ? {
    ...registered,
    wake() {
      retryAt = null;
      registered.wake();
    },
  } : registered;
}
