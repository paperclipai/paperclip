import { afterEach, describe, expect, it, vi } from "vitest";
import { HTML_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES, loadAttachmentText, readTextPreview, textPreviewMaxBytes } from "./text-preview";

afterEach(() => vi.unstubAllGlobals());

function response(chunks: Uint8Array[]) {
  let index = 0;
  const cancel = vi.fn();
  return {
    value: new Response(new ReadableStream({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(chunks[index++]);
        else controller.close();
      },
      cancel,
    })),
    cancel,
  };
}

describe("bounded attachment text reads", () => {
  it.each([
    ["text/html; charset=utf-8", "report"],
    ["application/xhtml+xml", "report"],
    ["application/octet-stream", "report.HTML"],
    ["text/plain", "report.htm"],
  ])("uses the HTML limit for %s / %s", (type, filename) => {
    expect(textPreviewMaxBytes(type, filename)).toBe(25 * 1024 * 1024);
  });

  it.each([["text/plain", "notes.txt"], ["text/markdown", "report.md"], ["text/x-diff", "change.patch"], [null, null]])(
    "keeps the text limit for %s / %s", (type, filename) => {
      expect(textPreviewMaxBytes(type, filename)).toBe(512 * 1024);
    },
  );

  it("accepts the HTML byte boundary and preserves a split UTF-8 character", async () => {
    const head = new TextEncoder().encode(" ".repeat(HTML_PREVIEW_MAX_BYTES - 2));
    const { value } = response([head, new Uint8Array([0xc3]), new Uint8Array([0xa9])]);
    const text = await readTextPreview(value, HTML_PREVIEW_MAX_BYTES);
    expect(text).toHaveLength(HTML_PREVIEW_MAX_BYTES - 1);
    expect(text.endsWith("é")).toBe(true);
  });

  it("cancels HTML over the byte limit, including a multibyte boundary", async () => {
    const head = new TextEncoder().encode(" ".repeat(HTML_PREVIEW_MAX_BYTES - 1));
    const { value, cancel } = response([head, new Uint8Array([0xc3, 0xa9]), new Uint8Array([32])]);
    await expect(readTextPreview(value, HTML_PREVIEW_MAX_BYTES)).rejects.toThrow("too large");
    expect(cancel).toHaveBeenCalledOnce();
    expect(value.body?.locked).toBe(false);
  });

  it("retains the default text boundary", async () => {
    await expect(readTextPreview(new Response(" ".repeat(TEXT_PREVIEW_MAX_BYTES)))).resolves.toHaveLength(TEXT_PREVIEW_MAX_BYTES);
    await expect(readTextPreview(new Response(" ".repeat(TEXT_PREVIEW_MAX_BYTES + 1)))).rejects.toThrow("too large");
  });

  it.each([new Uint8Array([0xc3]), new Uint8Array([0])])("rejects invalid UTF-8 and binary HTML", async (bytes) => {
    await expect(readTextPreview(new Response(new Uint8Array(bytes)), HTML_PREVIEW_MAX_BYTES)).rejects.toThrow();
  });

  it("passes the HTML budget through authorized attachment loading", async () => {
    const text = `<h1>Comparison</h1>${" ".repeat(6 * 1024 * 1024)}`;
    const fetch = vi.fn().mockResolvedValue(new Response(text));
    vi.stubGlobal("fetch", fetch);
    await expect(loadAttachmentText("/api/attachments/a1/content", undefined, HTML_PREVIEW_MAX_BYTES)).resolves.toBe(text);
    expect(fetch).toHaveBeenCalledWith("/api/attachments/a1/content", { credentials: "same-origin", redirect: "error", signal: undefined });
    await expect(loadAttachmentText("https://example.com/report.html", undefined, HTML_PREVIEW_MAX_BYTES)).rejects.toThrow("unavailable");
    expect(fetch).toHaveBeenCalledOnce();
  });
});
