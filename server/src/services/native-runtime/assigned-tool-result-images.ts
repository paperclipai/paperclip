import sharp from "sharp";
import {
  GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA, GENERATED_ACPX_TOOL_RESULT_MAX_IMAGES, readGeneratedAcpxToolResultImage,
  type GeneratedAcpxToolResultImage,
} from "../../vendor/paperclip-runner/index.js";
import { validatePhotonImage } from "../photon/media.js";
import { RUNNER_TOOL_RESULT_MAX_BYTES, captureRunnerToolResult, runnerToolResultMaxBytes } from "./runner-tool-results.js";

const ENVELOPE_RESERVED_BYTES = 2_048;
const SAVED_RESULT_RESERVED_BYTES = 2_048;
const IMAGE_ENTRY_RESERVED_BYTES = 64;

type CaptureIo = Parameters<typeof captureRunnerToolResult>[1];
type Presentation = Parameters<typeof captureRunnerToolResult>[2];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

type GatewayToolResult = Record<string, unknown> & { data: Record<string, unknown> & { content: unknown[] } };

function withContent(result: GatewayToolResult, content: unknown[]): GatewayToolResult {
  return {
    ...result,
    ...(typeof result.content === "string" ? {
      content: content.map((block) => isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : JSON.stringify(block)).join("\n"),
    } : {}),
    data: { ...result.data, content },
  };
}

function splitImages(result: unknown): { rest: GatewayToolResult; images: GeneratedAcpxToolResultImage[] } | null {
  if (!isRecord(result) || !isRecord(result.data) || !Array.isArray(result.data.content)) return null;
  const images: GeneratedAcpxToolResultImage[] = [];
  const content: unknown[] = [];
  for (const block of result.data.content) {
    const image = images.length < GENERATED_ACPX_TOOL_RESULT_MAX_IMAGES && isRecord(block) && block.type === "image"
      ? readGeneratedAcpxToolResultImage({ data: block.data, mimeType: block.mimeType }) : null;
    if (image) images.push(image);
    else content.push(block);
  }
  return images.length > 0 ? { rest: withContent(result as GatewayToolResult, content), images } : null;
}

const encodedBytes = (images: readonly GeneratedAcpxToolResultImage[]) =>
  images.reduce((total, image) => total + image.data.length + IMAGE_ENTRY_RESERVED_BYTES, 0);

// Providers reject a larger side outright (Anthropic: 8000 px).
const MAX_IMAGE_SIDE = 8_000;

// The images of one result decode to at most one 8K frame in all.
const MAX_RESULT_PIXELS = 7_680 * 4_320;

async function areImages(images: readonly GeneratedAcpxToolResultImage[]): Promise<boolean> {
  try {
    const decoders = [];
    let pixels = 0;
    for (const image of images) {
      const bytes = Buffer.from(image.data, "base64");
      // Signature, declared format and pixel budget, before any decode.
      await validatePhotonImage(bytes, image.mimeType);
      const decoder = sharp(bytes, { failOn: "error" });
      const { width, height } = await decoder.metadata();
      if (!width || !height || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) return false;
      if ((pixels += width * height) > MAX_RESULT_PIXELS) return false;
      decoders.push(decoder);
    }
    // Decode every pixel, one image at a time, so a truncated or corrupt body is caught here.
    for (const decoder of decoders) await decoder.stats();
    return true;
  } catch {
    return false;
  }
}

export async function captureAssignedToolResult(
  result: unknown, io: CaptureIo, presentation: Presentation, nativeImages?: () => boolean,
): Promise<unknown> {
  // The images check runs only for a result that has images.
  const split = nativeImages ? splitImages(result) : null;
  if (!split || !nativeImages!()) {
    // A result that claims the envelope schema must not be read as one.
    const reserved = isRecord(result) && result.schema === GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA;
    return captureRunnerToolResult(reserved ? { result } : result, io, presentation);
  }
  const textLimit = runnerToolResultMaxBytes(presentation, split.images.length);
  const restBytes = Buffer.byteLength(JSON.stringify(split.rest));
  const textBytes = restBytes <= textLimit ? restBytes : presentation === "claude" ? textLimit : SAVED_RESULT_RESERVED_BYTES;
  if (encodedBytes(split.images) > RUNNER_TOOL_RESULT_MAX_BYTES - textBytes - ENVELOPE_RESERVED_BYTES || !(await areImages(split.images))) {
    return captureRunnerToolResult(result, io, presentation);
  }
  return {
    schema: GENERATED_ACPX_TOOL_RESULT_IMAGES_SCHEMA,
    result: await captureRunnerToolResult(split.rest, io, presentation, split.images.length),
    images: split.images,
  };
}
