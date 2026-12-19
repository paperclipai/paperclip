export interface HttpBodyWireFields {
  bodyBase64?: string;
}

export interface HttpBodyResult extends HttpBodyWireFields {
  body: string;
}

export function encodeHttpBody(bytes: Uint8Array): HttpBodyResult {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const body = buffer.toString("utf8");
  if (Buffer.from(body, "utf8").equals(buffer)) {
    return { body };
  }
  return { body: "", bodyBase64: buffer.toString("base64") };
}

export function decodeHttpBody(result: HttpBodyResult): string | Uint8Array<ArrayBuffer> {
  if (typeof result.bodyBase64 === "string" && result.bodyBase64.length > 0) {
    const decoded = Buffer.from(result.bodyBase64, "base64");
    if (decoded.toString("base64") === result.bodyBase64) {
      const bytes = new Uint8Array(decoded.byteLength);
      bytes.set(decoded);
      return bytes;
    }
  }
  return result.body;
}
