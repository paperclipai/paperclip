import { resolveAssetThumbnailSize } from "@paperclipai/shared";

const LOCAL_THUMBNAIL_CONTENT_PATH_PATTERN = /^\/api\/(?:attachments|assets)\/[^/?#]+\/content$/;

interface ParsedLocalContentUrl {
  pathname: string;
  params: URLSearchParams;
  hash: string;
}

function parseLocalContentUrl(url: string): ParsedLocalContentUrl | null {
  const trimmed = url.trim();
  if (!trimmed.startsWith("/api/")) return null;
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex === -1 ? "" : trimmed.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const pathname = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  if (!LOCAL_THUMBNAIL_CONTENT_PATH_PATTERN.test(pathname)) return null;
  const search = queryIndex === -1 ? "" : beforeHash.slice(queryIndex + 1);
  return { pathname, params: new URLSearchParams(search), hash };
}

/**
 * Append `?size=<bucket>` to local `/api/attachments/<id>/content` or
 * `/api/assets/<id>/content` URLs when not already sized (and not a forced
 * download URL). External URLs, data/blob URLs, and non-content paths are
 * returned unchanged.
 */
export function withArtifactThumbnailSize(
  url: string | null | undefined,
  requestedPx: number,
): string | null | undefined {
  if (!url) return url;
  const parsed = parseLocalContentUrl(url);
  if (!parsed) return url;
  if (parsed.params.has("size") || parsed.params.has("download")) return url;
  parsed.params.set("size", String(resolveAssetThumbnailSize(requestedPx)));
  return `${parsed.pathname}?${parsed.params.toString()}${parsed.hash}`;
}

/**
 * Remove `?size=...` from local `/api/attachments/<id>/content` or
 * `/api/assets/<id>/content` URLs so lightbox lookups and full-resolution
 * previews resolve back to the canonical unresized content path.
 * External URLs and non-content paths are returned unchanged.
 */
export function stripArtifactThumbnailSize(url: string): string {
  const parsed = parseLocalContentUrl(url);
  if (!parsed || !parsed.params.has("size")) return url;
  parsed.params.delete("size");
  const remaining = parsed.params.toString();
  return `${parsed.pathname}${remaining ? `?${remaining}` : ""}${parsed.hash}`;
}

/**
 * Append `#t=<seconds>` to a video URL when no hash fragment is already
 * present so browsers decode and paint an early video frame under
 * `preload="metadata"` without downloading the full file. `data:` URLs and
 * URLs that already carry a fragment are returned unchanged.
 */
export function withVideoThumbnailFragment(
  url: string | null | undefined,
  seconds = 0.1,
): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("#") || /^data:/i.test(trimmed)) return trimmed;
  return `${trimmed}#t=${seconds}`;
}
