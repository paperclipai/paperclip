import { and, eq, or } from "drizzle-orm";
import {
  authUsers,
  connectionGrantMembers,
  toolConnectionInstalls,
  type Db,
} from "@paperclipai/db";
import {
  aiProviderPluginDescriptorSchema,
  aiProviderPluginSlug,
  isEmailAllowedForDomains,
  type AiProviderCatalogResult,
  type AiProviderPluginDescriptor,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { isLoopbackHost } from "../url-utils.js";

export function managedPluginConnectionUid(pluginKey: string): string {
  return `ai-plugin-managed:${aiProviderPluginSlug(pluginKey)}`;
}

export function managedProviderForProtocol(protocol: AiProviderPluginDescriptor["protocol"]): "openai" | "anthropic" {
  return protocol === "messages" ? "anthropic" : "openai";
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function validatePluginAiBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw unprocessable("The AI provider plugin returned an invalid endpoint URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw unprocessable("The AI provider plugin endpoint URL must not contain credentials, query parameters, or fragments.");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw unprocessable("The AI provider plugin endpoint URL must use HTTPS (or loopback HTTP for local development).");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function parseAiProviderManifestDescriptor(manifest: {
  capabilities?: readonly string[];
  aiProvider?: unknown;
} | null | undefined): AiProviderPluginDescriptor | null {
  if (!manifest?.capabilities?.includes("ai.providers.provide") || !manifest.aiProvider) {
    return null;
  }
  const parsed = aiProviderPluginDescriptorSchema.safeParse(manifest.aiProvider);
  return parsed.success ? parsed.data : null;
}

export async function isUserEligibleForAiProviderCatalog(
  db: Db,
  userId: string | null | undefined,
  catalogState: AiProviderCatalogResult,
): Promise<boolean> {
  const allowedDomains = catalogState.allowedUserEmailDomains;
  if (!allowedDomains || allowedDomains.length === 0) return true;
  if (!userId) return false;
  const [user] = await db
    .select({
      email: authUsers.email,
      emailVerified: authUsers.emailVerified,
    })
    .from(authUsers)
    .where(eq(authUsers.id, userId))
    .limit(1);
  return Boolean(user && user.emailVerified && isEmailAllowedForDomains(user.email, allowedDomains));
}

export async function canUserAccessOrganizationGrant(
  executor: Pick<Db, "select">,
  companyId: string,
  grantId: string,
  userId?: string | null,
): Promise<boolean> {
  if (!userId) return true;
  const audience = await executor
    .select({
      subjectType: connectionGrantMembers.subjectType,
      subjectId: connectionGrantMembers.subjectId,
    })
    .from(connectionGrantMembers)
    .where(
      and(
        eq(connectionGrantMembers.companyId, companyId),
        eq(connectionGrantMembers.grantId, grantId),
      ),
    );
  return (
    audience.length === 0
    || audience.some((member) => member.subjectType === "user" && member.subjectId === userId)
  );
}

export async function hasUsableConnectionInstall(
  executor: Pick<Db, "select">,
  companyId: string,
  connectionId: string,
  agentId?: string,
): Promise<boolean> {
  const installs = await executor
    .select({ id: toolConnectionInstalls.id })
    .from(toolConnectionInstalls)
    .where(
      and(
        eq(toolConnectionInstalls.companyId, companyId),
        eq(toolConnectionInstalls.connectionId, connectionId),
        agentId
          ? or(
              and(
                eq(toolConnectionInstalls.targetType, "company"),
                eq(toolConnectionInstalls.targetId, companyId),
              ),
              and(
                eq(toolConnectionInstalls.targetType, "agent"),
                eq(toolConnectionInstalls.targetId, agentId),
              ),
            )
          : and(
              eq(toolConnectionInstalls.targetType, "company"),
              eq(toolConnectionInstalls.targetId, companyId),
            ),
      ),
    )
    .limit(1);
  return installs.length > 0;
}
