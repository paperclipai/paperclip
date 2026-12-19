import { parentPort } from "node:worker_threads";
import sharp from "sharp";
import { renderAgentSvg } from "@paperclipai/shared/cliplab/static";
import { CAP_V1_COLORS } from "@paperclipai/shared/cliplab/palette-tokens";
import { PAPERCLIP_DARK_AVATAR_BACKGROUND, type CharacterPaletteId } from "@paperclipai/shared/agent-appearance";
import type { AgentAvatarRequest } from "./agent-avatars.js";

const MAX_SVG_TEMPLATE_CACHE_ENTRIES = 32;
const METADATA_TAG_PATTERN = /<metadata>[\s\S]*?<\/metadata>/;
const BODY_GRADIENT_PATTERN =
  /(<linearGradient id="agent-body-gradient"[^>]*><stop stop-color=")#[0-9a-f]{6}("\/><stop offset="1" stop-color=")#[0-9a-f]{6}("\/>)/i;
const LIGHT_GRADIENT_PATTERN =
  /(<linearGradient id="agent-candle-light-gradient"[^>]*><stop stop-color=")#[0-9a-f]{6}("\/><stop offset="1" stop-color=")#[0-9a-f]{6}("\/>)/i;

interface SvgTemplateEntry {
  svg: string;
  hasLightFill: boolean;
}

const svgTemplateCache = new Map<string, SvgTemplateEntry>();

function srgbToLinear(channel: number): number {
  return channel < 0.04045 ? channel * 0.0773993808 : Math.pow(channel * 0.9478672986 + 0.0521327014, 2.4);
}

function linearToSrgb(channel: number): number {
  return channel < 0.0031308 ? channel * 12.92 : 1.055 * Math.pow(channel, 0.41666) - 0.055;
}

/** Matches THREE.Color.prototype.multiplyScalar(shade).getHexString() in linearRGB space. */
export function shadeLinearHex(hex: string, factor: number): string {
  if (factor === 1) return hex.toLowerCase();
  const value = parseInt(hex.slice(1), 16);
  const toByte = (channel: number) =>
    Math.max(0, Math.min(255, Math.floor(linearToSrgb(srgbToLinear(channel / 255) * factor) * 255 + 0.5)));
  const rgb = (toByte((value >> 16) & 255) << 16) | (toByte((value >> 8) & 255) << 8) | toByte(value & 255);
  return `#${rgb.toString(16).padStart(6, "0")}`;
}

function recolorSvgTemplate(template: SvgTemplateEntry, paletteId: CharacterPaletteId): string {
  const colors = CAP_V1_COLORS[paletteId];
  const bodyShade = template.hasLightFill ? 0.82 : 1;
  let svg = template.svg.replace(
    BODY_GRADIENT_PATTERN,
    `$1${shadeLinearHex(colors.b, bodyShade)}$2${shadeLinearHex(colors.a, bodyShade)}$3`,
  );
  if (template.hasLightFill) {
    svg = svg.replace(
      LIGHT_GRADIENT_PATTERN,
      `$1${shadeLinearHex(colors.b, 1)}$2${shadeLinearHex(colors.a, 1)}$3`,
    );
  }
  return svg;
}

/**
 * Generates SVG artwork for a preset avatar request, reusing a cached geometry
 * template across palettes that share the same `(version, size, scale, pose, view)`.
 * All cap-v1 palettes share identical 3D mesh/face geometry and differ only in their
 * two linearGradient stops, cutting subsequent palette renders from ~15-40ms to <0.1ms.
 */
export function renderAgentAvatarSvg(request: AgentAvatarRequest): string {
  const paletteId = (request.muted ? "muted-dream" : request.appearance.paletteId) as CharacterPaletteId;
  const canTemplate = request.appearance.characterVersion === "cap-v1" && Object.prototype.hasOwnProperty.call(CAP_V1_COLORS, paletteId);
  if (!canTemplate) {
    return renderAgentSvg(request.appearance, request.size, request.scale, request.pose, request.muted, request.view);
  }

  const templateKey = `${request.appearance.characterVersion}:${request.size}:${request.scale}:${request.pose}:${request.view ?? "front"}`;
  const cached = svgTemplateCache.get(templateKey);
  if (cached) {
    svgTemplateCache.delete(templateKey);
    svgTemplateCache.set(templateKey, cached);
    return recolorSvgTemplate(cached, paletteId);
  }

  const rawSvg = renderAgentSvg(request.appearance, request.size, request.scale, request.pose, request.muted, request.view);
  if (!BODY_GRADIENT_PATTERN.test(rawSvg)) {
    return rawSvg;
  }

  const strippedSvg = rawSvg.replace(METADATA_TAG_PATTERN, "");
  const entry: SvgTemplateEntry = {
    svg: strippedSvg,
    hasLightFill: LIGHT_GRADIENT_PATTERN.test(strippedSvg),
  };
  if (svgTemplateCache.size >= MAX_SVG_TEMPLATE_CACHE_ENTRIES) {
    const oldestKey = svgTemplateCache.keys().next().value;
    if (oldestKey !== undefined) svgTemplateCache.delete(oldestKey);
  }
  svgTemplateCache.set(templateKey, entry);
  return strippedSvg;
}

export function clearAgentAvatarSvgTemplateCache(): void {
  svgTemplateCache.clear();
}

if (parentPort) {
  parentPort.on("message", async (request: AgentAvatarRequest) => {
    try {
      const svg = renderAgentAvatarSvg(request);
      const image = sharp(Buffer.from(svg));
      if (request.background === "paperclip-dark") image.flatten({ background: PAPERCLIP_DARK_AVATAR_BACKGROUND });
      const png = await image.png({ compressionLevel: 2, adaptiveFiltering: false }).toBuffer();
      parentPort!.postMessage({ png });
    } catch (error) {
      parentPort!.postMessage({ error: error instanceof Error ? error.message : "Avatar rendering failed" });
    }
  });
}
