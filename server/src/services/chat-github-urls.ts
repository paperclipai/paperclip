import { resolveConfiguredBasePath } from "../base-path.js";
import { paperclipCallbackUrl } from "../middleware/base-path.js";

export function githubChatHomepageUrl(origin: string, basePath = resolveConfiguredBasePath()): string {
  return `${new URL(origin).origin}${basePath}`;
}

export function githubChatManifestCallbackUrl(origin: string, basePath = resolveConfiguredBasePath()): string {
  return paperclipCallbackUrl("/api/chat-github/manifest/callback", origin, basePath);
}

export function githubChatIdentityCallbackUrl(origin: string, basePath = resolveConfiguredBasePath()): string {
  return paperclipCallbackUrl("/api/chat-github/identity/callback", origin, basePath);
}

export function githubChatResumeUrl(
  origin: string,
  companyPrefix: string,
  endpointId: string,
  options: { purpose?: "chat"; basePath?: string } = {},
): string {
  const purpose = options.purpose ? `&purpose=${options.purpose}` : "";
  return paperclipCallbackUrl(
    `/${companyPrefix}/apps/chat/connect?provider=github${purpose}&resume=${endpointId}`,
    origin,
    options.basePath ?? resolveConfiguredBasePath(),
  );
}
