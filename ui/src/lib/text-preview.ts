export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024;
export const HTML_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const RAW_SOURCE_DISABLED_TITLE =
  "Raw source view is unavailable for HTML files over 512 KB. Download the file to inspect the source.";

export function textExceedsPreviewByteLimit(
  text: string,
  maxBytes = TEXT_PREVIEW_MAX_BYTES,
  byteSize?: number | null,
) {
  if (typeof byteSize === "number" && Number.isFinite(byteSize) && byteSize >= 0) {
    return byteSize > maxBytes;
  }
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  return new TextEncoder().encode(text).byteLength > maxBytes;
}

export async function readTextPreview(
  response: Response,
  options?: { maxBytes?: number },
) {
  const maxBytes = options?.maxBytes ?? TEXT_PREVIEW_MAX_BYTES;
  if (!response.ok) throw Object.assign(new Error(`Could not load file (${response.status}).`), { status: response.status });
  if (!response.body) throw new Error("The file response is empty.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error("This file is too large to preview. Download it instead.");
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    if (text.includes("\0")) throw new Error("This file contains binary data. Download it instead.");
    return text;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function loadAttachmentText(
  contentPath: string,
  signal?: AbortSignal,
  options?: { maxBytes?: number },
) {
  if (!/^\/api\/attachments\/[a-zA-Z0-9-]+\/content$/.test(contentPath)) {
    throw new Error("File preview is unavailable. Download the file to view it.");
  }
  return readTextPreview(
    await fetch(contentPath, { credentials: "same-origin", redirect: "error", signal }),
    options,
  );
}
