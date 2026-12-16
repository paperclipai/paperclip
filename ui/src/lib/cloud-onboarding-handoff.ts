import type { CloudInstanceHealthStatus } from "@/api/health";
import { cloudAppUrl } from "./cloudLinks";

function parseOrigin(value: string | undefined | null): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function isLoopback(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || /^127\.[\d.]+$/.test(host) || host === "[::1]";
}

export function cloudDesktopOnboardingUrl(cloud: CloudInstanceHealthStatus, browserOrigin: string): string | null {
  const controlPlane = cloudAppUrl(cloud.cloudBaseUrl, "/");
  const controlPlaneOrigin = controlPlane ? new URL(controlPlane).origin : null;
  const usableTenantOrigin = (url: URL | null) => url?.protocol === "https:"
    && !isLoopback(url)
    && url.origin !== controlPlaneOrigin;
  const canonical = parseOrigin(cloud.runtimeIdentity?.canonicalOrigin);
  if (canonical && usableTenantOrigin(canonical)) return new URL("/onboarding", canonical).href;

  const browser = parseOrigin(browserOrigin);
  if (!browser) return null;
  if (usableTenantOrigin(browser)) return new URL("/onboarding", browser).href;

  return null;
}
