import { isUtf8 } from "node:buffer";

export interface HttpBodyWireFields {
  bodyBase64?: string;
}

export interface HttpBodyResult extends HttpBodyWireFields {
  body: string;
}

export interface HttpBodyEncodeOptions {
  /**
   * Workers that do not send `acceptsBodyBase64` in their `http.fetch` request
   * build their `Response` from `body` alone, so keep the lossy text copy for them.
   */
  base64Supported?: boolean;
}

const BASE64_REPLY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function encodeHttpBody(bytes: Uint8Array, options: HttpBodyEncodeOptions = {}): HttpBodyResult {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isUtf8(buffer)) {
    return { body: buffer.toString("utf8") };
  }
  if (options.base64Supported === false) {
    return { body: buffer.toString("utf8") };
  }
  return { body: "", bodyBase64: buffer.toString("base64") };
}

export function decodeHttpBody(result: HttpBodyResult): string | Uint8Array<ArrayBuffer> {
  if (
    typeof result.bodyBase64 === "string"
    && result.bodyBase64.length > 0
    && result.bodyBase64.length % 4 === 0
    && BASE64_REPLY_PATTERN.test(result.bodyBase64)
  ) {
    const decoded = Buffer.from(result.bodyBase64, "base64");
    const bytes = new Uint8Array(decoded.byteLength);
    bytes.set(decoded);
    return bytes;
  }
  return result.body;
}
