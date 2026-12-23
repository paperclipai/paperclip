import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { getCloudRuntimeIdentity } from "../cloud-runtime-identity.js";
import { cloudStackAuthConfigFromEnv, createCloudStackJwsClient } from "../cloud-stack-jws.js";
import { resolveMcpBrokerClient, sameMcpBrokerIdentity } from "../mcp-broker-plugin.js";
import { McpEventError, type EventFetch } from "./event-webhooks.js";
import type { CloudEventAuthority } from "./cloud-event-authority.js";
import type { McpPrincipal, PublicMcpOAuth } from "./oauth.js";

const authoritySchema = z.object({ version: z.literal(1), stackId: z.string().min(1), instanceId: z.string().min(1),
  userId: z.string().min(1), companyId: z.uuid(), grantId: z.uuid(), clientId: z.string().min(1),
  upstreamClientId: z.string().min(1), resource: z.string().url(), expiresAt: z.number().int().positive().safe() }).strict();

export function currentDotEventNamespace(oauth: Pick<PublicMcpOAuth, "config">) {
  const identity = getCloudRuntimeIdentity();
  if (!identity || oauth.config.origin !== identity.canonicalOrigin
    || oauth.config.resource !== identity.canonicalOrigin + "/mcp/runner"
    || oauth.config.authorizationOrigin !== undefined && oauth.config.authorizationOrigin !== identity.canonicalOrigin) {
    throw new McpEventError(-32602, "Hosted Dot subscription authority is unavailable.");
  }
  return identity;
}

export async function authorizeDotCloudEvent(oauth: Pick<PublicMcpOAuth, "config" | "authorizeGrant">, principal: McpPrincipal,
  authority: CloudEventAuthority, fetcher: EventFetch, now: () => number, options?: { db?: Db }) {
  try {
    if (authority.transport !== "tenant-dot-v1" || authority.expiresAt <= now()) throw new Error();
    const identity = currentDotEventNamespace(oauth);
    if (!identity || oauth.config.origin !== identity.canonicalOrigin
      || oauth.config.resource !== identity.canonicalOrigin + "/mcp/runner"
      || oauth.config.authorizationOrigin !== undefined && oauth.config.authorizationOrigin !== identity.canonicalOrigin) throw new Error();
    const serialized = JSON.stringify({ proof: authority.token, resource: oauth.config.resource });
    const pluginResolution = options?.db
      ? await resolveMcpBrokerClient(options.db, {
          companyId: principal.grant.companyId,
          method: "verifyMcpSubscriptionAuthority",
        })
      : { client: null, transientFailure: false };
    let value: z.infer<typeof authoritySchema>;
    if (pluginResolution.client) {
      const broker = pluginResolution.client;
      const beforeIdentity = broker.identity;
      value = authoritySchema.parse(await broker.verifyMcpSubscriptionAuthority({
        subject: principal.grant.userId,
        companyId: principal.grant.companyId,
        serialized,
      }));
      const current = getCloudRuntimeIdentity();
      const afterIdentity = await broker.getCurrentIdentity(principal.grant.companyId);
      if (!current || !sameMcpBrokerIdentity(beforeIdentity, afterIdentity) || current.stackId !== identity.stackId
        || current.claimId !== identity.claimId || current.canonicalOrigin !== identity.canonicalOrigin
        || value.stackId !== identity.stackId || value.instanceId !== beforeIdentity.instanceId
        || value.userId !== principal.grant.userId || value.companyId !== principal.grant.companyId
        || value.grantId !== principal.grant.id || value.upstreamClientId !== principal.grant.clientId
        || value.resource !== oauth.config.resource || value.expiresAt !== authority.expiresAt || value.expiresAt <= now()) throw new Error();
    } else {
      const config = cloudStackAuthConfigFromEnv();
      if (!config) throw new Error();
      const stackClient = createCloudStackJwsClient({ config, now, request: (url, init) =>
        fetcher(typeof url === "string" ? url : url instanceof URL ? url.href : url.url, init ?? {}) });
      value = authoritySchema.parse(await stackClient.dotSubscriptionAuthority({ subject: principal.grant.userId,
        companyId: principal.grant.companyId, serialized }));
      const current = getCloudRuntimeIdentity(), currentConfig = cloudStackAuthConfigFromEnv();
      if (!current || !currentConfig || current.stackId !== identity.stackId || current.claimId !== identity.claimId
        || current.canonicalOrigin !== identity.canonicalOrigin || currentConfig.instanceId !== config.instanceId
        || currentConfig.baseUrl !== config.baseUrl || value.stackId !== identity.stackId || value.instanceId !== config.instanceId
        || value.userId !== principal.grant.userId || value.companyId !== principal.grant.companyId
        || value.grantId !== principal.grant.id || value.upstreamClientId !== principal.grant.clientId
        || value.resource !== oauth.config.resource || value.expiresAt !== authority.expiresAt || value.expiresAt <= now()) throw new Error();
    }
    const authorized = await oauth.authorizeGrant(principal.grant.id);
    if (authorized.grant.userId !== value.userId || authorized.grant.companyId !== value.companyId
      || authorized.grant.clientId !== value.upstreamClientId || authorized.grant.resource !== value.resource) throw new Error();
  } catch {
    throw new McpEventError(-32602, "Hosted Dot subscription authority is unavailable.");
  }
}
