import { MAX_BUFFERED_ATTACHMENT_BYTES } from "../../attachment-types.js";

export const BUFFER_MCP_ENDPOINT = "https://mcp.buffer.com/mcp";
const MAX_BYTES = MAX_BUFFERED_ATTACHMENT_BYTES;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function bufferUploadInputSchema(schema: Record<string, unknown>) {
  return {
    ...schema,
    properties: {
      ...record(schema.properties),
      taskAttachmentId: {
        type: "string",
        format: "uuid",
        description: "Upload an attachment from the current task. For workspace media, first attach it to the task using call_api with files: [{path}]. Pass the returned attachment ID and omit file, attachment, url, and name.",
      },
    },
  };
}

function reservationRecord(result: unknown) {
  const envelope = record(result);
  if (envelope.isError === true) return {};
  if (envelope.structuredContent != null) return record(envelope.structuredContent);
  if (!Array.isArray(envelope.content) || envelope.content.length !== 1) return {};
  const block = record(envelope.content[0]);
  if (block.type !== "text" || typeof block.text !== "string") return {};
  return record(JSON.parse(block.text));
}

function uploadDestination(assetId: string, raw: unknown): URL {
  const upload = record(raw);
  if (upload.method !== "PUT" || typeof upload.url !== "string") throw new Error("Invalid Buffer upload reservation");
  const url = new URL(upload.url);
  const tokens = url.searchParams.getAll("token");
  if (url.origin !== "https://uploads.buffer.com" || url.username || url.password || url.hash ||
      url.pathname !== `/uploads/${assetId}` || tokens.length !== 1 || !tokens[0] ||
      [...url.searchParams.keys()].length !== 1) {
    throw new Error("Invalid Buffer upload destination");
  }
  return url;
}

export async function completeBufferUpload(input: {
  result: unknown;
  bytes: Buffer;
  signal: AbortSignal;
  request: (url: string, init: RequestInit) => Promise<Response>;
  readResponse: (response: Response) => Promise<string>;
}) {
  let id: string | undefined;
  try {
    const reservation = reservationRecord(input.result);
    if (typeof reservation.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(reservation.id)) throw new Error("Invalid asset ID");
    id = reservation.id;
    if (reservation.status !== "processing" || input.bytes.length < 1 || input.bytes.length > MAX_BYTES) {
      throw new Error("Invalid Buffer upload reservation");
    }
    const url = uploadDestination(id, reservation.upload);
    input.signal.throwIfAborted();
    const response = await input.request(url.href, {
      method: "PUT",
      redirect: "manual",
      signal: input.signal,
      headers: { "content-length": String(input.bytes.length), "content-type": "application/octet-stream" },
      body: new Uint8Array(input.bytes),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Buffer did not accept the upload");
    }
    const asset = record(JSON.parse(await input.readResponse(response)));
    if (asset.id !== id || (asset.status !== "ready" && asset.status !== "processing" && asset.status !== "failed")) {
      throw new Error("Invalid Buffer upload response");
    }
    const data = { id, status: asset.status };
    return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }], isError: asset.status === "failed" };
  } catch {
    // Transport errors and provider response bodies may include the PUT credential.
    const message = id
      ? `Buffer did not confirm the transfer. Check asset ${id} with list_assets before retrying.`
      : "Buffer did not return a valid upload reservation.";
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}
