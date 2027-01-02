import { describe, expect, it } from "vitest";
import {
  HTML_PREVIEW_MAX_BYTES,
  readTextPreview,
  TEXT_PREVIEW_MAX_BYTES,
  textExceedsPreviewByteLimit,
} from "./text-preview";

function streamResponse(chunks: Uint8Array[], status = 200) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { status },
  );
}

describe("text-preview limits", () => {
  it("rejects text previews over 512 KiB by default", async () => {
    const oversized = new Uint8Array(TEXT_PREVIEW_MAX_BYTES + 1).fill(0x61);
    await expect(readTextPreview(streamResponse([oversized]))).rejects.toThrow(/too large/i);
  });

  it("allows larger HTML previews up to HTML_PREVIEW_MAX_BYTES and rejects above it", async () => {
    const htmlChunk = new TextEncoder().encode("<html><body>" + "a".repeat(TEXT_PREVIEW_MAX_BYTES + 1024) + "</body></html>");
    const loaded = await readTextPreview(streamResponse([htmlChunk]), { maxBytes: HTML_PREVIEW_MAX_BYTES });
    expect(loaded.startsWith("<html><body>")).toBe(true);
    expect(loaded.length).toBeGreaterThan(TEXT_PREVIEW_MAX_BYTES);

    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    const over10MiB = Array.from({ length: 10 }, () => chunk).concat([new Uint8Array([0x61])]);
    await expect(
      readTextPreview(streamResponse(over10MiB), { maxBytes: HTML_PREVIEW_MAX_BYTES }),
    ).rejects.toThrow(/too large/i);
  });

  it("accurately checks byte limits from byteSize or UTF-8 string content", () => {
    expect(textExceedsPreviewByteLimit("tiny", TEXT_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES)).toBe(false);
    expect(textExceedsPreviewByteLimit("tiny", TEXT_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES + 1)).toBe(true);
    // Stale/smaller metadata byteSize must not bypass the actual loaded text length check.
    expect(textExceedsPreviewByteLimit("a".repeat(TEXT_PREVIEW_MAX_BYTES + 1), TEXT_PREVIEW_MAX_BYTES, 128)).toBe(true);
    expect(textExceedsPreviewByteLimit("a".repeat(TEXT_PREVIEW_MAX_BYTES))).toBe(false);
    expect(textExceedsPreviewByteLimit("a".repeat(TEXT_PREVIEW_MAX_BYTES + 1))).toBe(true);
    // 3-byte UTF-8 character ("€") crosses the byte limit before text.length does.
    const eurosAtLimit = "€".repeat(Math.floor(TEXT_PREVIEW_MAX_BYTES / 3));
    expect(textExceedsPreviewByteLimit(eurosAtLimit)).toBe(false);
    expect(textExceedsPreviewByteLimit(`${eurosAtLimit}€`)).toBe(true);
  });
});
