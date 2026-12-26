import { constants as bufferConstants } from "node:buffer";
import { describe, expect, it } from "vitest";
import { decodeHttpBody, encodeHttpBody } from "../src/http-body.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);

describe("http.fetch body wire encoding", () => {
  it("keeps lossless UTF-8 bodies as plain text with no base64 field", () => {
    const encoded = encodeHttpBody(Buffer.from('{"ok":true}', "utf8"));
    expect(encoded).toEqual({ body: '{"ok":true}' });
    expect(Object.keys(encoded)).toEqual(["body"]);
    expect(decodeHttpBody(encoded)).toBe('{"ok":true}');
  });

  it("round trips binary bytes through bodyBase64 without a lossy text copy", () => {
    const encoded = encodeHttpBody(PNG);
    expect(encoded.bodyBase64).toBe(PNG.toString("base64"));
    expect(encoded.body).toBe("");
    const decoded = decodeHttpBody(encoded);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(decoded as Uint8Array).equals(PNG)).toBe(true);
  });

  it("keeps the binary wire payload at the base64 size, below the Node string limit", () => {
    const bytes = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    const encoded = encodeHttpBody(bytes);
    expect(encoded.body).toBe("");
    const wireChars = JSON.stringify(encoded).length;
    expect(wireChars).toBeLessThanOrEqual(Math.ceil(bytes.length / 3) * 4 + 128);
    expect(wireChars * 200).toBeLessThan(bufferConstants.MAX_STRING_LENGTH);
  });

  it("encodes an empty body as an empty string", () => {
    expect(encodeHttpBody(Buffer.alloc(0))).toEqual({ body: "" });
    expect(decodeHttpBody({ body: "" })).toBe("");
  });

  it("keeps non-ASCII UTF-8 text as text", () => {
    const text = "café 日本語 🚀";
    const encoded = encodeHttpBody(Buffer.from(text, "utf8"));
    expect(encoded).toEqual({ body: text });
    expect(decodeHttpBody(encoded)).toBe(text);
  });

  it("decodes a Uint8Array view with a non-zero byteOffset", () => {
    const backing = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
    const encoded = encodeHttpBody(backing.subarray(1, 6));
    expect(Buffer.from(encoded.bodyBase64!, "base64")).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]));
  });

  it("keeps the legacy lossy text body for workers without bodyBase64 support", () => {
    const encoded = encodeHttpBody(PNG, { base64Supported: false });
    expect(encoded.bodyBase64).toBeUndefined();
    expect(encoded.body.startsWith("\uFFFD")).toBe(true);
    expect(decodeHttpBody(encoded)).toBe(encoded.body);
  });

  it("falls back to the text body when bodyBase64 is malformed", () => {
    expect(decodeHttpBody({ body: "lossy", bodyBase64: "!!!not-base64!!!" })).toBe("lossy");
    expect(decodeHttpBody({ body: "lossy", bodyBase64: "AA" })).toBe("lossy");
  });
});
