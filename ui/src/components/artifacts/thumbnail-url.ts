import { resolveAssetThumbnailSize } from "@paperclipai/shared";

const LOCAL_THUMBNAIL_CONTENT_PATH_PATTERN = /^\/api\/(?:attachments|assets)\/[^/?#]+\/content$/;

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
  const trimmed = url.trim();
  if (!trimmed.startsWith("/api/")) return url;
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex === -1 ? "" : trimmed.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const pathname = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  if (!LOCAL_THUMBNAIL_CONTENT_PATH_PATTERN.test(pathname)) return url;
  const search = queryIndex === -1 ? "" : beforeHash.slice(queryIndex + 1);
  const params = new URLSearchParams(search);
  if (params.has("size") || params.has("download")) return url;
  params.set("size", String(resolveAssetThumbnailSize(requestedPx)));
  return `${pathname}?${params.toString()}${hash}`;
}

/**
 * Remove `?size=...` from local `/api/attachments/<id>/content` or
 * `/api/assets/<id>/content` URLs so lightbox lookups and full-resolution
 * previews resolve back to the canonical unresized content path.
 * External URLs and non-content paths are returned unchanged.
 */
export function stripArtifactThumbnailSize(url: string): string {
  const trimmed = url.trim();
  if (!trimmed.startsWith("/api/")) return url;
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex === -1 ? "" : trimmed.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex === -1) return url;
  const pathname = beforeHash.slice(0, queryIndex);
  if (!LOCAL_THUMBNAIL_CONTENT_PATH_PATTERN.test(pathname)) return url;
  const params = new URLSearchParams(beforeHash.slice(queryIndex + 1));
  if (!params.has("size")) return url;
  params.delete("size");
  const remaining = params.toString();
  return `${pathname}${remaining ? `?${remaining}` : ""}${hash}`;
}
