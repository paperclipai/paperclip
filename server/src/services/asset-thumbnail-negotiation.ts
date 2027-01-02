import {
  isResizableRasterContentType,
  type AssetThumbnailFormat,
} from "./asset-content-cache.js";

const ACCEPT_Q_VALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

export interface ThumbnailNegotiationVariant {
  format: AssetThumbnailFormat;
  preferWebp: boolean;
  varyAccept: boolean;
  cacheKeySuffix: "" | ":webp";
}

const DEFAULT_THUMBNAIL_VARIANT: ThumbnailNegotiationVariant = {
  format: "orig",
  preferWebp: false,
  varyAccept: false,
  cacheKeySuffix: "",
};

export function isWebpNegotiableContentType(contentType: string | null | undefined): boolean {
  if (!isResizableRasterContentType(contentType)) return false;
  const mediaType = contentType!.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType !== "image/webp";
}

export function acceptsWebp(acceptHeader: string | string[] | undefined): boolean {
  if (!acceptHeader) return false;
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : acceptHeader;
  for (const part of raw.split(",")) {
    const segments = part.split(";");
    const mediaType = segments[0]?.trim().toLowerCase();
    if (mediaType !== "image/webp") continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eqIdx = param.indexOf("=");
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== "q") continue;
      const val = param.slice(eqIdx + 1).trim();
      if (!ACCEPT_Q_VALUE_PATTERN.test(val)) {
        valid = false;
        break;
      }
      q = Number.parseFloat(val);
    }
    if (valid && q > 0) return true;
  }
  return false;
}

export function resolveThumbnailNegotiation(
  contentType: string | null | undefined,
  acceptHeader: string | string[] | undefined,
  enabled = true,
): ThumbnailNegotiationVariant {
  if (!enabled || !isWebpNegotiableContentType(contentType)) {
    return DEFAULT_THUMBNAIL_VARIANT;
  }
  if (acceptsWebp(acceptHeader)) {
    return {
      format: "webp",
      preferWebp: true,
      varyAccept: true,
      cacheKeySuffix: ":webp",
    };
  }
  return {
    format: "orig",
    preferWebp: false,
    varyAccept: true,
    cacheKeySuffix: "",
  };
}
